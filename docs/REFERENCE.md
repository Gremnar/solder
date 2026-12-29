# Solder Reference

Concise reference for Solder's features, tools, preview rules, workflows, and configuration. Available read-only at `solder:help`.

## Core Principles

- **Execution.** Files, search, Git and diagnostics use dedicated tools. Project commands need no setup in eligible chats and ask before each new command. The Node.js test runner is optional. When a command cannot run, offer a manual command and mark the check unrun.
- **Network access.** Solder contacts only the configured OpenAI-compatible gateway. Approved programs run under your account and can make their own network requests.
- **Review and Undo.** Expand a step for its recorded change. The turn’s **Review** or **Review all** compares files before the turn with their current contents. **Undo anyway** and **Undo all anyway** can overwrite later edits or signatures. Choose **Undo unchanged only** when offered to skip changed files. If a batch stops partway, completed undos stand.
- **Recycle Bin unavailable.** If Undo cannot recycle a new file or copy, choose **Retry Recycle Bin** or cancel and try again later. **Delete permanently** is irreversible and offered only for the specific item Solder can verify.
- **Parallel chats.** Up to four Tool chats can run in one VS Code window. Assist chats don’t count toward that limit. Return to the relevant chat for approvals or Stop.
- **Steering.** Press **Send** or **Enter** while a Tool or Assist chat runs. Solder skips unstarted calls in the current batch and withdraws pending file approvals. Work in progress can finish. The message goes with the next result or can start a follow-up after success. Images wait for an idle chat. Take back a queued message with **×**. After Stop, failure or a blocked follow-up, check the original draft for unsent text and recovered attachments. A changed recipient, folder, project or read-only setting, or a missing attached path, can block the follow-up.

## Live Preview & Integrated Browser

Solder ships a built-in Live Preview tab that opens in the user's **active editor group** (reusing one tab without splitting the editor layout).

- **Supported file types:** `.html`, `.htm`, `.svg`, `.md`, and `.markdown` (workspace files, per-chat scratch files, or fenced `html`/`svg`/`md`/`markdown` code blocks in chat). HTML previews in a trusted workspace run their scripts; SVG and Markdown previews are static (no scripts).
- **Offline local-only CSP (important when writing HTML/SVG):**
  - HTML/SVG previews block all outbound network requests (`connect-src 'none'`) and external CDN scripts/styles/images.
  - When generating standalone HTML prototypes, charts, or UI demos meant to be previewed, **inline CSS and JavaScript** (or reference sibling local files) instead of loading CDN URLs.
  - Relative local assets (`./styles.css`, `./app.js`, `./diagram.png`) resolve against the file's folder and cache-bust automatically on reload.
- **Markdown rendering:** `.md` and `.markdown` files render with strict zero-JS CSP (`script-src 'none'`), GFM headings with anchors, aligned tables, nested/task lists, GitHub alerts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`), YAML front matter bar, fenced code blocks, and local images.
- **Auto-open behavior (`solder.autoPreview`, default on, policy `AutoPreview`):**
  - Automatically opens and live-reloads when Solder writes or edits renderable HTML, SVG, or Markdown files.
  - Automatically skips server-side templates (Jinja, Handlebars, ERB, Razor, Thymeleaf), unbuilt SPA bundler shells (`src/main.tsx`, `.ts`, `.jsx`, `.vue`, `.svelte`), and internal Markdown files (`AGENTS.md`, `CLAUDE.md`, `CHANGELOG.md`, `SKILL.md`, and files under `.solder/`, `.github/`, `.claude/`, `.cursor/`, `.vscode/`). Users can still open any supported file manually via **Preview in Solder**.
- **Runtime error capture:** HTML previews in a trusted workspace capture uncaught runtime errors, unhandled promise rejections, `console.error`, failed local assets, and CSP blocks into a removable **Preview** composer chip with one-click **Fix** / **Explain** actions. Fixing the file clears the chip automatically on clean reload.
- **Localhost dev servers:** When a dev server prints `http://localhost:<port>` or `http://127.0.0.1:<port>` (`0.0.0.0:<port>` normalized to `localhost`), Solder surfaces an **Open localhost** button above the composer and routes localhost chat links to VS Code's Integrated Browser.

