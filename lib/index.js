/**
 * dsh-deepseek-exporter — export DSH sessions into the DeepSeek official
 * conversation export format (v3 ZIP).
 *
 * Two surfaces, one engine:
 *   - Web / Host:  GET  /deepseek-export/api/sessions
 *                  POST /deepseek-export/api/export
 *   - dsh-go native panel `deepseek-export`: pick sessions, export, see result.
 *
 * Both read sessions through the host's own `sessionPersistence` service and
 * convert with ./export-core.js. Nothing here reads a session log by hand.
 */
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  countExportMessages,
  createFileSink,
  exportSessions,
  listSessions,
  titleFromEvents,
  dshHome,
} from './export-core.js'

export const name = 'dsh-deepseek-exporter'

/** The plugin waits for the session store; without it there is nothing to export. */
export const inject = ['sessionPersistence']

const ROUTE_SESSIONS = '/deepseek-export/api/sessions'
const ROUTE_READ = '/deepseek-export/api/read'
const ROUTE_EXPORT = '/deepseek-export/api/export'
const ROUTE_PREFS = '/deepseek-export/api/prefs'
const MAX_BODY_BYTES = 256 * 1024
const MAX_SELECTED = 64
/** How many session logs one listing pass is willing to open for titles/counts. */
const TITLE_BUDGET = 80
/**
 * How many logs 「只选真实对话」 may read on demand before it answers with what
 * it already knows. The rows it asks about are the conversations on screen, so
 * this is a screenful or two — never the whole store.
 */
const REAL_READ_LIMIT = 96
/** A tap may not hang on those reads for longer than this. */
const REAL_READ_TIMEOUT_MS = 8_000
/**
 * A single log read may not hold a listing up for longer than this. One stuck
 * handle used to leave the panel's `loading` flag true forever, which turned
 * 「刷新列表」 into a button that only ever reported "已读取 0 个会话".
 */
const READ_TIMEOUT_MS = 15_000

let persistence = null
let hostCtx = null
let notifyPersistence = null
const persistenceReady = new Promise((resolve) => { notifyPersistence = resolve })
let logger = null
let panelEmit = null
let revision = 0

/** id -> { title, messages, updatedAt, images }; refilled lazily, never persisted. */
const summaryCache = new Map()

function bump() {
  revision += 1
  try {
    panelEmit?.({ rev: revision })
  } catch { /* the panel is not open */ }
}

function warn(message) {
  try {
    logger?.warn(`deepseek-exporter: ${message}`)
  } catch { /* logging never breaks an export */ }
}

// ---------------------------------------------------------------------------
// Session summaries (title / message count) for both surfaces
// ---------------------------------------------------------------------------

/** Newest event timestamp in a log, or null when the log carries none. */
function lastEventTime(events) {
  let newest = null
  for (const event of events) {
    if (Number.isFinite(event?.time) && (newest === null || event.time > newest)) newest = event.time
  }
  return newest
}

/**
 * The injected store, waiting briefly for it on the first call: `ctx.inject`
 * fires when the service appears, which can be after the first HTTP request or
 * the first panel open. A store that never arrives is an error, never a silent
 * fallback to some other root.
 */
async function requirePersistence(timeoutMs = 15_000) {
  if (persistence) return persistence
  // `ctx.inject` fires when the service appears; also poll, because the first
  // HTTP request or panel open can race the injection callback.
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (persistence) return persistence
    try {
      const direct = hostCtx?.get?.('sessionPersistence')
      if (direct) {
        persistence = direct
        notifyPersistence?.()
        return persistence
      }
    } catch { /* the context is not ready yet */ }
    let timer
    try {
      await Promise.race([
        persistenceReady,
        new Promise((resolve) => { timer = setTimeout(resolve, 200) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  if (!persistence) throw new Error('sessionPersistence service is not available')
  return persistence
}

/** Read one session's events without keeping the handle open. */
async function readEvents(sessionId, timeoutMs = READ_TIMEOUT_MS) {
  const store = await requirePersistence()
  const handle = await store.open(sessionId, 'read')
  let timer
  try {
    // A read that never settles (a corrupt log, a leaked handle) must not hold
    // the whole listing hostage: give up on this one session and move on.
    const slice = await Promise.race([
      handle.read(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('session log read timed out'), { code: 'read-timeout' })), timeoutMs)
      }),
    ])
    return slice.events
  } finally {
    clearTimeout(timer)
    await handle.close().catch(() => {})
  }
}

/**
 * How many session logs are open at once while a listing pass fills in titles.
 * Serial reads made the first paint take seconds on a phone and let one slow
 * log hold every row behind it; a small pool keeps the store's load modest.
 */
const READ_CONCURRENCY = 4

/**
 * Whether one row's cached summary has to be opened again.
 *
 * A forced refresh used to re-open *every* log in the store. On a phone with a
 * few hundred sessions that takes minutes, and the App stops waiting for an
 * action long before that — which is what 「会话导出」没有响应 was. A log only
 * has to be read again when it actually changed, and `sizeBytes` from the
 * store's header is what says so. A host that reports no size re-reads the
 * newest {@link TITLE_BUDGET} logs instead of all of them.
 */
function needsRead(cached, header, refresh, index) {
  if (cached === undefined) return true
  // A log that could not be read last time is worth one more try on every pass.
  if (cached.title === null && cached.messages === null) return true
  if (!refresh) return false
  if (header.sizeBytes !== null && header.sizeBytes !== undefined) return cached.sig !== header.sizeBytes
  return index < TITLE_BUDGET
}

/** The rows both surfaces show, built from the headers plus whatever is cached. */
function rowsFromHeaders(headers) {
  const blank = { title: null, messages: null, events: null, updatedAt: null }
  const rows = []
  let unread = 0
  for (const header of headers) {
    const cached = summaryCache.get(header.id) ?? blank
    if (cached.title === null && cached.messages === null) unread += 1
    rows.push({
      id: header.id,
      title: cached.title?.trim() ? cached.title : null,
      messages: cached.messages,
      events: cached.events,
      createdAt: header.createdAt,
      updatedAt: cached.updatedAt ?? header.createdAt,
      projectDir: header.cwd ?? null,
      parentSession: header.parentSession ?? null,
      origin: header.origin ?? null,
      sizeBytes: header.sizeBytes ?? null,
    })
  }
  return { rows, unread }
}

/**
 * List sessions with the metadata both surfaces show. Headers come from the
 * store (cheap); titles and counts need the log, so they are cached per id.
 *
 * The first pass only opens the newest {@link TITLE_BUDGET} logs — a phone
 * would otherwise read every log before drawing anything. A forced refresh
 * reads whatever is missing or has changed, so a session that was beyond the
 * budget on the first pass is not stuck without a title forever.
 *
 * `onProgress` is called while the pass runs, so a caller can draw the list as
 * it fills in instead of waiting for the whole store to be read.
 */
async function sessionRows({ refresh = false, onProgress = null } = {}) {
  const headers = await listSessions(await requirePersistence())
  const budget = refresh ? headers.length : TITLE_BUDGET

  // Read real conversations before subagent ones. A delegated agent usually
  // writes the newest sessions, so a plain "newest 80 logs" pass fills up with
  // subagents and leaves every conversation a person actually started without a
  // message count — which is the very column 「只选真实对话」has to trust.
  const order = []
  for (let index = 0; index < headers.length; index += 1) {
    if (headers[index].origin !== 'subagent') order.push(index)
  }
  for (let index = 0; index < headers.length; index += 1) {
    if (headers[index].origin === 'subagent') order.push(index)
  }

  // Which rows still need their log opened. A row past the budget is never read
  // here, and is deliberately left out of the cache so the next pass picks it up
  // instead of writing the blank back over it.
  const todo = []
  for (const index of order.slice(0, budget)) {
    if (!needsRead(summaryCache.get(headers[index].id), headers[index], refresh, true)) continue
    todo.push(index)
  }

  // Read them with a small pool. A log that throws, or whose read never
  // settles, becomes a blank summary for that row only.
  let cursor = 0
  let done = 0
  let lastTick = Date.now()
  const tick = () => {
    if (typeof onProgress !== 'function') return
    const now = Date.now()
    // One row is cheap; rebuilding and pushing the whole list on every read is
    // not, so the App is told often enough to look alive and no more.
    if (done < todo.length && done % 8 !== 0 && now - lastTick < 400) return
    lastTick = now
    try {
      onProgress({ headers, done, total: todo.length })
    } catch { /* a panel that went away mid-pass */ }
  }
  const worker = async () => {
    while (cursor < todo.length) {
      const index = todo[cursor]
      cursor += 1
      const header = headers[index]
      let summary
      try {
        const events = await readEvents(header.id)
        summary = {
          title: titleFromEvents(events),
          messages: countExportMessages(events),
          events: events.length,
          updatedAt: lastEventTime(events),
        }
      } catch (error) {
        warn(`cannot read session metadata (${error?.code ?? "error"}) ${error?.name}: ${String(error?.message).slice(0,160)}`)
        summary = { title: null, messages: null, events: null, updatedAt: null }
      }
      // `sig` is what a later pass compares against to decide whether this log
      // has to be opened again.
      summaryCache.set(header.id, { ...summary, sig: header.sizeBytes ?? null })
      done += 1
      tick()
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, todo.length) }, worker))

  return rowsFromHeaders(headers)
}

