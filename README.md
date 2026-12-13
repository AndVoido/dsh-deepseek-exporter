# 会话导出（dsh-deepseek-exporter）
Export DSH sessions to DeepSeek's official v3 ZIP format.

## Why

DSH stores its conversations in its own event log format. DeepSeek's web and
mobile apps import a completely different archive layout (`manifest.json`,
`chat_session_index.json`, one JSON file per conversation). There is no
converter in between, so a DSH session cannot be carried anywhere else.

This plugin bridges the two. Pick the sessions you want, get a ZIP whose layout
matches what DeepSeek's importer expects.

## Features

- **Native panel in the dsh-go phone app** — two tabs: pick sessions, then
  export. The ZIP lands on shared storage.
- **Web UI in the DSH web client** — its own section in the **Settings**
  dialog; search the list, download the ZIP in the browser or save it to the
  phone.
- **"Real chats only"** — one tap to select only sessions a human started that
  actually have something in them: subagent sessions and empty shells are both
  left out. A row with no message count yet is read on the spot before it is
  judged, so the tap does not need a second try.
- **Configurable export folder** — one preset button (Download/DSH-Go)
  plus free-text entry; the folder is created with `mkdir -p` if missing.
- **Two content ticks** — **过滤调用工具** leaves tool calls out of the archive
  (the official `TOOL_SEARCH` / `TOOL_OPEN` fragments plus the `[tool] …` text
  they degrade to), and **过滤子代理** keeps subagent sessions out of the list.
  Both are remembered (they live in `deepseek-exporter-prefs.json` next to the
  folder), so a reload or a restart shows the same filtering.
- **No whole archive in memory** — the ZIP is streamed entry by entry to the
  file, so a big export no longer holds every conversation and image at once.
  On an 81 MB archive this cut the peak by about 60% (324 MB → 128 MB); a
  browser download is written to a temporary file first and then streamed.
- **A refresh that answers at once** — the panel never waits for the session
  store inside a button press; the list fills in while it reads, and only logs
  that actually changed are opened again.
- **Path validation** — only `/sdcard/` is writable, `..` is refused, symlink
  escapes are refused.
- **Official DeepSeek v3 layout**, verified against a real DeepSeek export.
- **One bad session never costs the whole export** — a log that cannot be read
  is reported and skipped, and so is one the importer would reject.

## Install

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-deepseek-exporter
```

This installs a link to the source directory, so **the directory must not be
deleted**. After changing files under `lib/`, restart the engine from the app's
"Engine" page; editing only `package.json` (the manifest) is picked up
automatically.

Changes under `client.js` (the web UI) also need a restart to take effect.

### Installing without reaching GitHub

If the plugin manager reports **"连接 GitHub 超时"** / "connection timed out",
`github.com` is unreachable from your network. The plugin manager checks
connectivity with `git ls-remote` before it installs anything, so it fails
before any code is fetched. Use one of these instead — none of them touch
`github.com` directly:

1. **Prebuilt tarball, through a mirror.** In the app's *添加插件* dialog pick
   *其他方式* and paste a mirror URL of the release asset:
   - `https://gh-proxy.com/https://github.com/AndVoido/dsh-deepseek-exporter/releases/download/v0.4.0/dsh-deepseek-exporter-0.4.0.tgz`
   - `https://ghfast.top/https://github.com/AndVoido/dsh-deepseek-exporter/releases/download/v0.4.0/dsh-deepseek-exporter-0.4.0.tgz`

   Download the file first and install it from local storage if the dialog only
   accepts a path.
2. **npm package name.** Once the package is published, paste
   `dsh-deepseek-exporter` — DSH falls back to the `registry.npmmirror.com`
   mirror automatically when the official registry is unreachable.
3. **Local directory.** Copy the repository onto the host and install it by
   path: `dsh plugin --profile web add /path/to/dsh-deepseek-exporter`.

Note that a tarball install pins the version: to move to a newer release,
install the new tarball rather than tapping *更新*. A package-name install can
be updated in place.

## Usage

### Phone (dsh-go native panel)

