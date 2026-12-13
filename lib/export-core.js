/**
 * DSH session -> DeepSeek official export format v3 (ZIP).
 *
 * Writes only the fields the official importer validates
 * (dsh-deepseek-chat-import lib/index.js:23-145). Nothing else is emitted.
 *
 * Only Node built-ins are used; the ZIP writer is hand-rolled (method 0 = store).
 * Session logs are read through the host's `sessionPersistence` service when one
 * is supplied, so this module never hand-decodes the on-disk log format.
 */

import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Absolute DSH home directory. Resolved on every call: never baked in. */
export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured !== '') return configured
  return join(homedir(), '.dsh')
}

export function sessionRoot() {
  return join(dshHome(), 'sessions')
}

export function attachmentRoot() {
  return join(dshHome(), 'attachments', 'v1')
}

/** Image media types the official importer accepts in `_files/` entries. */
const IMAGE_EXT = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
])

/** DSH `source.kind` values that count as a human turn in the transcript. */
const DEFAULT_USER_SOURCE_KINDS = ['user']

/**
 * DSH `source.kind` values that are definitely *not* the main agent speaking.
 *
 * A delegated agent's output reaches the parent log as an `assistant/message`
 * too; without this filter its words are appended to the main reply and two
 * people's sentences end up in one bubble.
 *
 * The test is a deny-list, not a whitelist, because DSH 0.3.0 opened the set:
 * "user messages carry any producer's kind, and consumers fall through unknown
 * kinds". A whitelist of `['model']` would silently drop every reply the day
 * the engine renames its own source; an unknown kind is therefore kept.
 */
const NON_ASSISTANT_SOURCE_KINDS = new Set([
  'subagent',
  'subagent-settled',
  'tool',
  'system-prompt',
  'compact-checkpoint',
  'ptc-mode',
])

/** Whether an `assistant/message` source is the main agent's own voice. */
function isMainAgentSource(kind) {
  if (typeof kind !== 'string' || kind === '') return true
  if (NON_ASSISTANT_SOURCE_KINDS.has(kind)) return false
  // Producer-specific sources are namespaced, e.g. `subagent:research`.
  return !kind.startsWith('subagent')
}

// ---------------------------------------------------------------------------
// ZIP (store-only)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980)
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

/**
 * Build a stored (uncompressed) ZIP archive.
 * @param entries - ordered `{ name, data }`; `data` is a Buffer or string.
 * @param options.mtime - modification timestamp recorded on every entry.
 * @returns the archive bytes.
 */
export function buildZip(entries, options = {}) {
  if (entries.length > 0xffff) throw new Error('too many entries for a non-ZIP64 archive')
  const when = dosDateTime(options.mtime ?? new Date())
  const chunks = []
  const central = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8')
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(0, 8) // method 0 = store
    local.writeUInt16LE(when.dosTime, 10)
    local.writeUInt16LE(when.dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBytes, data)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4) // version made by
    cd.writeUInt16LE(20, 6) // version needed
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt16LE(when.dosTime, 12)
    cd.writeUInt16LE(when.dosDate, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBytes.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([cd, nameBytes]))

    offset += local.length + nameBytes.length + data.length
  }

  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, directory, end])
}

/**
 * A stored-ZIP writer that hands each entry to a sink as it is produced.
 *
 * `buildZip` assembles the whole archive in memory, so a phone exporting a few
 * hundred sessions held every JSON body and every image at once — several times
 * the archive size once `Buffer.concat` and the string copies are counted, which
 * is what made the app die mid-export. This writer keeps one entry in flight and
 * lets the caller stream the bytes to a file or a socket.
 *
 * @param sink - `{ write(chunk): void | Promise<void> }`. Backpressure and
 *   closing belong to the caller; `finish` only writes the directory.
 * @param options.mtime - modification timestamp recorded on every entry.
 * @returns `{ add(name, data), finish() }`; `add` and `finish` are async.
 */