/**
 * Read a named handful of logs right now, and cache what they say.
 *
 * The listing pass reads what it can afford; 「只选真实对话」 needs to tell an
 * empty shell from a real conversation, and only the log says which is which.
 * Reading a few dozen logs here is cheap (the rows it asks about are the ones a
 * person can see), and it never reads the whole store.
 */
async function readSummaries(ids) {
  const queue = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))]
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length) {
      const id = queue[cursor]
      cursor += 1
      try {
        const events = await readEvents(id)
        summaryCache.set(id, {
          title: titleFromEvents(events),
          messages: countExportMessages(events),
          events: events.length,
          updatedAt: lastEventTime(events),
          // Keep the signature the listing pass wrote, so a later pass still
          // knows whether this log changed since.
          sig: summaryCache.get(id)?.sig ?? null,
        })
      } catch {
        // Leave it unknown: the caller reports it as not read rather than
        // pretending the session is empty.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, worker))
}

/** Copy freshly read summaries back onto the rows the panel is showing. */
function syncRowsFromCache() {
  for (const row of panelState.rows) {
    const summary = summaryCache.get(row.id)
    if (summary === undefined) continue
    row.title = summary.title?.trim() ? summary.title : null
    row.messages = summary.messages
    row.events = summary.events
    row.updatedAt = summary.updatedAt ?? row.updatedAt
  }
}

// ---------------------------------------------------------------------------
// Export target
// ---------------------------------------------------------------------------

function stampName() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  // Milliseconds: two exports in the same second must not overwrite each other.
  const ms = String(now.getMilliseconds()).padStart(3, '0')
  return `deepseek-export-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${ms}`
}

/**
 * Where the ZIP goes. The phone's shared Download folder is the product answer;
 * a host without it (or without write access) keeps the file in DSH's own cache
 * and reports that path instead of failing.
 */
/** The product default: the phone's shared Download folder, one subfolder deep. */
const DEFAULT_OUT_DIR = '/sdcard/Download/DSH-Go'
/** The only tree the user may point an export at. Everything else falls back. */
const OUT_ROOT = '/sdcard'
const OUT_DIR_MAX = 200
const PREF_FILE = () => join(dshHome(), 'dsh-go', 'deepseek-exporter-prefs.json')

/**
 * The user's export folder, as the panel shows it. Kept here (not in the panel
 * state) because an export can be triggered while the panel is closed.
 */
let outDir = DEFAULT_OUT_DIR
let outDirWarning = null
/**
 * What the panel's text box holds while the person is still typing. Kept apart
 * from `outDir` so a half-typed path can never be the one an export writes to,
 * and so a keystroke never raises a warning.
 */
let outDirDraft = null

function outPrefsPath() {
  try {
    return PREF_FILE()
  } catch {
    return null
  }
}

/** Read the remembered folder once at startup; a broken file just keeps the default. */
async function loadPrefs() {
  const path = outPrefsPath()
  if (path === null) return
  try {
    const text = await readFile(path, 'utf8')
    if (text.length > 4096) return
    const parsed = JSON.parse(text)
    const saved = parsed?.outDir
    if (typeof saved !== 'string') return
    const checked = checkOutDir(saved)
    if (checked.dir === null) {
      // The remembered folder is no longer legal; keep the default silently.
      warn(`stored export folder rejected (${checked.reason})`)
      return
    }
    outDir = checked.dir
    outDirDraft = checked.dir
  } catch { /* no prefs yet, or unreadable: the default stands */ }
  // The content ticks are remembered too, and independently of the folder: a
  // rejected path must not also throw away a tick.
  try {
    const flags = JSON.parse(await readFile(path, 'utf8'))?.filters
    if (flags !== null && typeof flags === 'object' && !Array.isArray(flags)) {
      panelState.filters = { tool: flags.tool === true, subagent: flags.subagent === true }
    }
  } catch { /* same file, same tolerance */ }
}

/**
 * Remember the folder and the two content ticks for the next run. Best effort:
 * never breaks an export.
 */
async function savePrefs() {
  const path = outPrefsPath()
  if (path === null) return
  try {
    await mkdir(join(dshHome(), 'dsh-go'), { recursive: true })
    const body = { outDir, filters: { ...panelState.filters } }
    await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  } catch (error) {
    warn(`cannot remember the export settings (${error?.code ?? 'error'})`)
  }
}

/**
 * Decide whether a typed folder may receive an export.
 *
 * Refused, all falling back to the default with a reason:
 *   - empty / not a string / absurdly long;
 *   - a `..` segment anywhere, or a NUL byte;
 *   - anything not under `/sdcard/` (so `/`, `/root`, `/data` never qualify);
 *   - a path whose nearest existing ancestor resolves outside `/sdcard` through a
 *     symlink (lexical checks alone are not enough on proot).
 *
 * @param raw - what the panel sent.
 * @returns `{ dir, reason }`; `dir` is null when the path is refused.
 */
function checkOutDir(raw) {
  if (typeof raw !== 'string') return { dir: null, reason: 'not-string' }
  const text = raw.trim()
  if (text === '') return { dir: null, reason: 'empty' }
  if (text.length > OUT_DIR_MAX) return { dir: null, reason: 'too-long' }
  if (text.includes('\0')) return { dir: null, reason: 'nul-byte' }
  // Windows-style separators would sneak past a POSIX-only check.
  if (text.includes('\\')) return { dir: null, reason: 'backslash' }
  if (!text.startsWith('/')) return { dir: null, reason: 'not-absolute' }
  const parts = text.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === '..')) return { dir: null, reason: 'parent-ref' }
  if (parts[0] !== 'sdcard') return { dir: null, reason: 'outside-sdcard' }
  if (parts.length < 2) return { dir: null, reason: 'outside-sdcard' }
  const cleaned = `/${parts.join('/')}`
  if (cleaned === OUT_ROOT) return { dir: null, reason: 'outside-sdcard' }
  return { dir: cleaned, reason: null }
}