1. Open the **Features** page and pick **Session Export** (会话导出).
2. The **Sessions** tab lists sessions with message counts. Use **Select page**,
   **Real chats only**, **Clear**, or check rows individually. Paging controls
   appear when there is more than one page. An empty session (no turn in the
   log) is labelled **空会话** and is skipped by the export, so **Real chats
   only** does not tick it either.
3. The **Settings** tab holds the output folder — preset button or a path under
   `/sdcard` — and the two content ticks (**过滤调用工具**, **过滤子代理**).
   Ticking **过滤子代理** takes those sessions out of the list; a hidden row is
   also dropped from the selection, and unticking brings them back without
   another read.
4. Tap **Export selected**. The result card shows session/message counts, the
   absolute path of the written ZIP, and anything that was skipped and why.

The default folder is `/sdcard/Download/DSH-Go`, which is where the app keeps
its other exported artifacts.

### Web (DSH web client)

1. Open the DSH web client, then **Settings** (设置) → **会话导出**.
2. Check the sessions you want. The search box narrows the list without
   touching the selection, so you can pick across several searches.
3. Choose a delivery mode:
   - **Export and download** — the browser receives the ZIP directly; nothing
     is written to disk.
   - **Save to phone** — the ZIP is written to the configured folder on the
     host and the resulting path is shown.

Only the session list scrolls. The title bar, the notices and the search box
stay above it, the selection tools and the folded **导出设置** card stay below
it, and the export buttons stay pinned to the bottom — so nothing but the rows
ever moves.

`"Real chats only"` filters on `header.origin !== 'subagent'` and on
`messages !== 0`. A row whose log has not been read yet (`messages === null`)
is read before the decision: the panel asks the Host for just those ids
(`POST /api/read`) and ticks what turns out to have content. A row the Host
still cannot read stays unticked — it is not known to be empty, but it is not
known to be exportable either, and the panel says how many it left out.

The button carries no count on purpose: before the read, that number is not
known, and a number that changes after the tap reads as a broken button.

### HTTP routes

Both routes are registered with `auth: 'required'`; when the `connection`
service is unavailable they answer `503` instead of letting the request through.

| Route | Purpose |
| --- | --- |
| `GET /deepseek-export/api/sessions` | List sessions (id, title, message count, timestamps, origin). The first pass reads up to 80 logs, real conversations first, then subagent ones; `?refresh=1` reads every session that is still unread or whose size changed. The answer also carries `unread`, how many rows still have no message count. |
| `POST /deepseek-export/api/read` | `{"ids": [...]}`, 1–96 ids. Reads those logs now and answers `{sessions: [{id, title, messages, events, updatedAt}]}`. `messages: 0` means the log holds no turn; `null` means it could not be read. This is what the web panel calls before 「只选真实对话」. |
| `POST /deepseek-export/api/export` | `{"sessionIds": [...], "filters"?: {"tool"?: bool, "subagent"?: bool}}`, 1–64 ids. Without flags: stream the ZIP to disk and return JSON with the path. With `?download=1` or `Accept: application/zip`: build it in a temporary file, then stream that file — nothing is left behind. A non-boolean filter field is refused with `400 invalid-filters`. |
| `GET /deepseek-export/api/prefs` | Read the remembered output folder and the two content ticks. |
| `POST /deepseek-export/api/prefs` | `{"outDir"?: string, "filters"?: {"tool"?: bool, "subagent"?: bool}}` — either field or both. The web panel uses it to remember the ticks. |

## Output format

```
manifest.json                      {"export_format_version":3}
chat_session_index.json            [{"id","inserted_at","updated_at"}, ...]
chat_sessions/{id}.json            one conversation per file
chat_sessions/{id}_files/{fileId}_{name}   image attachments
```

A conversation file:

```json
{
  "id": "<session id>",
  "title": "Session title",
  "current_message_id": 4,
  "inserted_at": "2026-11-23T06:48:00.000Z",
  "messages": [
    {
      "id": 1,
      "parent_id": null,
      "role": "USER",
      "status": "FINISHED",
      "inserted_at": "2026-11-23T06:48:01.000Z",
      "fragments": [
        { "type": "REQUEST", "content": "..." }
      ]
    }
  ]
}
```

