/**
 * dsh-deepseek-exporter — web client half.
 *
 * One panel ("会话导出") in the Settings dialog that lists stored sessions,
 * takes a multi-selection across pages, and exports the picked ones as one
 * DeepSeek official-format v3 ZIP.
 *
 * Delivery, two answers from the same Host route:
 *   - browser download: POST /deepseek-export/api/export?download=1 → application/zip
 *   - phone storage:    POST /deepseek-export/api/export            → JSON with the
 *     written path (Download/DSH-Go), which the native panel also uses.
 *
 * Every element is plain DOM with the shell's own theme variables, so the panel
 * follows the light/dark theme without importing any UI primitive.
 */

window.__ModuleLoader__.load({
  id: 'dsh-deepseek-exporter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/deepseek-export/api'
    const PANEL_ID = 'deepseek-export'
    const MENU_LABEL = '会话导出'
    const PAGE_SIZE = 8
    const MAX_SELECTED = 64
    /** How many logs「只选真实对话」may ask the Host to read in one go. */
    const READ_LIMIT = 96

    // ---------------------------------------------------------------- helpers

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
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
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function archiveName() {
      const now = new Date()
      const pad = (value) => String(value).padStart(2, '0')
      return `deepseek-export-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.zip`
    }

    function rowTitle(row) {
      return row.title ? row.title : `未命名 ${String(row.id).slice(-8)}`
    }

    /**
     * A session the exporter would drop: `planConversation` found no turn in it,
     * so the archive would carry no message for it. `messages === null` means
     * "not read yet", which is not the same thing and must stay selectable.
     */
    function isEmptyRow(row) {
      return row.messages === 0
    }

    function rowMeta(row) {
      const parts = []
      // Subagent sessions are noise for a DeepSeek export; say so on the row.
      if (row.origin === 'subagent') parts.push('子代理')
      parts.push(row.messages === null || row.messages === undefined ? '消息数 —' : `${row.messages} 条消息`)
      parts.push(formatDate(row.updatedAt))
      if (row.projectDir) parts.push(row.projectDir)
      return parts.join(' · ')
    }

    /** Hand a ZIP blob to the browser download manager, then release the URL. */
    function saveBlob(blob, filename) {
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.rel = 'noopener'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 30_000)
    }
    // ----------------------------------------------------------------- styles

    const CSS = `
/* The panel is a column that never grows past the dialog: min-height:0 on
   every band is what keeps the bottom bar on screen when a settings card opens
   or a long warning list appears. Without it the flex items refuse to shrink,
   the column overflows, and the export buttons end up outside the visible box. */
.dse{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;overflow:hidden}
.dse *{box-sizing:border-box}
.dse-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.dse-title{font-weight:600;font-size:14px;white-space:nowrap;flex:none}
.dse-count{color:var(--dsw-alias-label-tertiary);font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dse-sp{flex:1}
/* Only the session list scrolls. Everything above it (notices, search) and
   everything below it (selection bar, settings) stays put. Both bands may
   shrink and cap their own height, so they scroll internally instead of
   pushing the list — or the action bar — out of the dialog. */
.dse-top{flex:0 1 auto;min-height:0;max-height:38%;overflow:auto;padding:10px 14px 0}
.dse-listwrap{flex:1 1 0;min-height:72px;overflow:auto;padding:6px 14px}
.dse-bottom{flex:0 1 auto;min-height:0;max-height:56%;overflow:auto;padding:8px 14px 10px;border-top:1px solid var(--dsw-alias-border-l1)}
.dse-foot{flex:none;display:flex;align-items:center;gap:8px;padding:8px 14px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.dse-foot .dse-count{white-space:nowrap}
.dse-btn{height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:6px}
.dse-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dse-btn:disabled{opacity:.45;cursor:default}
.dse-btn.primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.dse-btn.primary:hover:not(:disabled){filter:brightness(1.08)}
.dse-btn.ghost{border-color:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary))}
.dse-btn.icon{width:30px;padding:0;justify-content:center}
.dse-search{width:100%;height:30px;padding:0 10px;margin:0 0 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.dse-search:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.dse-list{display:flex;flex-direction:column;gap:2px}
.dse-row{display:flex;align-items:flex-start;gap:9px;padding:8px 9px;border-radius:9px;border:1px solid transparent;cursor:pointer}
.dse-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dse-row.on{background:var(--dsw-alias-interactive-bg-active);border-color:var(--dsw-alias-border-l2)}
.dse-row input{margin:3px 0 0;flex:none;accent-color:var(--dsw-alias-brand-primary)}
.dse-row-main{min-width:0;flex:1}
.dse-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dse-row-meta{color:var(--dsw-alias-label-tertiary);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dse-tag{display:inline-block;margin-right:6px;padding:0 6px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2);font-size:10.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);vertical-align:1px}
.dse-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:8px 0 0}
/* The selection tools sit in the fixed bottom band, so they are drawn a size
   smaller than the export buttons: three of them plus paging have to fit one
   line on a phone. */
.dse-bar .dse-btn{height:26px;padding:0 8px;font-size:12px;border-radius:7px}
.dse-bar .dse-btn.icon{width:26px;padding:0}
.dse-empty{color:var(--dsw-alias-label-tertiary);padding:16px 2px;text-align:center;font-size:12.5px}
.dse-note{padding:8px 10px;border-radius:8px;font-size:12.5px;line-height:1.45;margin:0 0 8px;border:1px solid var(--dsw-alias-border-l2)}
.dse-note.bad{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.dse-note.good{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.dse-note.warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary))}
.dse-note ul{margin:6px 0 0;padding-left:18px}
.dse-path{font-family:var(--dsw-font-mono,monospace);font-size:11.5px;word-break:break-all;opacity:.85}
.dse-fold{margin:8px 0 0;border-radius:9px;border:1px solid var(--dsw-alias-border-l2);overflow:hidden}
.dse-fold-h{display:flex;align-items:center;gap:8px;width:100%;padding:8px 10px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left}
.dse-fold-h:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dse-fold-t{font-weight:600}
.dse-fold-v{color:var(--dsw-alias-label-tertiary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dse-caret{transition:transform .15s ease;color:var(--dsw-alias-label-tertiary)}
.dse-caret[data-open="1"]{transform:rotate(90deg)}
.dse-fold-b{padding:2px 10px 10px;display:flex;flex-direction:column;gap:8px}
.dse-field{display:flex;flex-direction:column;gap:6px}
.dse-label{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dse-input{width:100%;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-family:var(--dsw-font-mono,monospace);font-size:12px}
.dse-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.dse-check{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px}
.dse-check input[type=checkbox]{width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer;flex:0 0 auto}
.dse-check input[type=checkbox]:disabled{cursor:not-allowed;opacity:.55}
.dse-presets{display:flex;gap:6px;flex-wrap:wrap}
.dse-chip{height:26px;padding:0 10px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.dse-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dse-chip.on{background:var(--dsw-alias-interactive-bg-active);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.dse-chip:disabled{opacity:.45;cursor:default}
.dse-hint{color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:1.4}
.dse-oneshot{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 6px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dse-oneshot b{color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary));font-weight:600}
`

    // ------------------------------------------------------------------- icon

    function RefreshIcon() {
      return h('svg', {
        width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, [
        h('path', { key: 'a', d: 'M20 11a8 8 0 1 0-2.6 6' }),
        h('path', { key: 'b', d: 'M20 4v7h-7' }),
      ])
    }

    function Caret() {
      return h('svg', {
        className: 'dse-caret', width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, h('path', { d: 'M9 6l6 6-6 6' }))
    }

    // ------------------------------------------------------------------ panel

    function ExportPanel() {
      const [rows, setRows] = React.useState([])
      const [unread, setUnread] = React.useState(0)
      const [loaded, setLoaded] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [selected, setSelected] = React.useState([])
      const [page, setPage] = React.useState(0)
      const [query, setQuery] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [exporting, setExporting] = React.useState(null)
      const [result, setResult] = React.useState(null)
      // Where "保存到手机" writes. Read from the Host so the web panel and the
      // phone's native panel always agree on one remembered folder.
      const [outDir, setOutDir] = React.useState('')
      const [outDirDefault, setOutDirDefault] = React.useState('')
      const [presets, setPresets] = React.useState([])
      const [outDirMax, setOutDirMax] = React.useState(200)
      const [outDirNote, setOutDirNote] = React.useState(null)
      const [savingDir, setSavingDir] = React.useState(false)
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      // What to leave out. Remembered by the Host through `/api/prefs`, so a
      // reload shows the same filtering the last export used.
      const [filterTool, setFilterTool] = React.useState(false)
      const [filterSubagent, setFilterSubagent] = React.useState(false)
      // A one-line report from 「只选真实对话」 (what it skipped), cleared as
      // soon as the person does anything else.
      const [pickNote, setPickNote] = React.useState(null)

      const load = React.useCallback(async (force) => {
        setLoading(true)
        setError(null)
        setPickNote(null)
        try {
          const response = await fetch(`${API}/sessions${force ? '?refresh=1' : ''}`, {
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`列出会话失败：HTTP ${response.status}`)
          const body = await response.json()
          const list = Array.isArray(body.sessions) ? body.sessions : []
          setRows(list)
          setUnread(Number.isInteger(body.unread) ? body.unread : 0)
          setSelected((previous) => previous.filter((id) => list.some((row) => row.id === id)))
          return list
        } catch (failure) {
          setError(messageOf(failure))
          return []
        } finally {
          setLoading(false)
          setLoaded(true)
        }
      }, [])

      React.useEffect(() => {
        load(false)
      }, [load])

      /**
       * The remembered folder, its presets and the default. A Host half from
       * before `/api/prefs` existed answers 404 here; the folder box then simply
       * does not appear and the two export buttons behave as they always did.
       */
      React.useEffect(() => {
        let live = true
        ;(async () => {
          try {
            const response = await fetch(`${API}/prefs`, {
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) return
            const body = await response.json()
            if (!live) return
            if (typeof body.outDir === 'string') setOutDir(body.outDir)
            if (typeof body.defaultOutDir === 'string') setOutDirDefault(body.defaultOutDir)
            if (Array.isArray(body.presets)) setPresets(body.presets.filter((p) => p && typeof p.value === 'string'))
            if (Number.isInteger(body.maxLength)) setOutDirMax(body.maxLength)
            // The ticks are remembered by the Host, so a reload keeps them.
            if (body.filters && typeof body.filters === 'object') {
              setFilterTool(body.filters.tool === true)
              setFilterSubagent(body.filters.subagent === true)
            }
          } catch { /* an older Host half: no folder control */ }
        })()
        return () => { live = false }
      }, [])

      /**
       * Remember the two content ticks on the Host. The screen is updated first
       * and the write is fire-and-forget: a tick is a view preference, and losing
       * it to a failed request must not block the list.
       */
      function saveFilters(next) {
        setFilterTool(next.tool)
        setFilterSubagent(next.subagent)
        fetch(`${API}/prefs`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ filters: { tool: next.tool, subagent: next.subagent } }),
        }).catch(() => { /* an older Host half: the tick still applies to this visit */ })
      }

      /**
       * Remember a folder on the Host. The Host owns the rule (only /sdcard
       * below the root, no `..`), so the browser never validates on its own and
       * never invents a message: whatever it answers is what is shown.
       */
      async function saveOutDir(value) {
        setSavingDir(true)
        setOutDirNote(null)
        try {
          const response = await fetch(`${API}/prefs`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ outDir: value }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok) {
            setOutDirNote({ tone: 'bad', text: typeof body.message === 'string' ? body.message : `位置不可用（${response.status}）` })
            return false
          }
          if (typeof body.outDir === 'string') {
            setOutDir(body.outDir)
            setResult(null)
            setOutDirNote({ tone: 'good', text: `保存位置已改为 ${body.outDir}` })
          }
          return true
        } catch (failure) {
          setOutDirNote({ tone: 'bad', text: messageOf(failure) })
          return false
        } finally {
          setSavingDir(false)
        }
      }

      // 「过滤子代理」 hides those rows from the list, so a row that is no longer
      // listed must not stay selected — otherwise it would still be exported
      // while the list says it is not there.
      React.useEffect(() => {
        if (!filterSubagent) return
        const hidden = new Set(rows.filter((row) => row.origin === 'subagent').map((row) => row.id))
        if (hidden.size === 0) return
        setSelected((previous) => {
          const next = previous.filter((id) => !hidden.has(id))
          return next.length === previous.length ? previous : next
        })
      }, [filterSubagent, rows])

      // What the list shows: every row the Host reported, minus the subagent
      // ones while 「过滤子代理」 is ticked. `rows` keeps the full set, so
      // unticking brings them back without another round trip.
      const listed = filterSubagent ? rows.filter((row) => row.origin !== 'subagent') : rows

      // A search narrows the list without touching the selection, so a person
      // can pick across several searches and still export them together.
      const needle = query.trim().toLowerCase()
      const filtered = needle === ''
        ? listed
        : listed.filter((row) => rowTitle(row).toLowerCase().includes(needle) || String(row.id).toLowerCase().includes(needle))
      const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
      const current = Math.min(page, pages - 1)
      const visible = filtered.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE)
      const pageIds = visible.map((row) => row.id)
      const allOnPage = pageIds.length > 0 && pageIds.every((id) => selected.includes(id))

      const toggle = (id) => {
        setResult(null)
        setPickNote(null)
        setSelected((previous) => {
          if (previous.includes(id)) return previous.filter((value) => value !== id)
          if (previous.length >= MAX_SELECTED) return previous
          return [...previous, id]
        })
      }

      const togglePage = () => {
        setResult(null)
        setPickNote(null)
        setSelected((previous) => {
          if (allOnPage) return previous.filter((id) => !pageIds.includes(id))
          const next = [...previous]
          for (const id of pageIds) if (!next.includes(id) && next.length < MAX_SELECTED) next.push(id)
          return next
        })
      }

      /**
       * Select every real conversation and drop the subagent ones — and the
       * empty shells too, since the exporter skips a session with no turn in it
       * and would only report it afterwards.
       *
       * The Host has to say which is which. `/api/sessions` carries `origin` for
       * each row (null for a conversation a person started, 'subagent' for one a
       * delegated agent started). If the field is missing entirely — an older
       * Host half — this asks for a fresh listing once, and if it is still absent
       * it says so instead of silently selecting everything.
       */
      async function selectRealChats() {
        setResult(null)
        setPickNote(null)
        let list = rows
        if (list.length > 0 && !list.some((row) => row.origin !== undefined)) {
          // This Host half does not report `origin`; one forced listing may.
          const fresh = await load(true)
          if (fresh.length > 0) list = fresh
          if (!list.some((row) => row.origin !== undefined)) {
            setError('这个 Host 没有返回 origin，无法区分真实对话与子代理会话，已改为全选。')
          }
        }

        // An empty shell and a real conversation look the same until the log is
        // read, and the listing pass reads only what it can afford. Ask the Host
        // for just the rows this list has not read yet — never the whole store —
        // and merge the counts back in before deciding.
        const unknown = list.filter((row) => row.origin !== 'subagent' && (row.messages === null || row.messages === undefined))
        const batch = unknown.slice(0, READ_LIMIT)
        if (batch.length > 0) {
          try {
            const response = await fetch(`${API}/read`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ ids: batch.map((row) => row.id) }),
            })
            if (response.ok) {
              const body = await response.json()
              const read = Array.isArray(body.sessions) ? body.sessions : []
              const byId = new Map(read.filter((row) => row?.id).map((row) => [row.id, row]))
              if (byId.size > 0) {
                list = list.map((row) => {
                  const fresh = byId.get(row.id)
                  if (fresh === undefined || fresh.messages === null || fresh.messages === undefined) return row
                  return {
                    ...row,
                    title: fresh.title ?? row.title,
                    messages: fresh.messages,
                    events: fresh.events,
                    updatedAt: fresh.updatedAt ?? row.updatedAt,
                  }
                })
                setRows(list)
              }
            }
          } catch { /* an older Host half: fall back to what is already known */ }
        }

        // With no origin at all nothing matches 'subagent', so this is a plain
        // select-all — which is what the message above tells the person happened.
        const realList = list.filter((row) => row.origin !== 'subagent')
        const next = []
        for (const row of realList) {
          if (isEmptyRow(row)) continue
          if (next.length >= MAX_SELECTED) break
          next.push(row.id)
        }
        setSelected(next)

        const emptySkipped = realList.filter((row) => isEmptyRow(row)).length
        const stillUnknown = realList.filter((row) => row.messages === null || row.messages === undefined).length
        if (emptySkipped > 0 || stillUnknown > 0) {
          const parts = []
          if (emptySkipped > 0) parts.push(`跳过 ${emptySkipped} 个空会话`)
          if (stillUnknown > 0) parts.push(`${stillUnknown} 个没读到消息数，暂时没勾`)
          setPickNote(`${next.length === 0 ? '没有可选的' : `已选 ${next.length} 个`}：${parts.join('，')}`)
        }
      }

      const realRows = rows.filter((row) => row.origin !== 'subagent')
      const subagentCount = rows.length - realRows.length
      const emptyCount = realRows.filter((row) => isEmptyRow(row)).length
      // Rows whose log has not been read: the button cannot tell whether they
      // are empty, so it reads them first.
      const unknownRealCount = realRows.filter((row) => row.messages === null || row.messages === undefined).length
      const hasOrigin = rows.some((row) => row.origin !== undefined)

      async function exportWith({ download }) {
        if (selected.length === 0) return
        setExporting(download ? 'download' : 'disk')
        setError(null)
        setResult(null)
        try {
          // The folder rides along on the disk answer only: a browser download
          // never touches the phone's storage, so it needs no folder at all.
          // The filter rides along on both: it changes the archive's content,
          // not where it goes.
          const payload = download
            ? { sessionIds: selected, filters: { tool: filterTool } }
            : {
                sessionIds: selected,
                filters: { tool: filterTool },
                ...(outDir.trim() !== '' ? { outDir: outDir.trim() } : {}),
              }
          const response = await fetch(`${API}/export${download ? '?download=1' : ''}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: download
              ? { 'content-type': 'application/json', accept: 'application/zip' }
              : { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          if (!response.ok) {
            let detail = `HTTP ${response.status}`
            try {
              const body = await response.json()
              // The Host sends a human sentence for a refused folder; prefer it
              // to the bare code, which means nothing to the person reading it.
              if (body && typeof body.message === 'string') detail = body.message
              else if (body && typeof body.code === 'string') detail = body.code
            } catch { /* a non-JSON error body keeps the status */ }
            throw new Error(detail)
          }
          if (download) {
            const blob = await response.blob()
            const name = archiveName()
            saveBlob(blob, name)
            setResult({ kind: 'download', bytes: blob.size, name, sessions: selected.length })
          } else {
            const body = await response.json()
            setResult({
              kind: 'disk',
              bytes: body.bytes,
              path: body.path,
              sessions: body.sessions,
              messages: body.messages,
              images: body.images,
              dirWarning: typeof body.dirWarning === 'string' ? body.dirWarning : null,
              missing: Array.isArray(body.missingSessions) ? body.missingSessions.length : 0,
              empty: Array.isArray(body.emptySessions) ? body.emptySessions.length : 0,
              unimportable: Array.isArray(body.unimportableSessions) ? body.unimportableSessions.length : 0,
              failed: Array.isArray(body.failedSessions) ? body.failedSessions.length : 0,
              droppedReplies: Number.isInteger(body.droppedReplies) ? body.droppedReplies : 0,
              imagesMissing: Number.isInteger(body.imagesMissing) ? body.imagesMissing : 0,
            })
          }
        } catch (failure) {
          setError(messageOf(failure))
        } finally {
          setExporting(null)
        }
      }

      const busy = exporting !== null

      // Everything the last disk export wants to say that is not good news.
      const resultWarnings = []
      if (result && result.kind === 'disk') {
        if (result.dirWarning) resultWarnings.push('填的导出位置不能用，已回退到默认位置（Download/DSH-Go）')
        if (result.imagesMissing > 0) resultWarnings.push(`${result.imagesMissing} 张图片没有可读字节，只写了占位`)
        if (result.missing > 0) resultWarnings.push(`${result.missing} 个所选会话已不存在，已跳过`)
        if (result.empty > 0) resultWarnings.push(`${result.empty} 个所选会话没有任何消息，已跳过`)
        if (result.unimportable > 0) resultWarnings.push(`${result.unimportable} 个所选会话里没有用户发言，导入会失败，已跳过`)
        if (result.failed > 0) resultWarnings.push(`${result.failed} 个会话的日志读不出来，已跳过`)
        if (result.droppedReplies > 0) resultWarnings.push(`${result.droppedReplies} 段回复前面没有用户发言，导入时会被丢掉，已跳过`)
      }

      return h('div', { className: 'dse' }, [
        h('style', { key: 'css', dangerouslySetInnerHTML: { __html: CSS } }),

        h('div', { className: 'dse-head', key: 'head' }, [
          h('span', { className: 'dse-title', key: 'title' }, '会话导出'),
          // One line, short. The subagent tally lives in the settings card that
          // already explains the tick; repeating it here pushed the title to two
          // lines on a phone.
          h('span', { className: 'dse-count', key: 'count' },
            `${listed.length} 个会话 · 已选 ${selected.length}${unread > 0 ? ` · ${unread} 未读` : ''}`),
          h('span', { className: 'dse-sp', key: 'sp' }),
          h('button', {
            key: 'refresh', type: 'button', className: 'dse-btn icon ghost',
            disabled: loading || busy,
            title: loading ? '正在读取…' : (unread > 0 ? `重新读取列表，补齐 ${unread} 个未读会话的消息数` : '重新读取会话列表与标题'),
            'aria-label': '刷新列表',
            onClick: () => { load(true) },
          }, h(RefreshIcon)),
        ]),

        // Fixed band above the list: notices and the search box. Nothing here
        // scrolls with the rows, so a search typed at the bottom of a long list
        // does not slide away.
        h('div', { className: 'dse-top', key: 'top' }, [
          error ? h('div', { key: 'err', className: 'dse-note bad' }, error) : null,

          result && result.kind === 'download'
            ? h('div', { key: 'ok', className: 'dse-note good' },
                `已导出 ${result.sessions} 个会话（${formatBytes(result.bytes)}），浏览器正在下载 ${result.name}`)
            : null,

          result && result.kind === 'disk'
            ? h('div', { key: 'okdisk', className: 'dse-note good' }, [
                h('div', { key: 'line' },
                  `已写入本机：${result.sessions} 个会话 · ${result.messages ?? 0} 条消息 · ${formatBytes(result.bytes)}`),
                h('div', { key: 'path', className: 'dse-path' }, String(result.path ?? '')),
              ])
            : null,

          resultWarnings.length > 0
            ? h('div', { key: 'warn', className: 'dse-note warn' }, [
                h('div', { key: 'h' }, '这次导出有几点要说明：'),
                h('ul', { key: 'l' }, resultWarnings.map((text, index) => h('li', { key: index }, text))),
              ])
            : null,

          // What 「只选真实对话」 just did, on one line, above the search box.
          pickNote
            ? h('div', { key: 'picknote', className: 'dse-hint', style: { margin: '0 0 8px' } }, pickNote)
            : null,

          listed.length > 0
            ? h('input', {
                key: 'search', type: 'search', className: 'dse-search',
                value: query,
                placeholder: '搜索标题或 id',
                spellCheck: false,
                disabled: busy,
                onChange: (event) => { setQuery(event.target.value); setPage(0) },
              })
            : null,
        ]),

        // The only scrolling part: the rows themselves.
        h('div', { className: 'dse-listwrap', key: 'listwrap' }, [
          !loaded && loading
            ? h('div', { key: 'loading', className: 'dse-empty' }, '正在读取会话…')
            : null,
          loaded && rows.length === 0 && !error
            ? h('div', { key: 'none', className: 'dse-empty' }, '没有找到会话。')
            : null,
          loaded && rows.length > 0 && listed.length === 0
            ? h('div', { key: 'allhidden', className: 'dse-empty' },
                `这里只有 ${subagentCount} 个子代理会话，已被「过滤子代理」隐藏。`)
            : null,
          loaded && listed.length > 0 && filtered.length === 0
            ? h('div', { key: 'nomatch', className: 'dse-empty' }, `没有标题或 id 含「${query.trim()}」的会话。`)
            : null,

          h('div', { key: 'list', className: 'dse-list' }, visible.map((row) => h('label', {
            key: row.id,
            className: `dse-row${selected.includes(row.id) ? ' on' : ''}`,
          }, [
            h('input', {
              key: 'box', type: 'checkbox',
              checked: selected.includes(row.id),
              disabled: busy,
              onChange: () => { toggle(row.id) },
            }),
            h('span', { key: 'main', className: 'dse-row-main' }, [
              h('div', { key: 't', className: 'dse-row-title' }, [
                row.origin === 'subagent' ? h('span', { key: 'tag', className: 'dse-tag' }, '子代理') : null,
                isEmptyRow(row) ? h('span', { key: 'etag', className: 'dse-tag' }, '空会话') : null,
                rowTitle(row),
              ]),
              h('div', { key: 'm', className: 'dse-row-meta' }, rowMeta(row)),
            ]),
          ]))),
        ]),

        // Fixed band below the list: the selection tools and the settings card.
        h('div', { className: 'dse-bottom', key: 'bottom' }, [
          listed.length > 0
            ? h('div', { key: 'bar', className: 'dse-bar', style: { margin: 0 } }, [
                h('button', {
                  key: 'page', type: 'button', className: 'dse-btn ghost', disabled: busy,
                  onClick: togglePage,
                }, allOnPage ? '取消本页' : '选中本页'),
                h('button', {
                  key: 'real', type: 'button', className: 'dse-btn ghost', disabled: busy || listed.length === 0,
                  title: `只选由人发起的、有内容的对话：跳过 ${subagentCount} 个子代理会话`
                    + `${emptyCount > 0 ? `和 ${emptyCount} 个空会话` : ''}`
                    + `${unknownRealCount > 0 ? `；${unknownRealCount} 个还没读到消息数，会先读一遍再决定` : ''}`,
                  onClick: () => { selectRealChats() },
                }, hasOrigin ? '只选真实对话' : '只选真实对话'),
                h('button', {
                  key: 'clear', type: 'button', className: 'dse-btn ghost', disabled: busy || selected.length === 0,
                  onClick: () => { setSelected([]); setResult(null); setPickNote(null) },
                }, '清空'),
                h('span', { key: 'sp', className: 'dse-sp' }),
                pages > 1 ? h('button', {
                  key: 'prev', type: 'button', className: 'dse-btn icon ghost', disabled: busy || current === 0,
                  'aria-label': '上一页',
                  onClick: () => { setPage(Math.max(0, current - 1)) },
                }, '‹') : null,
                pages > 1 ? h('span', { key: 'pageno', className: 'dse-count' }, `${current + 1} / ${pages}`) : null,
                pages > 1 ? h('button', {
                  key: 'next', type: 'button', className: 'dse-btn icon ghost', disabled: busy || current >= pages - 1,
                  'aria-label': '下一页',
                  onClick: () => { setPage(Math.min(pages - 1, current + 1)) },
                }, '›') : null,
              ])
            : null,

          // The unread tally is in the header already; a second sentence here
          // cost a whole line of the fixed band.

          // Settings live in one folded card: they are set once and forgotten,
          // and leaving them open pushed the session list off the screen.
          h('div', { key: 'fold', className: 'dse-fold' }, [
            h('button', {
              key: 'h', type: 'button', className: 'dse-fold-h',
              'aria-expanded': settingsOpen ? 'true' : 'false',
              onClick: () => { setSettingsOpen((open) => !open) },
            }, [
              h('span', { key: 'c', 'data-open': settingsOpen ? '1' : '0' }, h(Caret)),
              h('span', { key: 't', className: 'dse-fold-t' }, '导出设置'),
              h('span', { key: 'v', className: 'dse-fold-v' },
                `${outDir || outDirDefault || 'Download/DSH-Go'}${filterTool ? ' · 过滤调用工具' : ''}${filterSubagent ? ' · 过滤子代理' : ''}`),
            ]),
            settingsOpen
              ? h('div', { key: 'b', className: 'dse-fold-b' }, [
                  presets.length > 0 || outDir !== ''
                    ? h('div', { key: 'dest', className: 'dse-field' }, [
                        h('div', { key: 'l', className: 'dse-label' },
                          `保存到手机时写到哪里（只能 /sdcard 下面）${outDirDefault ? ` · 默认 ${outDirDefault}` : ''}`),
                        h('input', {
                          key: 'in', type: 'text', className: 'dse-input',
                          value: outDir,
                          maxLength: outDirMax,
                          spellCheck: false,
                          placeholder: outDirDefault,
                          disabled: busy || savingDir,
                          onChange: (event) => { setOutDir(event.target.value); setOutDirNote(null) },
                          onKeyDown: (event) => {
                            if (event.key === 'Enter' && !busy && !savingDir) saveOutDir(outDir)
                          },
                        }),
                        presets.length > 0
                          ? h('div', { key: 'presets', className: 'dse-presets' },
                              presets.map((preset) => h('button', {
                                key: preset.value,
                                type: 'button',
                                className: `dse-chip${outDir === preset.value ? ' on' : ''}`,
                                disabled: busy || savingDir,
                                title: preset.value,
                                onClick: () => { saveOutDir(preset.value) },
                              }, preset.label)))
                          : null,
                        h('div', { key: 'row', className: 'dse-bar', style: { margin: 0 } }, [
                          h('button', {
                            key: 'save', type: 'button', className: 'dse-btn',
                            disabled: busy || savingDir || outDir.trim() === '',
                            onClick: () => { saveOutDir(outDir) },
                          }, savingDir ? '正在保存…' : '使用这个位置'),
                        ]),
                        outDirNote
                          ? h('div', {
                              key: 'note',
                              className: `dse-note ${outDirNote.tone === 'bad' ? 'bad' : 'good'}`,
                              style: { margin: 0 },
                            }, outDirNote.text)
                          : null,
                      ])
                    : null,
                  h('div', { key: 'content', className: 'dse-field' }, [
                    h('div', { key: 'l', className: 'dse-label' }, '导出内容'),
                    h('label', { key: 'tool', className: 'dse-check' }, [
                      h('input', {
                        key: 'box', type: 'checkbox',
                        checked: filterTool,
                        disabled: busy,
                        onChange: () => { saveFilters({ tool: !filterTool, subagent: filterSubagent }) },
                      }),
                      h('span', { key: 'txt' }, '过滤调用工具'),
                    ]),
                    h('div', { key: 'hint', className: 'dse-hint' },
                      filterTool
                        ? '已勾选：导出的对话里不会有 TOOL_SEARCH / TOOL_OPEN 以及 [tool] 文本。'
                        : '没勾：工具调用会一起导出。'),
                    h('label', { key: 'sub', className: 'dse-check', style: { marginTop: '8px' } }, [
                      h('input', {
                        key: 'box', type: 'checkbox',
                        checked: filterSubagent,
                        disabled: busy,
                        onChange: () => { saveFilters({ tool: filterTool, subagent: !filterSubagent }); setPickNote(null) },
                      }),
                      h('span', { key: 'txt' }, '过滤子代理'),
                    ]),
                    h('div', { key: 'hint2', className: 'dse-hint' },
                      filterSubagent
                        ? `已勾选：列表里不再出现子代理会话（当前隐藏 ${subagentCount} 个）。`
                        : '没勾：子代理会话也列出来。'),
                  ]),
                ])
              : null,
          ]),
        ]),

        h('div', { className: 'dse-foot', key: 'foot' }, [
          h('span', { key: 'count', className: 'dse-count' },
            selected.length === 0 ? '先勾选要导出的会话' : `已选 ${selected.length} 个会话`),
          h('span', { key: 'sp', className: 'dse-sp' }),
          h('button', {
            key: 'dl', type: 'button', className: 'dse-btn',
            disabled: busy || selected.length === 0,
            title: '通过浏览器下载。大会话包会让手机同时握住整个文件，容易在导出后闪退',
            onClick: () => { exportWith({ download: true }) },
          }, exporting === 'download' ? '正在打包…' : '下载到浏览器'),
          h('button', {
            key: 'disk', type: 'button', className: 'dse-btn primary',
            disabled: busy || selected.length === 0,
            title: `直接写到手机 ${outDir || outDirDefault || 'Download/DSH-Go'}，不经过浏览器，大会话包更稳`,
            onClick: () => { exportWith({ download: false }) },
          }, exporting === 'disk' ? '正在写入…' : '保存到手机'),
        ]),
      ])
    }

    // --------------------------------------------------------------- register

    return {
      inject: ['slots'],
      apply(ctx) {
        // The panel lives in the Settings dialog as its own section, next to the
        // shell's own settings — it is a place to go once and leave, not
        // something that belongs on the session rail or in its 「更多」 menu.
        const options = {
          name: 'settings.section',
          id: PANEL_ID,
          order: 60,
          label: MENU_LABEL,
        }
        const register = () => ctx.slots.register(options, ExportPanel)
        try {
          // Direct first: the settings shell is normally already declared, and
          // this fails loudly if it is not.
          register()
        } catch {
          // Declared later (or not at all): wait for the declaration instead of
          // dropping the panel on the floor.
          ctx.slots.inject('settings.section', register)
        }
      },
    }
  },
})