/** Whether this host has the shared storage tree at all (desktop hosts do not). */
async function hasSharedStorage() {
  try {
    await realpath(OUT_ROOT)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a candidate folder against the real filesystem, following symlinks on
 * the deepest existing ancestor. A folder that would land outside `/sdcard` is
 * refused, which is what stops a symlinked subfolder from escaping the sandbox.
 * @param dir - an already lexically-checked absolute path.
 * @returns the resolved path, or null when it escapes or cannot be resolved.
 */
async function resolveInsideRoot(dir) {
  let root
  try {
    root = await realpath(OUT_ROOT)
  } catch {
    return null
  }
  let probe = dir
  let tail = []
  // Walk up until something exists; then re-append the missing segments.
  for (let depth = 0; depth < 32; depth += 1) {
    let info = null
    try {
      info = await lstat(probe)
    } catch { /* missing: keep walking up */ }
    if (info !== null) {
      let real
      try {
        real = await realpath(probe)
      } catch {
        return null
      }
      if (real !== root && !real.startsWith(`${root}/`)) return null
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    }
    const slash = probe.lastIndexOf('/')
    if (slash <= 0) return null
    tail.push(probe.slice(slash + 1))
    probe = probe.slice(0, slash)
  }
  return null
}

/**
 * The folder to write into, plus the warning to show. The typed folder wins when
 * it passes every check; otherwise the default does, degraded to DSH's own cache
 * on a host without shared storage (so the web/disk answer still works there).
 * @param requested - the folder the caller asked for; `outDir` when omitted.
 * @returns `{ dir, usersDir, warning }`.
 */
async function resolveExportDir(requested) {
  const wanted = requested === undefined ? outDir : requested
  const checked = checkOutDir(wanted)
  let warning = null
  if (checked.dir === null) {
    warning = checked.reason === 'empty'
      ? 'empty'
      : checked.reason
  } else {
    const real = await resolveInsideRoot(checked.dir)
    // A host with no `/sdcard` at all is not a folder that "escaped the root";
    // say what is really wrong so the panel does not blame the typed path.
    if (real === null) warning = (await hasSharedStorage()) ? 'escapes-sdcard' : 'no-shared-storage'
    else return { dir: real, usersDir: checked.dir, warning: null }
  }
  // Fallback 1: the shared Download folder, if this host has it.
  const fallback = await resolveInsideRoot(DEFAULT_OUT_DIR)
  if (fallback !== null) {
    return { dir: fallback, usersDir: DEFAULT_OUT_DIR, warning: warning ?? 'invalid-path' }
  }
  // Fallback 2: DSH's own cache — no /sdcard at all (desktop, remote host).
  return { dir: join(dshHome(), 'cache', 'deepseek-export'), usersDir: null, warning: warning ?? 'no-shared-storage' }
}

/**
 * Write the archive and report it, the phone-panel answer.
 * @param sessionIds - validated ids to export.
 * @param requested - optional folder override, already validated by the caller.
 * @returns the export result carrying the on-disk path and any folder warning.
 */
async function exportToDisk(sessionIds, requested, filters) {
  const chosen = await resolveExportDir(requested)
  let lastError
  // On a host without /sdcard the chosen folder *is* the cache folder; listing it
  // twice would run the whole conversion again just to fail the same way.
  const cacheDir = join(dshHome(), 'cache', 'deepseek-export')
  const attempts = chosen.dir === cacheDir ? [chosen.dir] : [chosen.dir, cacheDir]
  for (const dir of attempts) {
    try {
      await mkdir(dir, { recursive: true })
      // Drop archives older than a day so the shared folder does not fill up.
      const keep = Date.now() - 24 * 60 * 60 * 1000
      try {
        for (const entry of await readdir(dir)) {
          if (!entry.startsWith('deepseek-export-') || !entry.endsWith('.zip')) continue
          const path = join(dir, entry)
          const info = await stat(path)
          if (info.mtimeMs < keep) await unlink(path)
        }
      } catch { /* pruning is best effort */ }
      const outFile = join(dir, `${stampName()}.zip`)
      // Streamed straight to disk: a phone-sized export no longer has to fit in
      // memory before any byte reaches the file.
      const sink = createFileSink(outFile)
      let result
      try {
        result = await exportSessions({ sink, sessionIds, filters, service: await requirePersistence() })
        await sink.close()
      } catch (error) {
        try { sink.stream.destroy() } catch { /* already gone */ }
        try { await unlink(outFile) } catch { /* nothing was created */ }
        throw error
      }
      const degraded = dir !== chosen.dir
      return {
        ...result,
        outFile,
        outDir: dir,
        // The folder the person asked for, so the panel can echo it back.
        requestedDir: chosen.usersDir ?? dir,
        dirWarning: degraded ? 'unwritable-fallback' : chosen.warning,
      }
    } catch (error) {
      lastError = error
      warn(`cannot write the export to ${dir} (${error?.code ?? 'error'})`)
    }
  }
  throw lastError ?? new Error('no writable export directory')
}

/**
 * Build the archive for a browser download in the Host's own cache, then send
 * that file. It used to be built in memory and answered with one `res.end`, so
 * a 27 MB archive meant the JSON, the base64 images and the finished ZIP all
 * lived at once — enough to get the phone app killed mid-download. A temporary
 * file keeps the peak at one session and lets the response be streamed.
 * @param sessionIds - validated ids to export.
 * @param filters - what to leave out; `{ tool?, subagent? }`.
 * @returns `{ path, result }`; the caller deletes `path` when done with it.
 */
async function exportToTempFile(sessionIds, filters) {
  const dir = join(dshHome(), 'cache', 'deepseek-export')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `.download-${process.pid}-${Date.now()}.zip`)
  const sink = createFileSink(path)
  try {
    const result = await exportSessions({ sink, sessionIds, filters, service: await requirePersistence() })
    await sink.close()
    return { path, result }
  } catch (error) {
    try { sink.stream.destroy() } catch { /* already gone */ }
    await rm(path, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Browser download filename for one export, safe for a Content-Disposition header.
 * @param when - the moment the archive was stamped.
 * @returns a plain ASCII `.zip` name.
 */
function downloadName(when = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `deepseek-export-${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}-${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}.zip`
}

// ---------------------------------------------------------------------------
// HTTP surface
// ---------------------------------------------------------------------------

/**
 * Who may call these routes: the owner only. From 0.2.2-rc.3 the web server hands
 * the handler an admitted Peer; on rc.1 it passes none and the route applies the
 * same check itself through the connection service. No connection service means
 * 503 — never a silent pass-through.
 */
function admission(ctx, req, peer) {
  if (peer !== undefined && peer !== null) {
    return peer.principal?.kind === 'owner' ? null : 403
  }
  let connection
  try {
    connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    connection = undefined
  }
  if (!connection || typeof connection.admit !== 'function') return 503
  let result
  try {
    result = connection.admit(req)
  } catch {
    return 503
  }
  if (result && result.peer) return result.peer.principal?.kind === 'owner' ? null : 403
  return Number.isInteger(result?.rejection) ? result.rejection : 401
}

function sendJson(res, status, body, extra = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req) {
  const type = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') return { error: { status: 415, code: 'unsupported-media-type' } }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return { error: { status: 413, code: 'too-large' } }
    chunks.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return { error: { status: 400, code: 'bad-json' } }
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: { status: 400, code: 'bad-json' } }
  }
  return { body }
}

function normalizeIds(value) {
  if (!Array.isArray(value)) return null
  const ids = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return null
    if (!ids.includes(item)) ids.push(item)
  }
  if (ids.length === 0 || ids.length > MAX_SELECTED) return null
  return ids
}

/**
 * Read the optional `filters` field of an export request.
 * Absent or null means "export everything". A present value has to be a plain
 * object whose `tool` field, when it appears at all, is a boolean: a typo'd
 * `"yes"` must be refused rather than read as "no filter", because the person
 * asked for less content and would silently get more.
 * @returns `{ filters }` or `{ error: 'invalid-filters' }`.
 */
function readFilters(value) {
  if (value === undefined || value === null) return { filters: { tool: false } }
  if (typeof value !== 'object' || Array.isArray(value)) return { error: 'invalid-filters' }
  const filters = { tool: false }
  const flag = value.tool
  if (flag !== undefined && flag !== null) {
    if (typeof flag !== 'boolean') return { error: 'invalid-filters' }
    filters.tool = flag
  }
  return { filters }
}

function sessionsRoute(ctx) {
  return {
    kind: 'exact',
    auth: 'required',
    path: ROUTE_SESSIONS,
    handler: async (req, res, peer) => {
      try {
        const refused = admission(ctx, req, peer)
        if (refused !== null) {
          return sendJson(res, refused, { code: refused === 403 ? 'forbidden' : 'owner-access-required' })
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { code: 'method-not-allowed' }, { allow: 'GET, HEAD' })
        }
        const refresh = new URL(req.url ?? '/', 'http://dsh.invalid').searchParams.get('refresh') === '1'
        const listing = await sessionRows({ refresh })
        sendJson(res, 200, { sessions: listing.rows, unread: listing.unread })
      } catch (error) {
        warn(`listing failed (${error?.code ?? 'error'})`)
        if (!res.headersSent) sendJson(res, 500, { code: 'listing-failed' })
        else res.end()
      }
    },
  }
}

/**
 * How the caller wants the archive delivered:
 *   - `download` — the ZIP bytes, streamed back for the browser download manager.
 *   - `disk`     — the ZIP written to Download/DSH-Go, path reported as JSON.
 * `?download=1` opts into the browser answer; anything else keeps the phone
 * panel's on-disk behaviour, so the existing native panel is untouched.
 * @param req - the incoming request.
 * @returns the negotiated delivery mode.
 */
function deliveryMode(req) {
  const url = new URL(req.url ?? '/', 'http://dsh.invalid')
  if (url.searchParams.get('download') === '1') return 'download'
  const accept = String(req.headers?.accept ?? '').toLowerCase()
  // An `Accept` that names the ZIP and not JSON is a browser download too.
  if (accept.includes('application/zip') && !accept.includes('application/json')) return 'download'
  return 'disk'
}

/**
 * The folder the panel and the web client both read and write, so the two
 * surfaces never disagree. GET answers the remembered folder, the presets to
 * offer and the default; POST validates with the same {@link checkOutDir} the
 * native panel uses and remembers the result. Nothing here widens the rule that
 * an export may only land under /sdcard.
 */