### Visual inspection

In Live Preview of HTML in a trusted workspace, select a passage and choose **Add preview selection to Solder draft**. The file name and up to 2,000 characters appear in a removable chip alongside your draft. Save and reload first if the buffer or file has changed. Selection requires the same local, saved source as inspection. Click the chip to check it before sending. Treat text from a scripted page as untrusted. SVG and Markdown previews are static and offer no selection.

To inspect pixels, save a self-contained HTML or SVG file. Right-click in the source editor and choose **Open Static Preview for visual inspection**, or use the camera on Live Preview. This replaces Live Preview with a fresh, isolated view in the same editor group. It pins that file until you close the view, open another preview or switch chats.

1. Check the 1024 × 768 view. Drag over an area or focus the canvas and use arrows to move, Shift with arrows to resize, Escape to clear. You can also expand **Page text**, focus the read-only field and use Shift with arrows to select up to 2,000 characters. This field can include hidden text. **Add selection to draft** adds coordinates or text only. The selection must fit in your message alongside other attachments.
2. For an image-capable Tool model choose **Inspect with Solder**. Check the model and confirm sharing. If the endpoint lists only IDs you must confirm that the model accepts images. Assist and models reporting no image support cannot inspect images. Solder never switches models for inspection.
3. Describe what to check or change and press **Send** in chat. Only this explicit send starts inspection. The **entire static image** goes with your request even when you marked an area. Up to three more images follow batches that change the same file during this turn. The model receives numbered views in order. Normal approval, read-only, step limits, Review and Undo still apply. Explicit `/plan` and `/review` submissions in this chat can inspect the view read-only. Remove Preview chips before `/review fork` or `/skill`.
4. **Stop**, closing Static Preview or switching chats ends active inspection. Check any edits already made. After a render failure, refresh, interruption or a model change, start another inspection for fresh views. Resume alone doesn't grant new captures.

**Limits and cost.** Static Preview uses Chromium's SVG image renderer on a white canvas. Only the displayed canvas is captured. Layout, fonts, cropping and backgrounds can differ from the running page. Page scripts, external resources, linked assets, embedded images, interactive states and developer servers are unsupported. Use saved UTF-8 files up to 512 KB in a trusted local workspace or this chat's scratch folder. Remote extension hosts, UNC paths, links, snippets and unsaved buffers are excluded. Each PNG is limited to 1 MB. Start with no other image in the draft. A large image history can require a new chat.

Preview keeps the displayed image locally. Solder holds the images for sharing in memory only during the authorized turn. Requests within that turn can bill for the images again, including one corrective request after a confirmed empty reply to tool results. Solder stops on an uncertain connection failure with images. The chat keeps image labels and any selection text or coordinates. Later turns, Resume and Edit cannot resend the Preview images. Inspect again for a new turn, project, endpoint or model, or when the model listing loses evidence of image support. Ordinary pasted or attached images keep their usual storage and history behavior.

## Terminal Bridge

