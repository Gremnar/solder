# Solder Reference

Concise reference for Solder's features, tools, preview rules, workflows, and configuration. Available read-only at `solder:help`.

## Core Principles

- **Execution.** Files, search, Git and diagnostics use dedicated tools. Project commands need no setup in eligible chats and ask before each new command. The Node.js test runner is optional. When a command cannot run, offer a manual command and mark the check unrun.
- **Network access.** Solder contacts only the configured OpenAI-compatible gateway. Approved programs run under your account and can make their own network requests.
- **Undoable edits:** Every `edit_file`, `write_file`, `move_item`, and `remove_item` keeps a backup behind **Review** (VS Code diff) and **Undo** (per step or per turn).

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
| `run_tests` | Optional. Request one to eight saved Node.js test files with relative paths. Use the chat scratch folder with `scratch: true`. |
| `run` | Offered in eligible chats. `program` names the executable, `args` lists each argument as a separate string and optional `cwd` selects a folder relative to the working folder. Use one call after saving edits. |

- **Project commands.** No setting is needed. In a trusted local workspace, a writable Tool chat can request a test, build, linter or finite app run unless policy turns commands off (`AllowRun=0` or `AllowTestRuns=0`). Read-only mode keeps them off. Each new command asks first. Approval covers the displayed command in its working folder. Eligible repeats last in that chat until reload. A repeat can ask again if checked program or Python module names change, an obj import changes, or a scan is incomplete. Use **Forget** to revoke them. A decline blocks further execution on the task. Code runs with your permissions, outside Undo. Output, including successful output, can reach the model. The retired `solder.enableRun` setting has no effect at any scope, and Solder leaves it in place. See the [guide](../README.md#run-project-commands).

- **Testing.** Set `solder.nodeTestRunner` to the full path of a trusted Node.js 24+ executable outside your projects. Use a trusted local workspace and a writable Tool chat. Solder asks before each run. **Copy command** leaves the run pending. **Decline** stops further requests on the task. **Forget** clears remembered commands in that chat. Repeat permission lasts only in this window until reload, and changed test files require fresh approval. Imported implementation code may change. Run only trusted tests and imports. The runner grants folder reads, with no write or subprocess grants. It can send excerpts of failed or incomplete output to the model. Undo covers edits only.

- **Approval prompts:** Required for `remove_item`, writes/edits/moves outside the workspace (except the chat's scratch folder), changes to instruction files (`AGENTS.md`, etc.), project `.solder/` files, `.git/` or `.vscode/` config files, settings of tools that start programs (`.cargo`, `.devcontainer`, `.devcontainer.json`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.envrc`, `Directory.Build.props`, `Directory.Build.targets`), anything in `node_modules\.bin`, Python start-up files (`.pth`, `._pth`, `sitecustomize`, `usercustomize`), or the tool settings a remembered command watches that aren't everyday project files (`rust-toolchain` and `rust-toolchain.toml`, `global.json`, `nuget.config`, `MSBuild.rsp`, `Directory.Build.rsp`, `Directory.Packages.props`, `Directory.Solution.props` and `.targets`, a solution's `before.` and `after.` targets, a project's `.user` file and the `.props` and `.targets` directly under `obj` or named like `App.csproj.x.targets` anywhere, a `.slnf` solution filter, `go.work`, `pytest.ini`, `pytest.toml` and their dotted forms, `tox.ini`), files with unsaved editor changes, and reads/searches outside the workspace, docs folders, skills folders, attached paths, or `solder:help`. A folder moved or copied so it becomes `node_modules` asks when it holds a `.bin`; one that becomes `obj` asks when it holds a `.props` or `.targets` file.
- **Network shares (`\\server\share`):** Only opened inside the workspace or configured docs/skills folders (compared as written) so fabricated paths cannot leak Windows credentials. A link in the workspace whose target is a network share is refused the same way.

### Project commands

Solder asks to start one program in the chat's working folder or a subfolder. Approve only programs and scripts you trust. They use the saved files on disk. Save your changes before testing. Each request can include up to 64 single-line arguments totaling 4,000 characters including spaces between them. Use ordinary spaces. Tabs, control characters and invisible formatting marks are refused. Solder passes arguments directly to the program without expanding pipelines, wildcards or variables.

- **Finding a program.** A name such as `python` uses local search-path entries outside the workspace and scratch folders. A relative program path must resolve inside the working folder. For a virtual environment whose interpreter links outside the project, give the full path to the environment's interpreter, such as `/home/user/project/.venv/bin/python`. On Windows a local copy such as `./.venv/Scripts/python.exe` also works. If Solder cannot verify a Windows app execution alias, use the installed executable.
- **Launchers.** For PowerShell scripts, use `powershell.exe` or an installed `pwsh` with `-File`. For `npm` and `npx` Solder can invoke the installed command-line script directly with Node.js. Other Windows batch launchers, `cmd` and common elevation tools are unsupported.
- **Permissions.** The card offers repeats for recognized commands such as `node verify.cjs`, `python verify.py`, `pwsh -File check.ps1` and some package checks. Solder compares the program, arguments, folder, explicitly named files and relevant project manifests. Imports, discovered tests and installed packages can change. A repeat exception applies only to the selected chat, even if its sidebar is hidden. A request in another chat needs its own approval.
- **Switching chats.** You can switch chats after clicking **Run command**. If a file operation holds the folder, the approved command waits and Solder checks its inputs again before launch. Automatic repeats require the chat to be selected at launch. Sending another instruction withdraws a pending card or cancels a folder wait. Once a program starts, use **Stop** to request termination. Independent processes may outlive it.
- **Runtime.** Programs receive a limited environment and no interactive input. Terminal aliases, activated environments and custom variables may be missing. Use the terminal for watchers, servers or interactive programs. Solder requests a stop after ten minutes or 2 MiB of combined output.
- **Results.** Solder keeps up to 6,000 characters, including the start and end of long logs. For a nonzero exit it also looks for the first recognizable failure and tries to keep the surrounding lines. Omission markers indicate gaps that may contain other failures. An exit code of zero describes the command's status. Check the output to confirm which tests actually ran.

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

### Project knowledge

In a trusted local workspace, open **⋯ → Project knowledge…**. Save up to 100 decisions and findings per scope, each on one line of up to 2,000 characters. A listed project in the workspace has its own notes. Other chats use a workspace folder. Choose one when several apply.

Optionally link the cursor line in a saved text file in that folder. The link stays local. If the file changes, review the note and relink it or remove the link before sending.

Choose **Attach to this chat…**, review the text and model, then check the other chips. Only **Send** in an idle chat includes the note as inline text. Slash commands, including `/coordinate`, and steering leave it pending in its chat. A changed scope, recipient, note or source can cancel Send. Check the recovered draft and attach the note again.

Notes are stored unencrypted in the local VS Code profile. Keep secrets out. Solder never adds them automatically. Once dispatched, the sent text belongs to chat history and can be resent, summarized or forked, even if the request failed. Forgetting a note leaves those copies intact. Deleting a chat leaves the saved note intact.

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
- **Prompt caching (`solder.promptCaching`: `auto` | `on` | `off`):** When active, Tool-lane chats keep the prompt prefix strictly byte-for-byte append-only until compaction (pinning system prompt and tool definitions per compaction epoch), automatically defaulting auto-compaction to **225,000 tokens** (vs **100,000** uncached) and max rounds to **50** (vs **30** uncached).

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
| `/settings [tab]` | Open Settings (`connection`, `docs`, `skills`, `rules`, `advanced`) |
| `/projects` | Open the Projects view |
| `/tokens` | Show detailed token breakdown for the current chat |
| `/pet [name\|corner\|on\|off]` | Toggle or pick the desk pet (`bit`, `mote`, `pippin`, `bloop`, `spark`, `pip`) |
| `/help` | Open Solder's Guide (`README.md`) |

## MCP servers (HTTP)

- **Settings → MCP** holds up to 32 servers (`solder.mcpServers`: id, name, url, and auth `none`, `bearer` or `oauth` with issuer, clientId and scope), **Allowed public addresses** (`solder.mcpAllowedPublicAddresses`, networks with a prefix, one per line or comma separated) and **Plain HTTP on this PC** (`solder.mcpAllowLoopback`, off by default). Nothing secret is saved: a bearer token is typed at each Connect, and sign-in tokens come from the browser sign-in; both are held in memory until Disconnect or the window closes.
- **Sign in with browser** (OAuth for a public desktop app, as Alloy does it). Connect asks the server without a token for its challenge, reads its protected-resource metadata at its own origin (which must name the server and the configured issuer), then the issuer's OAuth or OpenID metadata (its own issuer, S256 PKCE, endpoints on the issuer's origin). With no client ID it registers Solder at the issuer's registration endpoint: the app's public client ID and callback port are saved with the server as `registration`, bound to its address, sign-in and scopes, and the intent is saved before the request, so after an uncertain answer Connect asks you to check with your provider instead of registering again. The browser opens through VS Code; the answer comes back to `http://127.0.0.1:<port>/callback` (the saved port first, another if it's taken), its state and issuer checked, and the code is exchanged with S256 PKCE and the server as the resource. Connect has 45 seconds after its address check (45 of its own), and the browser up to 180 more, by the clock; a call's check, any renewal included, shares that call's 90 seconds. Issuer requests use the same address rules and connection as the server, and the issuer may be plain HTTP only on this PC with plain HTTP allowed. Tokens about to expire are renewed with the issuer's refresh token, when it gave one, at the check before a call; that call isn't sent (the model has to ask again) and the server's other approved calls are withdrawn. A renewal without a usable answer, an expired sign-in or a 401 drops the session (Settings: **Reconnect**); a 401 after the call was handed over leaves its outcome unknown.
- Address rules: HTTPS to a name or an address; plain HTTP only to `127.0.0.1`, `localhost` or `[::1]`, and only when allowed. Every address a name resolves to must be internal (10/8, 172.16/12, 192.168/16, fc00::/7) or a public address in the list. Link-local, shared, documentation, multicast, cloud-metadata and loopback answers are refused. Connect offers to add a public address it finds. Solder connects directly to the address it checked, never through VS Code's proxy, and refuses redirects and compressed answers. Removing or changing an Allowed public address disconnects servers (adding one doesn't), and turning plain HTTP off disconnects those on this PC.
- MCP is on in a trusted, local Windows window with changes on. It is off with the policy `AllowMcp=0`, or where VS Code's policies (`ChatMCP`, `ChatAllowManagedMcpServersOnly`, `ChatAllowedMcpServers`, `ChatDeniedMcpServers`) or its `chat.mcp.access` setting turn MCP off or restrict its servers.
- A connected server serves the window's Tool chats that can make changes (not helper tasks). A session the server rejects (the token, or a lost or changed session ID) or whose tool list changes is dropped, and Settings offers **Reconnect**. `mcp_tools` lists the connected servers, searches their tools or gives one schema. `mcp_call` asks for one call, with a **Run once** / **Skip** card every time (the arguments in full, with their length); Skip closes MCP calls for the task. A result is framed by a random end line and clipped at 16,000 characters. One that echoes a token or the session ID is withheld (a value under 4 characters counts only as a quoted JSON string).

## Group Policy & Intune (Windows)

- Administrators enforce settings under `HKLM\SOFTWARE\Policies\Gremnar\Solder` (computer policy wins) or `HKCU\SOFTWARE\Policies\Gremnar\Solder` using the ADMX/ADML templates shipped with releases.
- Enforced values appear locked in Settings ("Set by your organization"). If policy cannot be read, Solder fails closed and refuses to connect.
- Keys include `Endpoint`, `Model`, `ModelFilter`, `AssistModels`, `ToolModels`, `AssistSessionBlock`, `ModelNames`, `Effort`, `ReadOnly`, `AllowTestRuns`, `AllowRun`, `AllowMcp`, `NotifyWhenAway`, `AutoPreview`, `PromptCaching`, `CompactAtTokens`, `MaxRounds`, `AssistMaxRounds`, `AssistCarryTokens`, `DocsFolders`, `AllowUserDocsFolders`, `DocsSearch`, `EmbeddingModel`, `EmbeddingsCache`, `EmbedDailyBudget`, `EmbedTokensPerMinute`, `SkillsFolders`, `AllowUserSkills`, `Rules`, `OrgRules`, `InstructionFiles`, `StorageLimitGB`, `ScratchFolder`, and `FeedbackAddress`.