function prefsRoute(ctx) {
  return {
    kind: 'exact',
    auth: 'required',
    path: ROUTE_PREFS,
    handler: async (req, res, peer) => {
      try {
        const refused = admission(ctx, req, peer)
        if (refused !== null) {
          return sendJson(res, refused, { code: refused === 403 ? 'forbidden' : 'owner-access-required' })
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          return sendJson(res, 200, {
            outDir,
            // The web panel draws its own ticks and remembers them here, so a
            // reload shows the same filtering the last export used.
            filters: { ...panelState.filters },
            defaultOutDir: DEFAULT_OUT_DIR,
            maxLength: OUT_DIR_MAX,
            presets: OUT_DIR_PRESETS.map((preset) => ({ label: preset.label, value: preset.value })),
          })
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { code: 'method-not-allowed' }, { allow: 'GET, HEAD, POST' })
        }
        const parsed = await readJsonBody(req)
        if (parsed.error) return sendJson(res, parsed.error.status, { code: parsed.error.code })
        // Two independent things can be saved here: the folder, and the two
        // content ticks. Either may be omitted.
        const hasDir = parsed.body.outDir !== undefined && parsed.body.outDir !== null && parsed.body.outDir !== ''
        const flags = parsed.body.filters
        const hasFlags = flags !== undefined && flags !== null
        if (hasFlags) {
          if (typeof flags !== 'object' || Array.isArray(flags)) {
            return sendJson(res, 400, { code: 'invalid-filters', message: 'filters must be an object' })
          }
          for (const key of ['tool', 'subagent']) {
            if (flags[key] !== undefined && typeof flags[key] !== 'boolean') {
              return sendJson(res, 400, { code: 'invalid-filters', message: `filters.${key} must be a boolean` })
            }
          }
        }
        if (!hasDir && !hasFlags) {
          return sendJson(res, 400, { code: 'nothing-to-save', message: 'outDir or filters is required' })
        }
        if (hasDir) {
          const checked = checkOutDir(parsed.body.outDir)
          if (checked.dir === null) {
            return sendJson(res, 400, {
              code: 'invalid-out-dir',
              reason: checked.reason,
              // Human words, so the browser client never has to own a copy.
              message: outDirReasonText(checked.reason, false),
            })
          }
          outDir = checked.dir
          outDirWarning = null
        }
        if (hasFlags) {
          panelState.filters = {
            tool: flags.tool === undefined ? panelState.filters.tool : flags.tool === true,
            subagent: flags.subagent === undefined ? panelState.filters.subagent : flags.subagent === true,
          }
        }
        void savePrefs()
        if (hasDir) bump()
        sendJson(res, 200, { ok: true, outDir, filters: { ...panelState.filters } })
      } catch (error) {
        warn(`saving the export folder failed (${error?.code ?? 'error'})`)
        if (!res.headersSent) sendJson(res, 500, { code: 'prefs-failed' })
        else res.end()
      }
    },
  }
}

/**
 * Read a named batch of sessions now and answer with their message counts.
 *
 * The listing pass reads what it can afford, so a row can still show "—". The
 * web panel needs the real count before it can tell an empty shell from a real
 * conversation, and this lets it ask for just the few rows on screen instead of
 * forcing a full re-listing.
 */
function readRoute(ctx) {
  return {
    kind: 'exact',
    auth: 'required',
    path: ROUTE_READ,
    handler: async (req, res, peer) => {
      try {
        const refused = admission(ctx, req, peer)
        if (refused !== null) {
          return sendJson(res, refused, { code: refused === 403 ? 'forbidden' : 'owner-access-required' })
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { code: 'method-not-allowed' }, { allow: 'POST' })
        }
        const parsed = await readJsonBody(req)
        if (parsed.error) return sendJson(res, parsed.error.status, { code: parsed.error.code })
        // Not `normalizeIds`: that one is capped at MAX_SELECTED, which is the
        // export limit, not the read limit.
        const raw = parsed.body.ids
        if (!Array.isArray(raw) || raw.length === 0) {
          return sendJson(res, 400, { code: 'invalid-ids', message: `need 1..${REAL_READ_LIMIT} session ids` })
        }
        const ids = []
        for (const item of raw) {
          if (typeof item !== 'string' || item.trim() === '') {
            return sendJson(res, 400, { code: 'invalid-ids', message: `need 1..${REAL_READ_LIMIT} session ids` })
          }
          if (!ids.includes(item)) ids.push(item)
        }
        if (ids.length > REAL_READ_LIMIT) {
          return sendJson(res, 400, { code: 'too-many-ids', message: `at most ${REAL_READ_LIMIT} session ids` })
        }
        await requirePersistence()
        await readSummaries(ids)
        const sessions = ids.map((id) => {
          const summary = summaryCache.get(id)
          return summary === undefined
            ? { id, title: null, messages: null, events: null, updatedAt: null }
            : {
                id,
                title: summary.title,
                messages: summary.messages,
                events: summary.events,
                updatedAt: summary.updatedAt,
              }
        })
        sendJson(res, 200, { sessions })
      } catch (error) {
        warn(`reading message counts failed (${error?.code ?? 'error'})`)
        if (!res.headersSent) sendJson(res, 500, { code: 'read-failed' })
        else res.end()
      }
    },
  }
}

function exportRoute(ctx) {
  return {
    kind: 'exact',
    auth: 'required',
    path: ROUTE_EXPORT,
    handler: async (req, res, peer) => {
      try {
        const refused = admission(ctx, req, peer)
        if (refused !== null) {
          return sendJson(res, refused, { code: refused === 403 ? 'forbidden' : 'owner-access-required' })
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { code: 'method-not-allowed' }, { allow: 'POST' })
        }
        const parsed = await readJsonBody(req)
        if (parsed.error) return sendJson(res, parsed.error.status, { code: parsed.error.code })
        const ids = normalizeIds(parsed.body.sessionIds)
        if (ids === null) {
          return sendJson(res, 400, { code: 'invalid-session-ids', message: `need 1..${MAX_SELECTED} session ids` })
        }
        const filterRead = readFilters(parsed.body.filters)
        if (filterRead.error) {
          return sendJson(res, 400, {
            code: 'invalid-filters',
            message: 'filters.tool must be a boolean',
          })
        }
        const filters = filterRead.filters
        // An explicit folder wins for this one call; it goes through the same
        // check as the panel, and a refused one is reported instead of being
        // silently swapped for another folder the person did not ask for.
        let target
        if (parsed.body.outDir !== undefined && parsed.body.outDir !== null && parsed.body.outDir !== '') {
          const checked = checkOutDir(parsed.body.outDir)
          if (checked.dir === null) {
            return sendJson(res, 400, {
              code: 'invalid-out-dir',
              reason: checked.reason,
              message: outDirReasonText(checked.reason, false),
            })
          }
          target = checked.dir
        }
        if (deliveryMode(req) === 'download') {
          const temp = await exportToTempFile(ids, filters)
          try {
            const info = await stat(temp.path)
            res.writeHead(200, {
              'content-type': 'application/zip',
              'content-length': String(info.size),
              'content-disposition': `attachment; filename="${downloadName()}"`,
              'cache-control': 'no-store',
            })
            // Streamed with backpressure: the Host never holds the archive, and
            // the phone writes the response straight to its download file.
            await pipeline(createReadStream(temp.path), res)
          } catch (error) {
            // A cancelled download is not an export failure; the file is still
            // reported as sent if the headers made it out.
            if (!res.headersSent) throw error
            if (!res.writableEnded) res.destroy()
          } finally {
            await rm(temp.path, { force: true }).catch(() => {})
          }
          return
        }
        const result = await exportToDisk(ids, target, filters)
        sendJson(res, 200, {
          sessions: result.sessions,
          messages: result.messages,
          images: result.images,
          imagesMissing: result.imagesMissing,
          droppedReplies: result.droppedReplies ?? 0,
          bytes: result.bytes,
          path: result.outFile,
          outDir: result.outDir,
          requestedDir: result.requestedDir ?? null,
          dirWarning: result.dirWarning ?? null,
          ids: result.ids,
          missingSessions: result.missingSessions,
          emptySessions: result.emptySessions ?? [],
          unimportableSessions: result.unimportableSessions ?? [],
          failedSessions: result.failedSessions ?? [],
        })
      } catch (error) {
        const message = String(error?.message ?? error)
        const missing = /no DSH session to export/.test(message)
        warn(`export failed (${error?.code ?? 'error'})`)
        if (!res.headersSent) {
          sendJson(res, missing ? 400 : 500, {
            code: missing ? 'no-sessions' : 'export-failed',
            message: missing ? 'selected sessions are no longer available' : 'export failed',
          })
        } else res.end()
      }
    },
  }
}

// ---------------------------------------------------------------------------
// dsh-go native panel
// ---------------------------------------------------------------------------

const PAGE_SIZE = 8