export function createZipWriter(sink, options = {}) {
  const when = dosDateTime(options.mtime ?? new Date())
  const central = []
  let offset = 0
  let count = 0

  const push = async (chunk) => {
    offset += chunk.length
    await sink.write(chunk)
  }

  return {
    /** Append one entry. A duplicate name is refused by the caller, not here. */
    async add(name, data) {
      const nameBytes = Buffer.from(String(name), 'utf8')
      const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
      if (body.length > 0xfffffffe) throw new Error(`entry too large for a non-ZIP64 archive: ${name}`)
      const crc = crc32(body)

      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4)
      local.writeUInt16LE(0x0800, 6)
      local.writeUInt16LE(0, 8)
      local.writeUInt16LE(when.dosTime, 10)
      local.writeUInt16LE(when.dosDate, 12)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(body.length, 18)
      local.writeUInt32LE(body.length, 22)
      local.writeUInt16LE(nameBytes.length, 26)
      local.writeUInt16LE(0, 28)
      await push(local)
      await push(nameBytes)
      await push(body)

      const cd = Buffer.alloc(46)
      cd.writeUInt32LE(0x02014b50, 0)
      cd.writeUInt16LE(20, 4)
      cd.writeUInt16LE(20, 6)
      cd.writeUInt16LE(0x0800, 8)
      cd.writeUInt16LE(0, 10)
      cd.writeUInt16LE(when.dosTime, 12)
      cd.writeUInt16LE(when.dosDate, 14)
      cd.writeUInt32LE(crc, 16)
      cd.writeUInt32LE(body.length, 20)
      cd.writeUInt32LE(body.length, 24)
      cd.writeUInt16LE(nameBytes.length, 28)
      cd.writeUInt16LE(0, 30)
      cd.writeUInt16LE(0, 32)
      cd.writeUInt16LE(0, 34)
      cd.writeUInt16LE(0, 36)
      cd.writeUInt32LE(0, 38)
      cd.writeUInt32LE(offset - body.length - nameBytes.length - local.length, 42)
      central.push(Buffer.concat([cd, nameBytes]))
      count += 1
    },

    /** Write the central directory and the end record. */
    async finish() {
      const started = offset
      const directory = Buffer.concat(central)
      await push(directory)
      const end = Buffer.alloc(22)
      end.writeUInt32LE(0x06054b50, 0)
      end.writeUInt16LE(0, 4)
      end.writeUInt16LE(0, 6)
      end.writeUInt16LE(count, 8)
      end.writeUInt16LE(count, 10)
      end.writeUInt32LE(directory.length, 12)
      end.writeUInt32LE(started, 16)
      end.writeUInt16LE(0, 20)
      await push(end)
      return { entries: count, bytes: offset }
    },
  }
}

/**
 * A sink that writes to a file, one entry at a time.
 * @param path - target file; created or truncated.
 * @returns `{ write, close, stream }`.
 */
export function createFileSink(path) {
  const stream = createWriteStream(path)
  let failure = null
  stream.on('error', (error) => { failure = error })
  return {
    stream,
    write(chunk) {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure)
        const ok = stream.write(chunk, (error) => {
          if (error) reject(error)
        })
        if (ok) resolve()
        else stream.once('drain', resolve)
      })
    },
    close() {
      return new Promise((resolve, reject) => {
        if (failure) return reject(failure)
        stream.once('error', reject)
        stream.end(() => resolve())
      })
    },
  }
}

// ---------------------------------------------------------------------------
// Session access
// ---------------------------------------------------------------------------

let fallbackContext

/**
 * Import one of the engine's own packages. Inside the plugin the host supplies
 * the service, so this only runs for a standalone caller (a script or a test),
 * where `@deepseek-ai/*` lives in the engine's tree, not in the plugin's.
 */
async function importOfficial(specifier) {
  try {
    return await import(specifier)
  } catch (firstError) {
    const bases = []
    if (typeof process.env.DSH_RUNTIME_MODULES === 'string' && process.env.DSH_RUNTIME_MODULES !== '') {
      bases.push(join(process.env.DSH_RUNTIME_MODULES, 'noop.js'))
    }
    if (typeof process.argv[1] === 'string' && process.argv[1] !== '') bases.push(process.argv[1])
    // The engine checkout that started this process, if it is the standard one.
    bases.push('/opt/dsh/noop.js')
    for (const base of bases) {
      try {
        const req = createRequire(base)
        return await import(pathToFileURL(req.resolve(specifier)).href)
      } catch { /* try the next base */ }
    }
    throw firstError
  }
}

/**
 * Resolve a `sessionPersistence` service. The plugin passes the host's service
 * (imported officially, same instance the engine uses); a standalone caller
 * (a script, a test) gets a private read-only context over the same root.
 */