- **Paste in terminal:** Fenced shell code blocks (`powershell`, `ps1`, `bash`, `sh`, `cmd`, etc.) show **Paste in terminal**, typing the command into VS Code's terminal without pressing Enter. Multi-line PowerShell blocks (except scripts with `using`) go in as `Invoke-Expression @'…'@`, the code unchanged inside a single-quoted here-string, so nothing runs until Enter; a block with a line starting with `'@` (or U+2028, U+2029) asks first instead.
- **Output capture:** VS Code's Terminal Shell Integration (with an xterm buffer fallback on Windows PowerShell) captures pasted commands and non-zero exits, strips ANSI escapes, preserves high-signal failure blocks on large logs, and attaches at most one removable **Terminal** chip above the composer with **Fix** and **Explain** buttons.
- **Manual capture:** The `>_` button beside the paperclip attaches the current terminal selection or last command; terminal right-click offers **Fix terminal error**, **Explain terminal output**, and **Add terminal output to chat**.

## Workspace Tools & Safety

| Tool | What it does |
|---|---|
| `read_file` | Reads text files (including unsaved editor buffers) up to 2,000 lines / 30k chars; decodes Windows-1252 losslessly; folds `.ps1xml` Authenticode signature blocks; reads Office `.docx`/`.xlsx`/`.pptx` text; inspects SQLite databases read-only (schemas, views without executing them, capped counts/samples). |
| `symbols` | Outline (`path` only), `definition`, or `references` (tagged `[declaration]` vs `[reference]`) via VS Code language servers, with text-outline fallback for PowerShell, Structured Text/SCL, TwinCAT/XML, Python, SQL, and batch files. |
| `search` | Ripgrep (with off-host JS worker fallback) across workspace, single file/folder, or Office files; supports `regex`, `glob`, `files_only`, `context_lines` (1–5), and `docs: true` for configured docs folders. |
| `find_files` | Lists workspace files matching a glob (respects `.gitignore` and `files.exclude`, up to 300). |
| `changes` | Hardened direct `git`: status/diff since `HEAD`, merge-base diff against `base`, recent `log` (1–50), or `blame` (up to 200 lines). |
| `edit_file` | Exact-match `WorkspaceEdit` (single unique match or `replace_all: true`), uses the editor’s line endings and encoding, saves immediately, and reports new diagnostics. Reopen legacy text with the correct encoding if the editor decoded it incorrectly. |
| `write_file` | Creates files exclusively. Existing text normally goes through the editor and its save checks. For closed Windows-1252 files Solder checks the original bytes, preserves the encoding and refuses unrepresentable text. Close the legacy file before Undo. A stale editor may need a reload. Diagnostics depend on editor support. |
| `move_item` | Renames/moves or copies (`copy: true`) without overwriting. Link and junction entries cannot be moved or copied. Lists up to 20 remaining references to the old name. |
| `remove_item` | Deletes a file or folder (always asks for approval first; keeps a backup for Undo). |
| `problems` | Reads VS Code diagnostics (errors and warnings) for the workspace or one path. |
| `run_tests` | Optional. Request one to eight saved Node.js test files relative to the working folder. Both `unit/price.test.js` and `.\unit\price.test.js` work. No duplicate, absolute, UNC or parent paths. Use the chat scratch folder with `scratch: true`. |
| `run` | Offered in eligible chats. Runs a workspace command (`command`, `explanation`, optional `cwd`, optional `timeout_seconds` 5–600, default 120) via PowerShell on Windows, with approval (showing the model's plain-language explanation alongside the exact command) and optional per-chat Remember. Can batch sequentially with native tools. |

- **Project commands.** No additional setting is needed. Commands and Node.js tests are limited to the main chat and unavailable during read-only tasks, `/coordinate`, manual note turns or visual inspections. In a trusted local workspace, a writable Tool chat can request workspace commands unless policy turns commands off (`AllowRun=0` or `AllowTestRuns=0`). Read-only mode keeps them off. Each new command asks first on a card with **Run**, **Remember this command in this chat**, **Decline** (with an optional reason sent back to the model without banning further commands), and **Copy**. Use **Forget** to clear remembered commands in that chat. Code runs with your permissions and environment, outside Undo. Output (up to 24,000 characters) reaches the model. See the [guide](../README.md#run-project-commands).

- **Testing.** In VS Code’s user settings, set `solder.nodeTestRunner` to the full path of a trusted Node.js 24+ executable outside your projects. Use a trusted local workspace and a writable Tool chat. Solder asks unless you allowed a repeat. **Copy command** leaves the run pending. **Decline** blocks further Node test requests on the task, including on Resume. **Forget** clears remembered commands in that chat. Repeat permission lasts only in this window until reload, and changed test files require fresh approval. Imported implementation code may change. Run only trusted tests and imports. The runner grants folder reads, with no write or subprocess grants. It can send excerpts of failed or incomplete output to the model. Undo covers edits only.

- **Approval prompts.** Solder asks before removal, edits or writes to unsaved files, writes, moves or copies outside both the workspace and chat scratch folder, and Git changes outside the workspace. Changes to instruction files, project `.solder/` files, `.git/`, `.gitattributes`, `.gitmodules`, `.gitconfig`, `.vscode/` or `*.code-workspace` files also need approval. Reads, searches, symbols and diagnostics for paths outside the workspace, scratch, docs and skills folders normally ask. Reading and searching attached paths and `solder:help` need no extra approval.
- **Network shares (`\\server\share`):** Only opened inside the workspace or configured docs/skills folders (compared as written) so fabricated paths cannot leak Windows credentials. A link in the workspace whose target is a network share is refused the same way.

**If an edit stops.** Expand the step to see which file needs attention. **Check unsaved edit** means Solder stopped before requesting a save. Compare the buffer with the saved file and keep any typing or external changes before merging. **Check file** can mean a save already happened. Check both copies before retrying or using Undo. If a clean editor is stale, close and reopen it after confirming there are no unsaved changes. Check each file separately in a batch.

### Project commands

Solder runs approved workspace commands in the chat's working folder or a subfolder. With no working folder selected, commands default to the main folder and can request a full path in another open folder. The approval card shows **The model says:** when the model provides an explanation. Check it against **Working folder** and **Command**. Approve only commands and code you trust.

- **Shell & environment.** On Windows, Solder runs commands via PowerShell (preferring `pwsh.exe` on `PATH`, falling back to `powershell.exe`) with UTF-8 output and accurate exit-code propagation for both native executables and PowerShell cmdlets/errors. Your real environment variables (`PATH`, `HTTP_PROXY`, `HTTPS_PROXY`, `VIRTUAL_ENV`, etc.) are preserved, and `.cmd`/`.bat` shims, pipelines, redirects, globs, and chained commands all work.
- **Permissions.** Every `run` command can be remembered per chat by normalized `(command, resolved cwd)` until window reload, policy/trust/mode change, or **Forget**. Declining a card declines only that command and passes your optional reason back to the model; remaining calls in the same reply are skipped cleanly.
- **Switching chats & concurrency.** You can switch chats after clicking **Run**. Commands in separate folders run concurrently while overlapping edits and commands in the same folder serialize cleanly. **Stop** or timeout requests termination of the command's process tree, though detached background processes may outlive the shell.
- **Limits & results.** Command steps display the model's plain-language explanation (when provided), live or final status, and actual execution time (excluding approval and folder waits), with exact command and captured output available on expand. Default timeout is 120 seconds (clamped to 5–600s) and raw output capture is bounded at 2 MiB in memory. Solder returns up to 24,000 characters to the model, preserving the start, first recognizable failure line (on non-zero exit), and tail when truncated.

## Delegated work

Use `/direct <task>` when you want the main model to handle the entire task. For example, `/direct Check the rounding rule in these four files` can use ordinary search and batched reads. The task keeps this restriction on Resume. The next new message restores normal delegation. Direct work still uses the selected model and can change files when permitted. Use `/plan` or `/review` for read-only tasks.

Solder asks the main model to batch its own reads at each step when files answer the same question. One comparison across several projects can stay together. A compatibility check and a separate capacity investigation can use parallel scouts when each requires following several leads. The model can also honor an explicit request for workers. Batching can use fewer requests. Workers can keep long tool results out of the main chat, but their requests count toward usage too. An older chat may lose one cache hit when Solder updates these instructions.

The model can start useful work immediately. Solder requires at least two distinct jobs of the same kind to start a fresh group. A label change alone does not make a second assignment. A worker with matching context can return alone or alongside a new worker. Editors need separate paths and must avoid changing files that a returning partner relied on. If a batch runs out of room for reports, Solder can ask for the remaining group again. A single fresh job goes back to the main model. When a proposal has no eligible group, the work stays with the main model. This can still cost a model request. Decisions about whether two different assignments are worth the work remain with the model.

If the model only requests unavailable workers four replies in a row while delegation is disabled, Solder pauses to avoid further requests. Resume keeps task restrictions and checks current permissions. You can switch models first.

A Tool chat can send a focused task to a separate worker. Read scouts prefer the paired Assist model, then another allowed Assist model. If neither is available or policy locks the Tool model, scouts use that Tool model. Edit workers use the Tool lane and need explicit files or folders below the workspace root or in the chat's scratch folder. Workers cannot delegate again, delete files or approve their own operations.

The main chat keeps the worker's report and recorded changes. For ordinary follow-ups in the same chat and window, the model sees a list of eligible Tool workers, their assignments, files and edit boundaries. It can continue a worker's private conversation when the new task depends on that evidence. Each return needs fresh permission to edit within the original scope. The Resume button continues the main task. It does not require you to select workers.

Solder keeps up to six completed Tool workers per chat and 24 per window in memory. Workers expire after two hours of inactivity. Reloading the extension clears them. If the model, connection, instructions, files or permissions change, the main model may need to read files again. Deleting an earlier assignment, undoing one of its changes or compacting past it can also retire a worker. The list can reflect a partial read. Assist scouts, explicit coordination, project note turns and inspection turns use fresh workers.

The provider can discount repeated input on a worker's own requests. A stored conversation can increase input costs when cache hits are scarce. Copy diagnostics shows the worker runs, resumptions and reported cache hits included in the total. Each pass has its own Review and Undo history.

Use one task command at a time. If a worker skips a change or updates only a companion file, Solder can defer a move or removal until the model checks the result. When a move is skipped, later writes to the source and destination in that reply also wait.

Expand a worker step to see its report and a bounded list of observed results. A returned range can omit long lines or signatures. Search results and file lists do not prove that each matching file was read. Check incomplete steps before relying on their conclusions. Review and Undo include recorded changes even when the worker stopped early.

The panel counts tool calls. One reply can request many calls. Read scouts may use 12 rounds of calls, edit workers 18, with a final answer allowed after the last round. The 240-second timeout includes queue time. Stop cancels queued writes and waits for launched workers to settle. A save already in progress can finish. The Tool worker budget estimates the next prompt against 250,000 cumulative input tokens per worker per main task. Calling the same worker again or using Resume in that task keeps the limit. A new user task resets it. Reported usage replaces estimates when available, so the last request can exceed the estimate. Paid workers can cost more than direct reads.

### Coordinating edits

Use `/coordinate <task>` in a writable Tool chat with delegation enabled. Describe the shared requirement and how to check it. For example, ask for the same field rename in a producer, consumer and both sets of tests. The parent can assign one group of 2–3 billed editors to 4–12 distinct files. Small changes can stay direct. A folder change applies to the next turn.

Keep the request, selection and attachments within 6,000 characters including JSON escaping. Automatic Undo notices, the working folder reminder and scratch details stay with the parent and use none of that allowance. Remove images first. Editors share the plan, so include all requirements in the command. A rejected proposal uses the one opportunity to coordinate. Resume continues directly.

Use `/coordinate --review <task>` to allow **one extra billed Tool request** on the parent model. It checks the shared plan against bounded excerpts from observed saves, with workspace instructions and rules but no tools or chat history. Expand the last editor step for findings and gaps. Verify clipped, missing or later changes separately.

## Per-Chat Scratch Folder

- Each chat gets a private, lazily created scratch folder (`globalStorageUri/scratch/<chatId>/`, or under `solder.scratchFolder` / Group Policy `ScratchFolder` for AppLocker PCs).
- Ideal for throwaway scripts, SQL drafts, charts, HTML prototypes, or analysis notes without dirtying `git status` or triggering outside-workspace approval prompts.
- Deleted automatically when the chat is deleted. Links to `scratch/<file>` in chat are clickable and offer **Open**, **Preview in Solder**, **Show in Explorer**, and **Save copy to…**.

## Projects

- A **Project** is any folder containing `.solder/project.json` (project name and per-project skill switches), optional `.solder/skills/*.md`, and root instruction files (`AGENTS.md`, etc.).
- Opening a folder that contains someone else's `.solder` setup asks before trusting it and offers **Read it first** (read-only inspection).
- Project chats work in the project's folder and receive its rules and skills. Drag chats between project groups and **Other chats**. Export the project's own files or the whole folder as a `.solder.zip`. Both modes exclude links and Solder's private storage. Whole-folder exports also exclude Git history and `node_modules`.

### Brain (Memory)

Turn on **Settings → Memory → Automatic memory** (`solder.automaticMemory`, defaults to off; a workspace cannot enable it; Windows policy `AutomaticMemory` can lock it on or off). Confirm gateway consent once per endpoint.

- **Versioned Markdown store:** Pages live under `<brainFolder>/wiki/` (default `<globalStorage>/brain`, or point `solder.brainFolder` at any local, OneDrive, Syncthing, or Alloy Brain folder). Strictly local SQLite caches (`brain-queue.sqlite`, `brain-vectors.sqlite`) and consent state stay in local VS Code storage, never inside `brainFolder`.
- **Scopes:** `global`, `project` (logical UUID in `.solder/project.json`), and `chat`. New pages default to `project` inside a named project and `global` otherwise.
- **Contextual recall:** When **Contextual recall** (`solder.brainRecall`, default on) is enabled, Solder retrieves up to 3 relevant Brain excerpts per turn (FTS5 + literal identifier/IP/port matching + optional meaning search) and sends them ephemerally as untrusted `<brain_evidence>`. Earlier recalled groups are replayed onto their original user turns for prompt-cache reuse (256 KiB cap) and revalidated before every request/retry. Expand the **Recalled N Brain page(s)** chip under a message to inspect or open any recalled page.
- **Model tools:** `brain_page` (`index`, `search`, `read`, `save`, `archive`; narrowed to `index`, `search`, `read` in read-only mode), `recall_history` (both modes), and `queue_brain_maintenance` (write mode only).
- **Direct editing, Timeline & Maintenance:** In **Settings → Memory**, browse/search Pages, follow `[[wikilinks]]` and backlinks, edit Markdown directly inline, archive/restore revisions from **Timeline** (including sync-conflict copies), and queue or run local maintenance (**Auto-review** via unbilled Assist, or manual **Start maintenance**).
- **Optional meaning search:** Turn on **Meaning search** (`solder.brainEmbed`) after confirming billing, then use **Embed now** to populate the local `brain-vectors.sqlite` cache.
- **About Me:** Edit standing preferences in **Settings → Rules → Your rules**. Top-level `aboutme*.md` files in a shared Brain folder are left untouched on disk.
- **Legacy migration:** If an older local `knowledge.sqlite` exists with saved entries, **Settings → Memory** offers a one-time banner to import Personal memories into global Brain pages or export legacy notes & memories without modifying `knowledge.sqlite`.

## Skills

- Each skill is a single `.md` file directly inside a configured skills folder (`solder.skillsFolders`, default `~/.solder/skills`) or a project's `.solder/skills/`.
- Format: first line `When to use: <one sentence describing matching tasks>` (YAML front-matter `description:` is also recognized), followed by short, specific instructions.
- Reading a skill with `read_file` returns it whole (up to 20,000 chars) and marks it kept so earlier-turn trimming preserves it.
- Use `/skill` to create a new skill or turn the current chat's workflow into a reusable skill.

## Docs Search & Embeddings

- `solder.docsFolders` indexes local or network documentation folders (plain text, UTF-8/UTF-16, `.docx`, `.xlsx`, `.pptx`) in a local SQLite FTS5 index (`search` with `docs: true`).
- Optional **hybrid search** (`solder.docsSearch: "hybrid"` + `solder.embeddingModel`) adds semantic vector ranking alongside BM25 keywords, with daily (`embedDailyBudget`) and per-minute (`embedTokensPerMinute`) limits and an optional shared `embeddingsCache` folder across PCs.
- Unreadable files or temporarily unreachable shares retain their previously indexed passages and embeddings.

## Lanes, Prompt Caching & Compaction

- **Tool lane:** Native tool calling, system prompt, image attachments (PNG/JPEG), and effort levels (`low`, `medium`, `high`, `xhigh`).
- **Assist lane:** Text-only models without native tool calling, driven via Solder's fenced tool protocol and optional gateway sessions; often free/unbilled depending on gateway, and used automatically as an Assist twin to summarize or name Tool chats when available.
- **Prompt caching (`solder.promptCaching`: `auto` | `on` | `off`):** When active, Tool-lane chats keep the prompt prefix strictly byte-for-byte append-only until compaction (pinning system prompt and tool definitions per compaction epoch), automatically defaulting auto-compaction to **225,000 tokens** (vs **100,000** uncached). Tool-lane rounds are uncapped by default (`solder.maxRounds: 0`).

## Slash Commands

| Command | Action |
|---|---|
| `/new` | Start a new chat |
| `/fork` | Fork the current chat into a copy (inherits warm Tool prompt cache) |
| `/compact [focus]` | Summarize earlier turns now (optional instruction on what to keep) |
| `/rename [title]` | Rename the current chat |
| `/assist` / `/tool` | Switch between Assist and Tool lanes |
| `/model [name]` | Open the model picker or switch directly by name/id |
| `/effort [low\|medium\|high\|xhigh]` | Set thinking effort for the current chat |
| `/plan [task]` | Turn-scoped read-only planning pass (keeps Tool prompt cache warm) |
| `/review [fork] [base]` | Read-only change review (optional `fork` and git `base` ref such as `main`) |
| `/direct <task>` | Keep this task with the main model, including on Resume. |
| `/coordinate [--review] <task>` | Share one edit plan across distinct files. Only `--review` permits an additional billed check. |
| `/skill [topic]` | Save a reusable skill from the chat or open the new-skill form |
| `/settings [tab]` | Open Settings (`connection`, `docs`, `skills`, `rules`, `memory`, `advanced`) |
| `/pet [name\|corner\|on\|off]` | Toggle or pick the desk pet (`bit`, `flux`, `wisp`, `bloop`, `spark`, `pip`) |
| `/help` | Open Solder's Guide (`README.md`) |

Use **Projects** in the header for the Projects view and **⋯ → Copy diagnostics** for token details. Type **/** for recognized commands. Unrecognized commands can be sent as ordinary chat text.

## Group Policy & Intune (Windows)

- Administrators enforce settings under `HKLM\SOFTWARE\Policies\Gremnar\Solder` (computer policy wins) or `HKCU\SOFTWARE\Policies\Gremnar\Solder` using the ADMX/ADML templates shipped with releases.
- Enforced values appear locked in Settings ("Set by your organization"). If policy cannot be read, Solder fails closed and refuses to connect.
- Keys include `Endpoint`, `Model`, `ModelFilter`, `AssistModels`, `ToolModels`, `AssistSessionBlock`, `ModelNames`, `Effort`, `ReadOnly`, `AutomaticMemory`, `AllowTestRuns`, `AllowRun`, `NotifyWhenAway`, `AutoPreview`, `PromptCaching`, `CompactAtTokens`, `MaxRounds`, `AssistMaxRounds`, `AssistCarryTokens`, `DocsFolders`, `AllowUserDocsFolders`, `DocsSearch`, `EmbeddingModel`, `EmbeddingsCache`, `EmbedDailyBudget`, `EmbedTokensPerMinute`, `SkillsFolders`, `AllowUserSkills`, `Rules`, `OrgRules`, `InstructionFiles`, `StorageLimitGB`, `ScratchFolder`, and `FeedbackAddress`.