const panelState = {
  rows: [],
  /** Rows whose log was never opened, so they have no title or message count yet. */
  unread: 0,
  selected: new Set(),
  page: 0,
  loading: false,
  exporting: false,
  /** How far the running listing pass has got, so the panel can show it. */
  progress: { done: 0, total: 0 },
  result: null,
  /** A listing failure ("cannot read the session store"). */
  error: null,
  /** A failed export, kept apart so it is not reported as a listing problem. */
  exportError: null,
  /** What the last finished listing pass wants to say, since a background
   *  refresh has no toast to say it in. */
  notice: null,
  loadedAt: 0,
  /**
   * What to leave out. Held here, never in prefs, and cleared on every new
   * visit: the panel opens with both off, so the default is always a complete
   * export of everything the list shows.
   */
  filters: { tool: false, subagent: false },
}

/** Preset folders offered as buttons. Each value must pass {@link checkOutDir}. */
const OUT_DIR_PRESETS = [
  { label: 'Download/DSH-Go', value: '/sdcard/Download/DSH-Go' },
]

/** How many buttons one `actions` row holds (the view schema's own limit). */
const RESERVED_ACTIONS = 4

/** Human words for each refusal reason, so the toast is never a bare code. */
function outDirReasonText(reason, isEn) {
  const zh = {
    'empty': '位置为空，已用默认位置',
    'not-string': '位置不是文字，已用默认位置',
    'too-long': '位置太长，已用默认位置',
    'nul-byte': '位置含非法字符，已用默认位置',
    'backslash': '位置含非法字符，已用默认位置',
    'not-absolute': '请填以 / 开头的绝对路径',
    'parent-ref': '位置不能含 ..',
    'outside-sdcard': '只能写到 /sdcard 下面',
    'escapes-sdcard': '这个位置指向 /sdcard 之外，已拒绝',
    'no-shared-storage': '这台主机没有共享存储，已写到本机缓存',
    'invalid-path': '位置不可用，已用默认位置',
    'unwritable-fallback': '这个位置写不进去，已换到默认位置',
  }
  const en = {
    'empty': 'Empty folder, using the default',
    'not-string': 'Folder is not text, using the default',
    'too-long': 'Folder is too long, using the default',
    'nul-byte': 'Folder has an illegal character, using the default',
    'backslash': 'Folder has an illegal character, using the default',
    'not-absolute': 'Use an absolute path starting with /',
    'parent-ref': 'The folder cannot contain ..',
    'outside-sdcard': 'Only folders under /sdcard are allowed',
    'escapes-sdcard': 'That folder points outside /sdcard and was refused',
    'no-shared-storage': 'No shared storage here; wrote to the local cache',
    'invalid-path': 'That folder is unusable, using the default',
    'unwritable-fallback': 'Could not write there, moved to the default',
  }
  return (isEn ? en : zh)[reason] ?? (isEn ? 'Folder rejected, using the default' : '位置被拒绝，已用默认位置')
}

/**
 * Whether this App draws a given control.
 *
 * An App that reports no `components` list at all is the one this plugin was
 * built against, so it is treated as v2 rather than degraded into a panel that
 * used to work. An App that does list them is believed.
 */
function hasComponent(caps, name) {
  if (caps?.components === undefined) return true
  return Array.isArray(caps.components) && caps.components.includes(name)
}

/**
 * Read the value out of a control's invoke payload. The App may send the bare
 * value, `{ value }` or `{ values: [...] }` depending on the control kind, so
 * the shape itself decides instead of guessing one.
 */
function controlText(event) {
  const raw = event?.value
  if (typeof raw === 'string') return raw
  if (raw === null || typeof raw !== 'object') return null
  const inner = raw.value ?? raw.values ?? raw.text ?? raw.selected ?? raw.data?.outDirDraft ?? raw.data?.outDir ?? raw.outDirDraft ?? raw.outDir
  if (typeof inner === 'string') return inner
  if (Array.isArray(inner)) {
    const first = inner.find((item) => typeof item === 'string')
    return typeof first === 'string' ? first : null
  }
  return null
}

/**
 * Read a multi-select control's payload.
 *
 * The App never says which shape it uses, so the shape decides: an array is the
 * control's whole selection (a full set, and an empty one clears it), a bare
 * string is the single row just tapped, which flips. Size is deliberately not
 * the signal — an array holding one value is a full set too.
 *
 * Every step is type-checked rather than chained with `??`: `Array.prototype`
 * has a `values` member, so `array.values` is a function and a loose lookup
 * hands that function back instead of the selection.
 *
 * @returns `{ all: string[] }`, `{ one: string }`, or null when the payload
 *   carried no selection at all.
 */
function selectionOf(event) {
  const outer = event?.value
  let raw = outer
  if (outer !== null && typeof outer === 'object' && !Array.isArray(outer)) {
    if (Array.isArray(outer.value)) raw = outer.value
    else if (typeof outer.value === 'string') raw = outer.value
    else if (Array.isArray(outer.values)) raw = outer.values
    else if (typeof outer.values === 'string') raw = outer.values
    else if (Array.isArray(outer.selected)) raw = outer.selected
    else if (typeof outer.selected === 'string') raw = outer.selected
    else raw = null
  }
  if (Array.isArray(raw)) return { all: raw.filter((item) => typeof item === 'string') }
  if (typeof raw === 'string' && raw !== '') return { one: raw }
  return null
}

function localeIsEn(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en')
}

function pageRows() {
  const start = panelState.page * PAGE_SIZE
  return visibleRows().slice(start, start + PAGE_SIZE)
}

function pageCount() {
  return Math.max(1, Math.ceil(visibleRows().length / PAGE_SIZE))
}

/**
 * The rows the list shows: everything the store holds, minus the subagent
 * sessions while 「过滤子代理」 is ticked. `panelState.rows` keeps the full set,
 * so unticking brings the hidden rows back without another read.
 */
function visibleRows() {
  return panelState.filters.subagent
    ? panelState.rows.filter((row) => row.origin !== 'subagent')
    : panelState.rows
}

/**
 * Drop selections the list no longer shows and keep the page inside the list.
 * Called after every pass and every tick of a content filter, so what is
 * selected is always something a person can still see.
 */