async function openPersistence(explicit) {
  if (explicit && typeof explicit.open === 'function') return explicit
  if (fallbackContext) return fallbackContext
  const { Context } = await importOfficial('@deepseek-ai/cordis')
  const persistence = await importOfficial('@deepseek-ai/dsh-session-persistence-jsonl')
  const ctx = new Context()
  ctx.plugin(persistence, { root: sessionRoot(), compression: 'zstd' })
  for (let attempt = 0; attempt < 60; attempt++) {
    const service = ctx.get('sessionPersistence')
    if (service) {
      fallbackContext = service
      return fallbackContext
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('sessionPersistence service did not become available')
}

/** List every stored session header, newest first. */
export async function listSessions(service) {
  const persistence = await openPersistence(service)
  const snapshots = await persistence.list()
  const rows = snapshots.map((snapshot) => ({
    id: snapshot.header.id,
    createdAt: snapshot.header.createdAt ?? null,
    cwd: typeof snapshot.header.cwd === 'string' ? snapshot.header.cwd : null,
    parentSession: snapshot.header.parentSession ?? null,
    origin: snapshot.header.origin ?? null,
    sizeBytes: snapshot.sizeBytes ?? null,
  }))
  rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  return rows
}

async function readSessionEvents(persistence, sessionId) {
  const handle = await persistence.open(sessionId, 'read')
  try {
    const slice = await handle.read()
    return slice.events
  } finally {
    await handle.close()
  }
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

function digestOf(attachmentId) {
  const match = /^sha256:([a-f0-9]{64})$/.exec(String(attachmentId))
  return match?.[1]
}

/** Deterministic UUID-shaped file id so the importer strips it back off the name. */
function fileIdFromDigest(digest) {
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`
}

async function readImageBytes(attachmentId) {
  const digest = digestOf(attachmentId)
  if (!digest) return undefined
  try {
    return await readFile(join(attachmentRoot(), 'objects', digest.slice(0, 2), digest))
  } catch {
    return undefined
  }
}

function leafName(name, fallback) {
  if (typeof name !== 'string') return fallback
  const leaf = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)
  const clean = leaf.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_').trim()
  return clean === '' ? fallback : clean
}

// ---------------------------------------------------------------------------
// Conversation conversion
// ---------------------------------------------------------------------------

function isoTime(time, fallback) {
  const value = Number.isFinite(time) ? time : fallback
  return new Date(value).toISOString()
}

/** Same truncation the session list shows, so both surfaces agree on a title. */
const TITLE_FALLBACK_MAX = 48

function pickTitle(events, firstUserText) {
  let title
  for (const event of events) {
    if (event.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
  }
  if (typeof title === 'string' && title.trim() !== '') return title.trim()
  if (typeof firstUserText === 'string') {
    // Collapse whitespace: a multi-line first message must not become a
    // multi-line title (the list already collapses it, see titleFromEvents).
    const text = firstUserText.replace(/\s+/g, ' ').trim()
    if (text !== '') {
      return text.length > TITLE_FALLBACK_MAX ? `${text.slice(0, TITLE_FALLBACK_MAX)}…` : text
    }
  }
  return null
}

/** Flatten one message's content blocks into ordered fragment descriptors. */
function describeBlocks(blocks) {
  const items = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const last = items[items.length - 1]
      if (last?.kind === 'text') last.text += `\n${block.text}`
      else items.push({ kind: 'text', text: block.text })
    } else if (block?.type === 'reasoning' && typeof block.text === 'string') {
      const last = items[items.length - 1]
      if (last?.kind === 'think') last.text += `\n${block.text}`
      else items.push({ kind: 'think', text: block.text })
    } else if (block?.type === 'tool-call') {
      // Never dropped: mapped to TOOL_SEARCH / TOOL_OPEN when it corresponds to a
      // web tool, degraded to RESPONSE text otherwise (see toolFragment).
      items.push({ kind: 'tool', name: block.name, callId: block.id, args: block.arguments })
    } else if (block?.type === 'image' || block?.type === 'file') {
      items.push({ kind: block.type, attachment: block.attachment })
    }
  }
  return items
}

/** DSH tool names with an official `TOOL_SEARCH` counterpart. */
const SEARCH_TOOLS = new Set(['web_search', 'x_search'])

/** DSH tool names with an official `TOOL_OPEN` counterpart. */
const OPEN_TOOLS = new Set(['web_fetch', 'read_page'])

/** Longest excerpt kept when a tool call or result is inlined as RESPONSE text. */
const TOOL_TEXT_LIMIT = 1800

function clip(text, limit) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/** Parse a tool call's raw `arguments`; a malformed value yields `{}`. */
function toolArguments(raw) {
  // DSH hands `arguments` over as a JSON string, but some tool steps carry the
  // already-parsed object. Both have to reach the same place.
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** Render a tool call's arguments as one line of text, never `[object Object]`. */
function argsAsText(raw) {
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'string') return raw.trim()
  try {
    return JSON.stringify(raw) ?? ''
  } catch {
    return String(raw)
  }
}

/**
 * Pull `{ url, title }` pairs out of a tool result's text.
 * A DSH search result is usually JSON, so that is tried first; markdown links
 * are the fallback for a tool that answers with prose.
 */
function searchResultsFromText(text) {
  if (typeof text !== 'string' || text === '') return []
  const fromJson = searchResultsFromJson(text)
  if (fromJson.length > 0) return fromJson
  const results = []
  const seen = new Set()
  const pattern = /\[([^\]\n]{1,300})\]\((https?:\/\/[^\s)]+)\)/gu
  for (let match = pattern.exec(text); match !== null && results.length < 12; match = pattern.exec(text)) {
    const url = match[2]
    if (seen.has(url)) continue
    seen.add(url)
    const title = match[1].trim()
    results.push({ url, title: title === '' ? null : title, snippet: null, published_at: null })
  }
  return results
}

/** The list a JSON search result carries its sources in, in the order tried. */
const SEARCH_RESULT_KEYS = ['sources', 'results', 'items', 'data', 'web_results']

/** Read `{ url, title, snippet }` entries out of a JSON search result. */
function searchResultsFromJson(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  let list = null
  if (Array.isArray(parsed)) list = parsed
  else if (parsed !== null && typeof parsed === 'object') {
    for (const key of SEARCH_RESULT_KEYS) {
      if (Array.isArray(parsed[key])) {
        list = parsed[key]
        break
      }
    }
  }
  if (list === null) return []
  const results = []
  const seen = new Set()
  for (const item of list) {
    if (results.length >= 12) break
    if (item === null || typeof item !== 'object') continue
    const url = typeof item.url === 'string' ? item.url.trim() : typeof item.link === 'string' ? item.link.trim() : ''
    if (url === '' || seen.has(url)) continue
    seen.add(url)
    const title = typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim() : null
    const snippet = typeof item.snippet === 'string' && item.snippet.trim() !== ''
      ? item.snippet.trim()
      : typeof item.content === 'string' && item.content.trim() !== '' ? item.content.trim() : null
    results.push({ url, title, snippet, published_at: null })
  }
  return results
}

/** Render a tool call as plain RESPONSE text, for calls with no official fragment. */
function toolAsText(item, outcome) {
  const args = argsAsText(item.args)
  const body = String(outcome?.text ?? '').trim()
  const lines = [`[tool] ${item.name ?? 'unknown'}`]
  if (args !== '') lines.push(`args: ${clip(args, 600)}`)
  if (body !== '') lines.push(`result: ${clip(body, TOOL_TEXT_LIMIT)}`)
  else if (outcome?.isError) lines.push('result: (failed with no output)')
  return lines.join('\n')
}

/**
 * Map one tool call to the official fragment it corresponds to.
 * @returns a `TOOL_SEARCH` / `TOOL_OPEN` fragment, or null when the official
 *   format has no faithful counterpart (the caller then inlines the call as text).
 */
function toolFragment(item, outcome) {
  const args = toolArguments(item.args)
  const failed = outcome?.isError === true
  if (SEARCH_TOOLS.has(item.name)) {
    const raw = Array.isArray(args.queries) ? args.queries : [args.query]
    const queries = raw.filter((query) => typeof query === 'string' && query.trim() !== '')
    // The importer drops a FINISHED search with no query, so such a call is
    // inlined as text instead of vanishing.
    if (queries.length === 0 && !failed) return null
    return {
      type: 'TOOL_SEARCH',
      queries,
      results: searchResultsFromText(outcome?.text),
      status: failed ? 'FAILED' : 'FINISHED',
    }
  }
  if (OPEN_TOOLS.has(item.name)) {
    const url = typeof args.url === 'string' && args.url.trim() !== '' ? args.url.trim() : null
    // The importer drops a TOOL_OPEN without a url, so fall back to text then.
    if (url === null) return null
    return { type: 'TOOL_OPEN', status: failed ? 'FAILED' : 'FINISHED', url, title: null }
  }
  return null
}

/** A short human label for one session, from its own title event or first prompt. */
export function titleFromEvents(events) {
  let title
  let firstUserText
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    if (firstUserText === undefined && event?.type === 'user/message') {
      const parts = Array.isArray(event.data?.content) ? event.data.content : []
      const text = parts
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (text !== '') firstUserText = text
    }
  }
  if (typeof title === 'string' && title.trim() !== '') return title.trim()
  if (typeof firstUserText === 'string') return firstUserText.length > 48 ? `${firstUserText.slice(0, 48)}…` : firstUserText
  return null
}

/**
 * Split a session log into the USER/ASSISTANT skeleton the exporter writes.
 *
 * Pure — no I/O, no clock — so the panel can count messages with exactly the
 * rule the export uses instead of a second one that drifts.
 *
 * Rules, each of them forced by what the official importer accepts:
 *   - one USER per human turn; consecutive human turns are merged into one
 *     message (the importer reports `DEEPSEEK_EXPORT_NO_REPLY` for a USER that
 *     is not immediately followed by an ASSISTANT);
 *   - one ASSISTANT per turn, however many tool steps DSH stamped on it;
 *   - a turn nobody answered keeps a `reply: null` slot, which the writer turns
 *     into a placeholder so the turn does not import as an error;
 *   - an assistant message whose `source.kind` is not the model's own voice
 *     (a delegated agent's output) is left out, so its sentences cannot end up
 *     in the main reply;
 *   - a reply with no user turn in front of it is counted in `droppedReplies`
 *     instead of being written as an orphan the importer would drop silently.
 *
 * @param events - the session log.
 * @param options.userSourceKinds - `source.kind` values that count as a human turn.
 * @returns `{ turns, toolOutcomes, firstUserText, droppedReplies }`.
 */
export function planConversation(events, options = {}) {
  const userKinds = new Set(options.userSourceKinds ?? DEFAULT_USER_SOURCE_KINDS)
  const turns = []
  const toolOutcomes = new Map()
  let firstUserText
  let droppedReplies = 0

  // Pass 1: every tool result, wherever it sits in the log. A result that
  // arrives after the next user message still belongs to the call it answers,
  // so outcomes are collected before any turn is closed.
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.toolCallId ?? event.data?.message?.toolCallId ?? event.data?.callId
    if (typeof callId !== 'string' || callId === '') continue
    const parts = Array.isArray(event.data?.message?.content)
      ? event.data.message.content
      : Array.isArray(event.data?.content) ? event.data.content : []
    const text = parts
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    toolOutcomes.set(callId, {
      text: text !== '' ? text : typeof event.data?.result === 'string' ? event.data.result : '',
      isError: (event.data?.message?.isError ?? event.data?.isError) === true,
    })
  }

  // Pass 2: the turn skeleton.
  let userBuf = null
  let replyBuf = null
  const closeTurn = () => {
    if (userBuf !== null) turns.push({ user: userBuf, reply: replyBuf })
    else if (replyBuf !== null) droppedReplies += 1
    userBuf = null
    replyBuf = null
  }

  for (const event of Array.isArray(events) ? events : []) {
    if (event?.surfaceOp !== 'append') continue
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind ?? 'user'
      if (!userKinds.has(kind)) {
        // Not this conversation's speaker. The turn stays open: the main agent
        // keeps answering after a delegated agent reports back, and closing
        // here would turn its next sentence into an orphan reply.
        continue
      }
      const items = describeBlocks(event.data?.content)
      const text = items.filter((item) => item.kind === 'text').map((item) => item.text).join('\n')
      if (firstUserText === undefined && text.trim() !== '') firstUserText = text.trim()
      if (userBuf !== null && replyBuf === null) {
        // Two human turns back to back: the importer wants one USER here.
        userBuf.items.push(...items)
        userBuf.time = event.time
        continue
      }
      if (userBuf !== null || replyBuf !== null) closeTurn()
      userBuf = { items, time: event.time }
    } else if (event.type === 'assistant/message') {
      const kind = event.data?.message?.source?.kind ?? event.data?.source?.kind
      if (!isMainAgentSource(kind)) continue
      // DSH stamps every tool step with its own `turn`, so splitting on it
      // produced up to 8 assistant messages for a single answer. The user
      // message is the only real boundary in a chat transcript.
      if (replyBuf === null) replyBuf = { items: [], time: event.time }
      replyBuf.items.push(...describeBlocks(event.data?.message?.content))
      replyBuf.time = event.time
    }
  }
  closeTurn()

  return { turns, toolOutcomes, firstUserText, droppedReplies }
}

/**
 * How many messages {@link convertSession} will write for one session log.
 * The panel shows this number, so it has to come from the same plan.
 */
export function countExportMessages(events, options = {}) {
  // Every turn writes a USER and an ASSISTANT; a turn with no reply still gets
  // the placeholder that keeps it from importing as an error.
  return planConversation(events, options).turns.length * 2
}

/**
 * Convert one DSH session's events into a DeepSeek export conversation file.
 * @returns `{ file, entries, images, imagesMissing, droppedReplies }`.
 */
async function convertSession(sessionId, events, options) {
  const plan = planConversation(events, options)
  const { toolOutcomes } = plan
  const dropTool = options.filters?.tool === true
  const filesDir = `chat_sessions/${sessionId}_files`
  const entries = []
  const messages = []
  let imagesMissing = 0
  let imageSeq = 0
  let lastTime = 0

  const imagesByDigest = new Map()
  /**
   * Archive names already staged. One attachment can appear in several turns
   * (the same screenshot sent twice, a retried turn): the name is derived from
   * the digest, so a second reference would add a second entry under the same
   * name — and the official importer refuses a whole archive that repeats a
   * name. Staging once keeps one entry, which both FILE fragments may point at.
   */
  const stagedNames = new Set()

  /** Emit a FILE fragment for an image/file attachment, staging bytes when possible. */
  const fileFragment = async (attachment, isImage) => {
    if (isImage) {
      const digest = digestOf(attachment?.attachmentId)
      const mediaType = attachment?.mediaType
      const extension = IMAGE_EXT.get(mediaType)
      const index = ++imageSeq
      const name = leafName(attachment?.name, `image_${index}${extension ?? ''}`)
      const fileId = digest ? fileIdFromDigest(digest) : fileIdFromDigest(createHash('sha256').update(`${sessionId}:${index}`).digest('hex'))
      let bytes
      let exportPath = null
      if (extension && digest) {
        if (!imagesByDigest.has(digest)) imagesByDigest.set(digest, await readImageBytes(attachment.attachmentId))
        bytes = imagesByDigest.get(digest)
        if (bytes) {
          exportPath = `${filesDir}/${fileId}_${name}`
          if (!stagedNames.has(exportPath)) {
            stagedNames.add(exportPath)
            entries.push({ name: exportPath, data: bytes })
          }
        }
      }
      if (exportPath === null) imagesMissing++
      return {
        type: 'FILE',
        files: [{ id: fileId, file_name: name, file_size: bytes?.length ?? attachment?.bytes ?? 0, is_image: true, export_path: exportPath }],
      }
    }
    const digest = digestOf(attachment?.attachmentId)
    const name = leafName(attachment?.name, 'file')
    const fileId = digest ? fileIdFromDigest(digest) : fileIdFromDigest(createHash('sha256').update(`${sessionId}:f:${name}`).digest('hex'))
    // Non-image files are described, never embedded: the official importer only
    // restores `_files/` entries it recognises as images.
    return {
      type: 'FILE',
      files: [{ id: fileId, file_name: name, file_size: attachment?.bytes ?? 0, is_image: false, export_path: null }],
    }
  }

  /** Turn block descriptors into DeepSeek fragments for one role. */
  const fragmentsFor = async (items, role) => {
    const fragments = []
    const files = []
    for (const item of items) {
      if (item.kind === 'think') {
        const content = item.text.trim()
        if (content !== '') fragments.push({ type: 'THINK', content: item.text, elapsed_secs: null })
      } else if (item.kind === 'text') {
        fragments.push({ type: role === 'USER' ? 'REQUEST' : 'RESPONSE', content: item.text })
      } else if (item.kind === 'image') {
        files.push(await fileFragment(item.attachment, true))
      } else if (item.kind === 'file') {
        files.push(await fileFragment(item.attachment, false))
      } else if (item.kind === 'tool') {
        // Both shapes of a tool call are dropped together: the official
        // TOOL_SEARCH / TOOL_OPEN fragment and the `[tool] …` text it degrades
        // to. Filtering only the mapped one would leave the fallback behind.
        if (dropTool) continue
        const outcome = toolOutcomes.get(item.callId)
        // A web call maps onto the official fragment; anything else is inlined as
        // text, because a silently dropped tool call loses the whole exchange.
        const mapped = toolFragment(item, outcome)
        if (mapped !== null) fragments.push(mapped)
        else fragments.push({ type: role === 'USER' ? 'REQUEST' : 'RESPONSE', content: toolAsText(item, outcome) })
      }
    }
    const usable = fragments.filter((fragment) => {
      if (fragment.type === 'THINK') return true
      if (fragment.type === 'TOOL_SEARCH' || fragment.type === 'TOOL_OPEN') return true
      return String(fragment.content ?? '').trim() !== ''
    })
    const fileFragments = files.filter((fragment) => fragment.files.length > 0)
    return [...fileFragments, ...usable]
  }

  const pushMessage = (role, fragments, time) => {
    const id = messages.length + 1
    lastTime = Math.max(lastTime, Number.isFinite(time) ? time : lastTime)
    messages.push({
      id,
      parent_id: id === 1 ? null : id - 1,
      role,
      status: 'FINISHED',
      inserted_at: isoTime(lastTime, 0),
      fragments,
    })
  }

  for (const turn of plan.turns) {
    // A USER with nothing renderable in it is still written, with an empty
    // fragment list: the importer keeps such a message (one empty text block),
    // while dropping it would orphan the reply below and lose that reply
    // silently, or leave the whole conversation without a user message and
    // get it rejected.
    pushMessage('USER', await fragmentsFor(turn.user.items, 'USER'), turn.user.time)
    const replyFragments = turn.reply === null ? [] : await fragmentsFor(turn.reply.items, 'ASSISTANT')
    if (replyFragments.length > 0) {
      pushMessage('ASSISTANT', replyFragments, turn.reply.time)
      continue
    }
    // The importer pairs each USER with the message after it and reports
    // DEEPSEEK_EXPORT_NO_REPLY when there is none, so an unanswered or
    // unrenderable turn still gets a reply — one that says why it is empty.
    // This has to stay a RESPONSE fragment: a TIP fragment is dropped and the
    // turn turns into a DEEPSEEK_EXPORT_EMPTY_REPLY error instead.
    pushMessage('ASSISTANT', [{
      type: 'RESPONSE',
      content: turn.reply === null
        ? '（这一轮没有回复）'
        : dropTool
          ? '（这一轮的内容被过滤掉了）'
          : '（这一轮没有文字回复）',
    }], turn.reply?.time ?? turn.user.time)
  }

  const title = pickTitle(events, plan.firstUserText)
  const first = messages[0]
  const file = {
    id: sessionId,
    title,
    current_message_id: messages.length > 0 ? messages[messages.length - 1].id : null,
    inserted_at: first ? first.inserted_at : isoTime(events[0]?.time, 0),
    messages,
  }
  return { file, entries, images: stagedNames.size, imagesMissing, droppedReplies: plan.droppedReplies }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Coerce a caller's `filters` value into the shape the exporters read.
 * Anything that is not a plain object, and any field that is not a literal
 * `true`, means "do not filter" — a malformed request exports everything
 * rather than silently dropping content.
 * @returns `{ tool: boolean }`.
 */
export function normalizeFilters(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { tool: false }
  return { tool: raw.tool === true }
}

/**
 * Export DSH sessions as one DeepSeek official-format v3 ZIP.
 * @param options.outFile - absolute path of the ZIP to write; required unless `buffer` is set.
 * @param options.sessionIds - session ids to export; omitted exports the newest `maxSessions`.
 * @param options.maxSessions - cap when `sessionIds` is omitted (default 2 for safe testing).
 * @param options.userSourceKinds - DSH `source.kind` values treated as human turns.
 * @param options.filters - content to leave out: `{ tool?: boolean }`.
 *   Defaults to false, so omitting the option exports everything.
 * @param options.service - an already-loaded `sessionPersistence` service (the plugin passes one).
 * @param options.buffer - when true, write nothing and return the archive bytes in `archive`.
 * @returns `{ sessions, messages, images, imagesMissing, bytes, outFile, ids, missingSessions,
 *   emptySessions, unimportableSessions, failedSessions, droppedReplies }`,
 *   plus `archive` (a Buffer) in buffer mode and `outFile: null`.
 */
export async function exportSessions({
  outFile,
  sessionIds,
  maxSessions = 2,
  userSourceKinds = DEFAULT_USER_SOURCE_KINDS,
  filters = {},
  service,
  buffer = false,
  sink = null,
} = {}) {
  // Three ways to hand the archive over: into memory (`buffer`), into a file
  // (`outFile`), or into a caller-supplied sink as it is produced. The sink is
  // what keeps a phone-sized export from holding the whole archive at once.
  if (sink === null && !buffer && (typeof outFile !== 'string' || outFile === '')) throw new Error('outFile is required')
  const persistence = await openPersistence(service)
  const available = (await listSessions(persistence)).map((row) => row.id)
  const known = new Set(available)
  let ids
  let missingSessions = []
  if (Array.isArray(sessionIds) && sessionIds.length > 0) {
    missingSessions = sessionIds.filter((id) => !known.has(id))
    // One id listed twice would otherwise stage `chat_sessions/{id}.json` twice.
    ids = [...new Set(sessionIds.filter((id) => known.has(id)))]
  } else {
    ids = available.slice(0, Math.max(1, maxSessions))
  }
  if (ids.length === 0) throw new Error(`no DSH session to export (missing: ${missingSessions.join(', ') || 'none'})`)

  const stamp = new Date()
  const index = []
  const writer = sink === null ? null : createZipWriter(sink, { mtime: stamp })
  const conversationEntries = []
  // A duplicate entry name makes the official importer reject the whole
  // archive, so it is dropped at the door — in both modes.
  const seenNames = new Set()
  let stagedCount = 0
  /**
   * Take one entry. In sink mode it is written out at once, which is the whole
   * point; otherwise it waits in `conversationEntries` for `buildZip`.
   */
  const stage = async (entry) => {
    if (seenNames.has(entry.name)) return
    seenNames.add(entry.name)
    stagedCount += 1
    if (writer !== null) await writer.add(entry.name, entry.data)
    else conversationEntries.push(entry)
  }
  const activeFilters = normalizeFilters(filters)
  let messages = 0
  let images = 0
  let imagesMissing = 0
  let droppedReplies = 0
  const emptySessions = []
  const unimportableSessions = []
  const failedSessions = []

  for (const sessionId of ids) {
    let conversion
    try {
      const events = await readSessionEvents(persistence, sessionId)
      conversion = await convertSession(sessionId, events, { userSourceKinds, filters: activeFilters })
    } catch (error) {
      // One unreadable log (an event type this engine does not know, a
      // truncated file, a handle that will not open) used to abort the whole
      // run and lose every healthy session with it. Report it and carry on.
      failedSessions.push({ id: sessionId, reason: String(error?.code ?? error?.message ?? 'error') })
      continue
    }
    const { file } = conversion
    droppedReplies += conversion.droppedReplies
    // A conversation with no messages is not importable: an importer either
    // rejects the archive or creates a blank chat. Leave it out and report it.
    if (file.messages.length === 0) {
      emptySessions.push(sessionId)
      continue
    }
    // The importer rejects a conversation that has no user message at all, so
    // a log made only of delegated-agent traffic is reported rather than
    // shipped to fail on the other side.
    if (!file.messages.some((message) => message.role === 'USER')) {
      unimportableSessions.push(sessionId)
      continue
    }
    messages += file.messages.length
    images += conversion.images
    imagesMissing += conversion.imagesMissing
    await stage({
      name: `chat_sessions/${sessionId}.json`,
      data: JSON.stringify(file),
    })
    for (const entry of conversion.entries) await stage(entry)
    const updated = file.messages[file.messages.length - 1].inserted_at
    index.push({ id: sessionId, inserted_at: file.inserted_at, updated_at: updated })
  }

  if (stagedCount === 0) {
    const why = [
      emptySessions.length > 0 ? `${emptySessions.length} empty` : null,
      unimportableSessions.length > 0 ? `${unimportableSessions.length} without a user message` : null,
      failedSessions.length > 0 ? `${failedSessions.length} unreadable` : null,
    ].filter(Boolean).join(', ')
    throw new Error(`no DSH session to export (${ids.length} selected, none usable: ${why})`)
  }

  if (writer !== null) {
    // The two bookkeeping entries come last in sink mode: the index can only be
    // built once every session has been converted, and a ZIP reader looks
    // entries up by name, not by position.
    await stage({ name: 'manifest.json', data: JSON.stringify({ export_format_version: 3 }) })
    await stage({ name: 'chat_session_index.json', data: JSON.stringify(index) })
    const written = await writer.finish()
    return {
      sessions: index.length,
      messages,
      images,
      imagesMissing,
      droppedReplies,
      bytes: written.bytes,
      outFile: null,
      ids,
      missingSessions,
      emptySessions,
      unimportableSessions,
      failedSessions,
    }
  }

  const archive = buildZip(
    [
      { name: 'manifest.json', data: JSON.stringify({ export_format_version: 3 }) },
      { name: 'chat_session_index.json', data: JSON.stringify(index) },
      ...conversationEntries,
    ],
    { mtime: stamp },
  )
  if (!buffer) await writeFile(outFile, archive)
  return {
    sessions: index.length,
    messages,
    images,
    imagesMissing,
    droppedReplies,
    bytes: archive.length,
    outFile: buffer ? null : outFile,
    ids,
    missingSessions,
    emptySessions,
    unimportableSessions,
    failedSessions,
    ...buffer ? { archive } : {},
  }
}

export default exportSessions