Message and fragment rules, all taken from the source in `lib/export-core.js`:

- `id` is a numeric counter starting at 1; `parent_id` is a single chain
  (`id - 1`, `null` for the first message).
- `role` is `USER` or `ASSISTANT`.
- Fragments: `REQUEST` (user text), `RESPONSE` (assistant text), `THINK`
  (reasoning, with `elapsed_secs`), and `FILE` (attachments:
  `{id, file_name, file_size, is_image, export_path}`).
- Only turns whose `source.kind` is a human kind count as user speech; an
  assistant message whose `source.kind` is not the model's own voice (a
  delegated agent's output) is left out. Assistant messages of one turn are
  merged into a single reply, however many tool steps DSH stamped on them.
- Two human turns back to back become one USER message; a turn nobody answered
  gets a short placeholder reply. Both are forced by the importer, which
  reports `DEEPSEEK_EXPORT_NO_REPLY` for a USER that is not immediately
  followed by an ASSISTANT.
- A USER message with nothing renderable in it is still written, with an empty
  fragment list: dropping it would orphan the reply after it and lose that
  reply silently.
- Image bytes are read from the attachment store and staged under
  `chat_sessions/{id}_files/`. An image whose bytes cannot be read keeps its
  `FILE` fragment but carries `export_path: null`, and is reported as
  `imagesMissing` in the result. `images` counts distinct archive entries, so
  one screenshot sent twice counts once.
- Non-image files are described only, never embedded — DeepSeek's importer
  restores only images it recognises.
- The ZIP is stored, not deflated, so its size is roughly the sum of its parts.

The export result reports `sessions`, `messages`, `images`, `imagesMissing`,
`bytes`, and either the written `path` or the delivered archive. It also lists
what was left out and why, so a smaller-than-expected archive is never a
mystery:

| Field | Meaning |
| --- | --- |
| `missingSessions` | selected ids that no longer exist |
| `emptySessions` | sessions with no messages at all |
| `unimportableSessions` | sessions with no user message — the importer rejects these |
| `failedSessions` | `[{ id, reason }]` — a log that could not be read |
| `droppedReplies` | assistant text with no user turn in front of it |

## Path safety

The output folder is validated before anything is written. Refused inputs, each
with its own reason string:

| Input | Result |
| --- | --- |
| empty, non-string, or absurdly long | refused |
| contains a `..` segment | refused |
| contains a NUL byte | refused |
| contains a backslash | refused |
| not absolute | refused |
| outside `/sdcard/` (so `/`, `/root`, `/data` never qualify) | refused |
| exactly `/sdcard` | refused |
| resolves outside `/sdcard` through a symlinked ancestor | refused |

Lexical checks alone are not enough on proot, so the path is also resolved
against the real filesystem: the deepest existing ancestor is `realpath`-ed and
must still sit inside `/sdcard`. Only after that is `mkdir -p` attempted.

When a requested folder is refused, the export does not fail — it falls back to
`/sdcard/Download/DSH-Go`, then to `$DSH_HOME/cache/deepseek-export/` on a host
without shared storage, and reports which fallback was used and why.

Archives older than 24 hours in the target folder are deleted before each
export so the shared folder does not fill up.

## Requirements

- Node.js >= 22.19
- DSH >= 0.2.1-rc.4 < 0.4.0-0 (0.3.0 is supported: the plugin only uses
  `sessionPersistence`, `webServer.register` and the client's `settings.section`
  slot, none of which 0.3.0 changed)
- dsh-go app >= 1.0.4 for the native panel

The plugin uses Node built-in modules only. It reads session logs through the
host's own `sessionPersistence` service instead of decoding them itself.

## License

MIT — see [LICENSE](LICENSE).

---

## 中文说明

把 DSH 会话导出成 **DeepSeek 官方对话导出格式（v3 ZIP）**，方便迁移到
DeepSeek 网页版或其它应用。

### 功能

- **dsh-go 手机原生面板**：两个分页 ——「选择会话」勾选、「导出设置」改位置，
  底部一键导出
- **Harness 网页端**：**设置**对话框里的「会话导出」一节，带搜索框、可下载到浏览器
  或存到手机；位置与两个勾选收在底部折叠的「导出设置」里