function pruneSelection() {
  const live = new Set(visibleRows().map((row) => row.id))
  for (const id of [...panelState.selected]) if (!live.has(id)) panelState.selected.delete(id)
  if (panelState.page >= pageCount()) panelState.page = Math.max(0, pageCount() - 1)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function formatDate(ms) {
  if (!Number.isFinite(ms)) return '—'
  const date = new Date(ms)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** One row: title, or the id tail when the log has not been read yet. */
function rowLabel(row, isEn) {
  if (row.title) return row.title
  return isEn ? `Untitled ${row.id.slice(-8)}` : `未命名 ${row.id.slice(-8)}`
}

function rowSubtitle(row, isEn) {
  const parts = []
  // Subagent sessions are noise for a DeepSeek export; say so on the row.
  if (row.origin === 'subagent') parts.push(isEn ? 'subagent' : '子代理')
  if (row.messages === null) parts.push(isEn ? 'not read yet' : '尚未读取')
  else if (row.messages === 0) parts.push(isEn ? 'empty session' : '空会话')
  else parts.push(isEn ? `${row.messages} messages` : `${row.messages} 条消息`)
  parts.push(formatDate(row.updatedAt))
  return parts.join(' · ')
}

function subagentCount() {
  return panelState.rows.filter((row) => row.origin === 'subagent').length
}

/**
 * Reload the list.
 *
 * The pass pushes the list to the App while it runs (`onProgress`), so a store
 * with hundreds of sessions fills in instead of holding the panel on one blank
 * screen — and the caller never has to wait for it inside an action, which is
 * what used to end in 「会话导出」没有响应.
 *
 * @returns `{ ran, ok }` — `ran: false` means another pass was already in
 *   flight and this call did nothing, which is what the caller's toast has to
 *   say instead of reporting a count it never read.
 */
async function refreshRows({ force = false } = {}) {
  if (panelState.loading) return { ran: false, ok: false }
  panelState.loading = true
  panelState.error = null
  panelState.notice = null
  panelState.progress = { done: 0, total: 0 }
  try {
    const listing = await sessionRows({
      refresh: force,
      onProgress: ({ headers, done, total }) => {
        const snapshot = rowsFromHeaders(headers)
        panelState.rows = snapshot.rows
        panelState.unread = snapshot.unread
        panelState.progress = { done, total }
        pruneSelection()
        panelEmit?.(panelData())
      },
    })
    panelState.rows = listing.rows
    panelState.unread = listing.unread
    pruneSelection()
    panelState.loadedAt = Date.now()
    const unread = panelState.unread > 0 ? `，${panelState.unread} 个没读到标题` : ''
    panelState.notice = `已读取 ${panelState.rows.length} 个会话${unread}`
    return { ran: true, ok: true }
  } catch (error) {
    panelState.error = String(error?.code ?? error?.message ?? 'error')
    // A failed pass must not look like a fresh listing, or the next panel open
    // would skip the retry and the list would stay empty until a restart.
    panelState.loadedAt = 0
    return { ran: true, ok: false }
  } finally {
    panelState.loading = false
    panelState.progress = { done: 0, total: 0 }
  }
}

/** The `filters` keys currently switched on, in the order the panel lists them. */
function enabledFilterKeys() {
  const keys = []
  if (panelState.filters.tool) keys.push('tool')
  if (panelState.filters.subagent) keys.push('subagent')
  return keys
}

function panelView(_scope, caps) {
  const isEn = localeIsEn(caps?.locale)
  const zh = !isEn
  const rows = pageRows()
  const pages = pageCount()
  const canTabs = hasComponent(caps, 'tabs')
  const canMetric = hasComponent(caps, 'metric')
  const canEmpty = hasComponent(caps, 'emptyState')
  // `textField` is a v2-only control. An App that does not list it gets the old
  // v1 panel with the folder fixed at the default, instead of a panel that fails
  // to draw; the export itself is identical.
  const canPickFolder = hasComponent(caps, 'textField')

  const title = (text) => ({ type: 'text', text, style: { size: 'subtitle', weight: 'semibold' } })
  const muted = (text) => ({ type: 'text', text, tone: 'muted', style: { size: 'caption' } })
  const button = (label, action, extra = {}) => ({ label, action, ...extra })

  // ---- header: the three numbers that matter, at a glance ----------------
  const head = []
  const shown = visibleRows().length
  if (canMetric) {
    const subs = subagentCount()
    head.push({
      type: 'grid',
      columns: 2,
      children: [
        {
          type: 'metric',
          label: zh ? '会话总数' : 'Sessions',
          value: String(shown),
          caption: subs > 0
            ? (panelState.filters.subagent
              ? (zh ? `已隐藏 ${subs} 个子代理` : `${subs} subagent hidden`)
              : (zh ? `含 ${subs} 个子代理` : `incl. ${subs} subagent`))
            : null,
        },
        {
          type: 'metric',
          label: zh ? '已选' : 'Selected',
          value: String(panelState.selected.size),
          tone: panelState.selected.size > 0 ? 'info' : undefined,
          caption: zh ? `最多 ${MAX_SELECTED} 个` : `up to ${MAX_SELECTED}`,
        },
      ],
    })
  } else {
    head.push({
      type: 'keyValue',
      items: [
        [zh ? '会话总数' : 'Sessions', String(shown)],
        [zh ? '已选' : 'Selected', String(panelState.selected.size)],
      ],
    })
  }
  if (panelState.error) {
    head.push({ type: 'callout', tone: 'bad', text: zh ? `无法列出会话（${panelState.error}）` : `Cannot list sessions (${panelState.error})` })
  }
  if (panelState.exportError) {
    head.push({ type: 'callout', tone: 'bad', text: zh ? `导出失败（${panelState.exportError}）` : `Export failed (${panelState.exportError})` })
  }

  // ---- tab 1: pick the sessions -----------------------------------------
  const pick = []
  if (rows.length === 0) {
    if (canEmpty) {
      pick.push({
        type: 'emptyState',
        title: panelState.loading ? (zh ? '正在读取会话…' : 'Loading sessions…') : (zh ? '没有会话' : 'No sessions'),
        icon: 'downloads',
        message: panelState.loading
          ? null
          : (zh ? '这个引擎里还没有保存过会话。' : 'This engine has no stored sessions yet.'),
      })
    } else {
      pick.push({
        type: 'text',
        tone: 'muted',
        text: panelState.loading
          ? (zh ? '正在读取会话…' : 'Loading sessions…')
          : (zh ? '没有找到会话。' : 'No sessions found.'),
      })
    }
  } else {
    pick.push({
      type: 'options',
      id: 'toggle',
      multi: true,
      options: rows.map((row) => ({
        label: rowLabel(row, isEn).slice(0, 40),
        description: rowSubtitle(row, isEn).slice(0, 80),
        value: row.id,
      })),
      // Bound to the pushed data, so the App draws the checked state itself
      // instead of waiting for the engine to echo it back.
      selected: { $: 'data.selected' },
    })
    pick.push({
      type: 'actions',
      items: [
        button(zh ? '选中本页' : 'Select page', 'selectPage', { style: 'plain' }),
        // No count here: an unread row's message count is not known yet, and a
        // number that changes after the tap reads as a broken button.
        button(zh ? '只选真实对话' : 'Real chats only', 'selectReal', { style: 'plain' }),
        button(zh ? '清空' : 'Clear', 'clearAll', { style: 'plain' }),
      ],
    })
    const realListed = visibleRows().filter((row) => row.origin !== 'subagent')
    const shells = realListed.filter((row) => row.messages === 0).length
    const unknownReal = realListed.filter((row) => row.messages === null).length
    if (shells > 0 || unknownReal > 0) {
      const parts = []
      if (shells > 0) parts.push(zh
        ? `有 ${shells} 个空会话（没有任何一轮对话），导出时会被跳过，「只选真实对话」也不会勾它们`
        : `${shells} empty session(s) carry no turn and are skipped by the export; "Real chats only" leaves them out too`)
      if (unknownReal > 0) parts.push(zh
        ? `还有 ${unknownReal} 个没读到消息数，点「只选真实对话」时会先读一遍再决定`
        : `${unknownReal} row(s) have no message count yet; "Real chats only" reads them before deciding`)
      pick.push(muted(parts.join(zh ? '；' : '; ')))
    }
    if (pages > 1) {
      pick.push(muted(zh ? `第 ${panelState.page + 1} / ${pages} 页` : `Page ${panelState.page + 1} / ${pages}`))
      pick.push({
        type: 'actions',
        items: [
          button(zh ? '上一页' : 'Previous', 'pagePrev', { style: 'plain' }),
          button(zh ? '下一页' : 'Next', 'pageNext', { style: 'plain' }),
        ],
      })
    }
    if (panelState.unread > 0) {
      pick.push(muted(zh
        ? `还有 ${panelState.unread} 个会话没读到标题，点「刷新列表」补齐。`
        : `${panelState.unread} session(s) have no title yet; tap "Refresh" to read them.`))
    }
  }

  // ---- tab 2: where it goes and what goes in ----------------------------
  // dsh-go has no "pick a folder to save" surface (pickFile only reads), so the
  // folder is typed here or tapped from the presets.
  //
  // No `form` wrapper: on the phone its label and submit row crowded the text
  // box and clipped it at the top. A plain textField plus an explicit action is
  // the same behaviour with a layout the panel controls.
  //
  // Presets go through `actions`, not `chips`: `chips` is an inputV2 control and
  // the schema makes an inputV2 control interactive only "when bind is present"
  // (view.schema.json, $defs.inputV2) — with no bind the chips drew but a tap
  // invoked nothing. An `actions` button always sends its `action` back.
  const setup = [title(zh ? '导出位置' : 'Export folder')]
  if (canPickFolder) {
    setup.push({
      type: 'textField',
      label: zh ? '文件夹（/sdcard 下）' : 'Folder (under /sdcard)',
      // Bound to a draft, never to the committed folder: a half-typed path must
      // not be the one an export writes to.
      bind: 'data.outDirDraft',
      value: outDirDraft ?? outDir,
      placeholder: DEFAULT_OUT_DIR,
      maxLength: OUT_DIR_MAX,
      onChange: 'outDirTyping',
    })
    setup.push({
      type: 'actions',
      items: [button(zh ? '使用这个位置' : 'Use this folder', 'outDirSet', { style: 'plain' })],
    })
  }
  for (let start = 0; start < OUT_DIR_PRESETS.length; start += RESERVED_ACTIONS) {
    setup.push({
      type: 'actions',
      items: OUT_DIR_PRESETS.slice(start, start + RESERVED_ACTIONS).map((preset, offset) => ({
        label: preset.label,
        // The index, not the path: the action id stays short and the preset
        // table stays the single source of truth for what a preset means.
        action: `preset${start + offset}`,
        style: 'plain',
      })),
    })
  }
  setup.push({ type: 'keyValue', items: [[zh ? '当前写入' : 'Writing to', outDir]] })
  if (outDirWarning) {
    setup.push({ type: 'callout', tone: 'warn', text: outDirReasonText(outDirWarning, isEn) })
  }

  setup.push({ type: 'divider', size: 'S' })
  setup.push(title(zh ? '导出内容' : 'Export content'))
  // An `options` multi-select rather than a checkbox row: the view schema has no
  // standalone checkbox, and `options` already drives the session list above, so
  // the App draws the tick state itself from `selected`.
  setup.push({
    type: 'options',
    id: 'filter',
    multi: true,
    options: [
      {
        label: zh ? '过滤调用工具' : 'Filter tool calls',
        description: zh ? '不导出 TOOL_SEARCH / TOOL_OPEN 以及 [tool] 文本' : 'Leave TOOL_SEARCH / TOOL_OPEN and [tool] text out',
        value: 'tool',
      },
      {
        label: zh ? '过滤子代理' : 'Filter subagents',
        description: zh ? '勾选后列表里不再出现子代理会话' : 'Subagent sessions stay out of the list',
        value: 'subagent',
      },
    ],
    selected: { $: 'data.filterKeys' },
  })
  const ticked = []
  if (panelState.filters.tool) ticked.push(zh ? '导出的对话里不会有工具调用' : 'no tool calls in the archive')
  if (panelState.filters.subagent) ticked.push(zh ? '列表里不再出现子代理会话' : 'subagent sessions are hidden')
  setup.push(muted(ticked.length > 0
    ? (zh ? `已勾选：${ticked.join('；')}。` : `On: ${ticked.join('; ')}.`)
    : (zh ? '没勾：导出全部内容。' : 'Off: everything is exported.')))

  // ---- the result, shown on both tabs -----------------------------------
  const outcome = []
  if (panelState.loading && panelState.progress.total > 0) {
    outcome.push({
      type: 'progress',
      value: panelState.progress.done,
      max: panelState.progress.total,
      label: zh ? '正在读取会话' : 'Reading sessions',
      caption: zh
        ? `已读 ${panelState.progress.done} / ${panelState.progress.total} 个日志`
        : `${panelState.progress.done} / ${panelState.progress.total} logs read`,
    })
  }
  if (panelState.exporting) {
    outcome.push({
      type: 'progress',
      value: 0,
      max: 1,
      label: zh ? '正在导出' : 'Exporting',
      caption: zh ? '读取会话与图片' : 'reading sessions and images',
    })
  }
  if (panelState.notice && !panelState.loading) {
    outcome.push(muted(panelState.notice))
  }
  const result = panelState.result
  if (result) {
    outcome.push({
      type: 'callout',
      tone: 'good',
      text: zh
        ? `已导出 ${result.sessions} 个会话、${result.messages} 条消息、${formatBytes(result.bytes)}`
        : `Exported ${result.sessions} session(s), ${result.messages} messages, ${formatBytes(result.bytes)}`,
    })
    outcome.push({
      type: 'keyValue',
      items: [
        [zh ? '保存位置' : 'Saved to', result.outFile],
        [zh ? '图片' : 'Images', String(result.images)],
      ],
    })
    const warnings = []
    if ((result.imagesMissing ?? 0) > 0) {
      warnings.push(zh
        ? `${result.imagesMissing} 张图片没有可读字节，只写了占位。`
        : `${result.imagesMissing} image(s) had no stored bytes and were left as placeholders.`)
    }
    if (Array.isArray(result.missingSessions) && result.missingSessions.length > 0) {
      warnings.push(zh
        ? `${result.missingSessions.length} 个所选会话已不存在，已跳过。`
        : `${result.missingSessions.length} selected session(s) no longer exist and were skipped.`)
    }
    if (Array.isArray(result.emptySessions) && result.emptySessions.length > 0) {
      warnings.push(zh
        ? `${result.emptySessions.length} 个所选会话没有任何消息，已跳过。`
        : `${result.emptySessions.length} selected session(s) had no messages and were skipped.`)
    }
    if (Array.isArray(result.unimportableSessions) && result.unimportableSessions.length > 0) {
      warnings.push(zh
        ? `${result.unimportableSessions.length} 个所选会话里没有用户发言，导入会失败，已跳过。`
        : `${result.unimportableSessions.length} selected session(s) have no user message and would fail to import; skipped.`)
    }
    if (Array.isArray(result.failedSessions) && result.failedSessions.length > 0) {
      warnings.push(zh
        ? `${result.failedSessions.length} 个会话的日志读不出来，已跳过。`
        : `${result.failedSessions.length} session log(s) could not be read and were skipped.`)
    }
    if ((result.droppedReplies ?? 0) > 0) {
      warnings.push(zh
        ? `${result.droppedReplies} 段回复前面没有用户发言，导入时会被丢掉，已跳过。`
        : `${result.droppedReplies} reply fragment(s) had no user turn in front of them and were skipped.`)
    }
    if (result.dirWarning) warnings.push(outDirReasonText(result.dirWarning, isEn))
    for (const text of warnings) outcome.push({ type: 'callout', tone: 'warn', text })
  }

  // ---- footer: the two things a person actually presses -----------------
  const foot = [
    {
      type: 'actions',
      items: [
        button(zh ? '导出选中' : 'Export selected', 'export', { style: 'primary' }),
        button(zh ? '刷新列表' : 'Refresh', 'refresh', { style: 'plain' }),
      ],
    },
  ]
  if (panelState.selected.size === 0 && !panelState.result && !panelState.loading) {
    foot.push(muted(zh ? '还没有选中任何会话。' : 'Nothing selected yet.'))
  }

  const children = [...head]
  if (canTabs) {
    // One block per screen: the list is what a person comes here for, the
    // folder and the content switch are set once and forgotten.
    children.push({
      type: 'tabs',
      items: [
        { label: zh ? '选择会话' : 'Sessions', children: pick },
        { label: zh ? '导出设置' : 'Settings', children: setup },
      ],
    })
  } else {
    children.push(...pick, { type: 'divider', size: 'S' }, ...setup)
  }
  children.push(...outcome, ...foot)

  const title2 = zh ? '会话导出' : 'Session Export'
  // v2 only when a v2-only control is actually in the tree; an old App keeps the
  // v1 rendering path it knows.
  const v2 = canPickFolder || canTabs || canMetric || canEmpty
  return v2 ? { v: 2, type: 'stack', title: title2, children } : { type: 'stack', title: title2, children }
}

function panelData() {
  return {
    rev: revision,
    outDir,
    // The text box binds here. It follows the committed folder until the person
    // types, then follows the typing — so the box never shows a stale path and
    // never becomes the folder an export uses.
    outDirDraft: outDirDraft ?? outDir,
    outDirWarning,
    selected: [...panelState.selected],
    sessions: visibleRows().length,
    page: panelState.page,
    pages: pageCount(),
    loading: panelState.loading,
    progress: { ...panelState.progress },
    notice: panelState.notice ?? null,
    result: panelState.result ?? null,
    error: panelState.error ?? null,
    exportError: panelState.exportError ?? null,
    exporting: panelState.exporting,
    // Read by the filter control so the drawn state matches what an export
    // will actually do; the App never remembers these itself.
    filters: { ...panelState.filters },
    // An `options` control's `selected` takes a list of values, so the booleans
    // are projected into the enabled keys here.
    filterKeys: enabledFilterKeys(),
  }
}

/* Commit a folder the person explicitly chose (button or preset) and remember it. */
function commitOutDir(raw) {
  const checked = checkOutDir(raw)
  if (checked.dir === null) {
    // The one place a refusal becomes visible: the person pressed something, so
    // telling them why the folder did not take is help, not noise. The previous
    // folder stays, so a typo can never send an export to `/root` or through `..`.
    outDirWarning = checked.reason ?? 'invalid-path'
    bump()
    return { toast: outDirReasonText(outDirWarning, false).slice(0, 40), patch: panelData(), refresh: true }
  }
  outDir = checked.dir
  outDirDraft = checked.dir
  outDirWarning = null
  void savePrefs()
  bump()
  return { toast: `导出位置：${outDir}`.slice(0, 40), patch: panelData(), refresh: true }
}

/**
 * One action per preset (`preset0`, `preset1`, …), generated from the table so
 * the panel view and the handlers cannot drift apart. `actions` items carry an
 * action id, not a value, so the index is what travels back.
 */
function presetActions() {
  const out = {}
  for (let index = 0; index < OUT_DIR_PRESETS.length; index += 1) {
    out[`preset${index}`] = () => commitOutDir(OUT_DIR_PRESETS[index].value)
  }
  return out
}

function registerPanel(panelCtx) {
  panelCtx.dshGo.panel('deepseek-export', {
    view: panelView,
    data: (_scope, emit) => {
      panelEmit = emit
      // The ticks are remembered across visits (they live in prefs), so opening
      // the panel shows the same filtering the last export used.
      emit(panelData())
      // The first open (and any open after a restart) fills the list on demand.
      if (Date.now() - panelState.loadedAt > 10_000) {
        void refreshRows().then(() => emit(panelData()), () => emit(panelData()))
      }
      return () => {
        panelEmit = null
      }
    },
    actions: {
      /**
       * The text box's `onChange`. It records what is being typed and nothing
       * else: `outDir` stays on the last folder the person confirmed, so a
       * half-typed path (which may already be legal, e.g. `/sdcard/D`) can never
       * become the folder an export writes to or that `savePrefs` remembers.
       * It also never raises the warning box: the yellow "位置为空，已用默认位置"
       * was this handler reacting to the App's own empty-value echo at first
       * render, which is what the person saw before they had typed anything.
       */
      outDirTyping: (_scope, event) => {
        const text = controlText(event)
        // No value in the echo: nothing to record, and certainly nothing to warn
        // about. Answering with the current data keeps the box in step.
        if (text === null) return { patch: panelData() }
        outDirDraft = text
        return { patch: panelData() }
      },
      /**
       * "Use this folder" — the only place a refusal becomes visible. The value
       * comes from the field when the App sends it, and from the recorded draft
       * when it only sends the tap (a button carries no field value).
       */
      outDirSet: (_scope, event) => commitOutDir(controlText(event) ?? outDirDraft ?? outDir),
      ...presetActions(),
      /**
       * The session multi-select. An array is the control's whole selection →
       * replace (an empty one clears); a bare string is the one row just tapped
       * → flip that row. Size is deliberately not the signal: an array holding
       * exactly one id is a full set too, and flipping it would deselect the
       * person's last choice.
       */
      toggle: (_scope, event) => {
        const picked = selectionOf(event)
        if (picked === null) return { toast: '没有读到选择' }
        if (picked.all !== undefined) {
          panelState.selected = new Set(picked.all)
        } else if (panelState.selected.has(picked.one)) {
          panelState.selected.delete(picked.one)
        } else {
          panelState.selected.add(picked.one)
        }
        bump()
        return { patch: panelData(), refresh: true }
      },
      selectPage: () => {
        for (const row of pageRows()) panelState.selected.add(row.id)
        bump()
        return { patch: panelData(), refresh: true }
      },
      selectReal: async () => {
        // An empty shell and a real conversation look the same until the log is
        // read, so read the rows this visit has not seen yet. Past the limit it
        // answers with what it knows instead of holding the tap.
        const unknown = visibleRows().filter((row) => row.origin !== 'subagent' && row.messages === null)
        if (unknown.length > 0) {
          const batch = unknown.slice(0, REAL_READ_LIMIT).map((row) => row.id)
          await Promise.race([
            readSummaries(batch),
            new Promise((resolve) => setTimeout(resolve, REAL_READ_TIMEOUT_MS)),
          ])
          syncRowsFromCache()
        }
        panelState.selected.clear()
        let shells = 0
        let stillUnknown = 0
        for (const row of visibleRows()) {
          if (row.origin === 'subagent') continue
          // `messages === null` after the read means the log would not open.
          // Leaving it out is the honest answer: it is not known to be empty,
          // but it is not known to be exportable either.
          if (row.messages === null) { stillUnknown += 1; continue }
          if (row.messages === 0) { shells += 1; continue }
          panelState.selected.add(row.id)
        }
        bump()
        const skipped = []
        if (shells > 0) skipped.push(`${shells} 个空会话`)
        if (stillUnknown > 0) skipped.push(`${stillUnknown} 个没读到的`)
        const note = skipped.length > 0 ? `，跳过 ${skipped.join('和')}` : ''
        return {
          toast: `已选 ${panelState.selected.size} 个真实对话${note}`.slice(0, 40),
          patch: panelData(),
          refresh: true,
        }
      },
      clearAll: () => {
        panelState.selected.clear()
        bump()
        return { patch: panelData(), refresh: true }
      },
      pagePrev: () => {
        panelState.page = Math.max(0, panelState.page - 1)
        bump()
        return { patch: panelData(), refresh: true }
      },
      pageNext: () => {
        panelState.page = Math.min(pageCount() - 1, panelState.page + 1)
        bump()
        return { patch: panelData(), refresh: true }
      },
      /**
       * 「刷新列表」. The App stops waiting for an action after a few seconds and
       * answers 「会话导出」没有响应, so this never waits for the store: it starts
       * the pass, answers at once, and the list arrives through `emit` while it
       * fills in. What the pass has to say lands in the panel's notice line.
       */
      refresh: () => {
        if (panelState.loading) return { toast: '正在读取，请稍候', patch: panelData(), refresh: true }
        void refreshRows({ force: true }).then(
          () => { bump(); panelEmit?.(panelData()) },
          () => { bump(); panelEmit?.(panelData()) },
        )
        return { toast: '正在刷新列表…', patch: panelData(), refresh: true }
      },
      /**
       * The content multi-select. Like the session list, the whole selection
       * arrives as an array (empty clears it) and a single tap may arrive as a
       * bare string, so the payload's shape decides which reading applies.
       * State lives in `panelState` only — nothing is written to prefs, and a
       * new visit starts with everything on again.
       */
      filter: (_scope, event) => {
        const picked = selectionOf(event)
        if (picked === null) return { toast: '没有读到勾选' }
        const keys = picked.all !== undefined
          ? picked.all
          : enabledFilterKeys().includes(picked.one)
            ? enabledFilterKeys().filter((key) => key !== picked.one)
            : [...enabledFilterKeys(), picked.one]
        panelState.filters = { tool: keys.includes('tool'), subagent: keys.includes('subagent') }
        // Remembered for the next visit; a write failure only costs the memory.
        void savePrefs()
        // Hiding the subagent rows must not leave a hidden row selected, or it
        // would still be exported while the list says it is not there.
        pruneSelection()
        bump()
        return { patch: panelData(), refresh: true }
      },
      /**
       * 「导出选中」. Answered the same way as the refresh: a long export used to
       * run past the App's patience for an action and report 「没有响应」 while
       * the file was still being written. The result card arrives through `emit`.
       */
      export: () => {
        const ids = [...panelState.selected]
        if (ids.length === 0) return { toast: '先勾选要导出的会话' }
        if (ids.length > MAX_SELECTED) return { toast: `一次最多导出 ${MAX_SELECTED} 个会话` }
        if (panelState.exporting) return { toast: '正在导出，请稍候' }
        panelState.exporting = true
        panelState.result = null
        panelState.exportError = null
        bump()
        void runExport(ids)
        return { toast: '正在导出…', patch: panelData(), refresh: true }
      },
    },
  })
}

/**
 * Write the archive and record what happened, then push the outcome to the
 * panel. Runs detached from the action that started it, so nothing here is
 * racing the App's patience for an answer.
 */
async function runExport(ids) {
  try {
    const result = await exportToDisk(ids, outDir, panelState.filters)
    panelState.result = {
      sessions: result.sessions,
      messages: result.messages,
      images: result.images,
      imagesMissing: result.imagesMissing,
      droppedReplies: result.droppedReplies ?? 0,
      bytes: result.bytes,
      outFile: result.outFile,
      outDir: result.outDir,
      dirWarning: result.dirWarning ?? null,
      missingSessions: result.missingSessions ?? [],
      emptySessions: result.emptySessions ?? [],
      unimportableSessions: result.unimportableSessions ?? [],
      failedSessions: result.failedSessions ?? [],
    }
    // A successful run must not leave the previous failure on screen.
    panelState.exportError = null
  } catch (error) {
    panelState.exportError = String(error?.code ?? error?.message ?? 'error')
  } finally {
    panelState.exporting = false
    bump()
    panelEmit?.(panelData())
  }
}

// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  logger = ctx.logger ?? null
  hostCtx = ctx

  // The remembered export folder comes back before any view or export runs.
  void loadPrefs().then(() => bump(), () => bump())

  ctx.inject(['sessionPersistence'], (svc) => {
    persistence = svc.sessionPersistence
    notifyPersistence?.()
    // A freshly bound service means the cached titles belong to another process.
    summaryCache.clear()
    panelState.loadedAt = 0
    bump()
  })

  ctx.inject(['dshGo'], (panelCtx) => {
    try {
      registerPanel(panelCtx)
    } catch (error) {
      warn(`the native panel is unavailable (${error?.code ?? 'error'})`)
    }
  })

  ctx.inject(['webServer'], (hostCtx) => {
    for (const route of [sessionsRoute(ctx), readRoute(ctx), exportRoute(ctx), prefsRoute(ctx)]) {
      hostCtx.effect(() => hostCtx.webServer.register(route))
    }
  })
}