- **「只选真实对话」**：靠 `header.origin !== 'subagent'` 一键跳过子代理会话；
  空会话（`messages === 0`，导出时本来就会被丢掉）也跳过 —— 还没读到消息数的行，
  按钮会先请 Host 读一遍这几行（`POST /api/read`）再决定，没有时不会硬编一个数字
- **网页端只有列表能滑**：标题栏、提示、搜索框固定在上，选择工具与「导出设置」
  固定在下，导出按钮吸底 —— 上下滚列表时别的都不动
- **导出位置可选**：预设按钮（Download/DSH-Go）+ 手动输入，
  目录不存在时自动 `mkdir -p`
- **两个内容勾选，默认都不勾**：「过滤调用工具」跳过 `TOOL_SEARCH` / `TOOL_OPEN`
  以及它们降级成的 `[tool] …` 文本；「过滤子代理」让子代理会话不出现在列表里
  （被隐藏的行也会从已选里去掉，取消勾选立刻恢复）。两个勾选都会记住
  （和导出位置一起写在 `deepseek-exporter-prefs.json`），刷新页面、重启引擎后
  仍是上次的选择
- **不在内存里攒整包**：ZIP 逐条目流式写盘，大会话导出不再把所有对话和图片同时
  握在内存里（81 MB 的包实测峰值下降约 60%）；网页端下载也先写临时文件再流式发送
- **刷新不卡**：按钮立刻返回，列表边读边出，只重读真正变过的日志
- **路径安全**：只允许 `/sdcard/` 下、拒绝 `..`、拒绝符号链接逃逸
- **一个坏会话不会毁掉整次导出**：日志读不出来的会话会被报告并跳过，
  导入器会拒收的会话也一样

### 安装

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-deepseek-exporter
```

装的是指向源目录的链接，**目录不能删**。改了 `lib/` 下的代码要在 App 的
「引擎」页重启引擎才生效；只改 `package.json` 清单会自动重读。

### 用法

- 手机：打开 App 的「功能」页 → 「会话导出」→「选择会话」页勾选 →
  「导出设置」页可改目录 → 底部「导出选中」。默认写到
  `/sdcard/Download/DSH-Go`。
- 网页端：打开**设置** → 「会话导出」→ 勾选 → 「保存到手机」（主按钮，直接写盘并
  返回路径）或「下载到浏览器」。大会话包建议用前者：下载要把整个文件经 WebView
  过一遍，手机上更容易在导出后闪退。

### 输出结构

```
manifest.json                      {"export_format_version":3}
chat_session_index.json            [{"id","inserted_at","updated_at"}, ...]
chat_sessions/{id}.json            每个会话一个
chat_sessions/{id}_files/...       图片附件
```

消息结构：numeric `id`、`parent_id` 单链、`role` 为 `USER` / `ASSISTANT`、
`fragments[]`（`REQUEST` / `RESPONSE` / `THINK` / `FILE`）。详见上面英文部分的
「Output format」。

### 已知限制

- 会话标题取 `session/title` 事件，没有就取第一条用户发言前 48 字；都没有时
  显示「未命名」加 id 尾号。
- 消息数按导出器实际会写出的条数计算，和 ZIP 里的一致（不是原始事件数）：
  一轮回答只算一条助手消息，连续两条用户发言合并成一条。
- 首屏只读最新的 80 个会话日志来取标题和消息数（4 个并发），其余行显示
  「尚未读取」；点「刷新列表」会把全部会话补齐。
- 单个日志读取超过 15 秒按「读不出」处理，不会卡住整张列表。
- ZIP 用 store（不压缩），体积接近原始内容之和。
- 非图片文件只描述、不嵌入：官方导入器只还原它认得的图片。
- 工具调用映射成官方 `TOOL_SEARCH` / `TOOL_OPEN` 后，导入的会话里会多出
  `web_search` / `web_fetch` 工具调用；目标部署没注册这两个工具时，恢复会话
  后的首个请求可能失败 —— 这时勾上「不要工具调用」重新导出即可。

### 许可

MIT，见 [LICENSE](LICENSE)。
