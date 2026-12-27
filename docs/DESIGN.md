# Solder: design

Solder is a **lean coding agent in a VS Code side panel**. It talks to an OpenAI-compatible Chat Completions endpoint, with tool calling (Tool models) or without it (Assist models): a corporate gateway, a local server, anything that speaks the format. It is meant for technical users who live in VS Code and want an agent beside the editor that does focused work with as few tokens as possible.

It's the sibling of **Alloy**, a general Windows assistant. Solder keeps Alloy's engine lessons and leaves out everything VS Code already does.

## What it is, and what it isn't

| Solder does | Solder leaves out (VS Code or Alloy covers it) |
|---|---|
| A chat panel in the side bar, with streaming answers | A file tree, file previews and an editor: VS Code has them |
| Workspace tools, approved project commands, optional Node tests, parallel workers | OneNote, reminders, Excel, the Brain, web fetch |
| Edits you can review in VS Code's diff and undo per step | General-assistant chat and automatic mining of chat archives |
| Follows `AGENTS.md`, user rules and Markdown skills. Personal project notes require explicit attachment and Send. | Skills with scripts and automatic recall of private notes |
| Approval for outside edits and each execution unless the user permits exact repeats | Unattended terminal input and interactive sessions |
| Token meter, allowance left, compaction | Telemetry, accounts, sign-in |

## Hard rules

1. **No npm packages**, not even dev dependencies. Plain JavaScript with `// @ts-check` and JSDoc types: VS Code type-checks it with nothing installed. Runtime code uses Node built-ins and the `vscode` API only. The `.vsix` is built by our own script.
2. **Nothing deployment-specific in the repo.** No company names, gateway addresses, share paths, model names, keys or logs. Deployment settings go in the user's VS Code settings, or in org policy.
3. **Only the configured endpoint is contacted.** No telemetry, no update checks, no CDN fonts, no GitHub. It must work behind a proxy that blocks everything else.
4. **No dependency on Copilot or GitHub.** The panel is Solder's own webview.
5. **Reliability over breadth.** If a feature can't be made extremely reliable, it doesn't ship.
6. **Every model-facing word is deliberate.** The system prompt and tool texts live in one file (`src/prompt.js`), and a test pins them.

## Architecture

```text
VS Code extension host (Node)
├─ src/extension.js     activate(): commands, status bar, the panel provider
├─ src/panel.js         WebviewViewProvider: posts engine events to the webview, takes its messages
├─ src/engine.js        the tool loop (no `vscode` import: tested under plain node)
├─ src/gateway.js       the HTTP client (done, tested)
├─ src/prompt.js        system prompt, tool definitions, every fixed text the model sees
├─ src/store.js         chats saved as JSON per workspace
├─ src/tools.js         the tools, on the vscode API (the Host the engine calls)
├─ src/test-runner.js   test selection, command identity, permission lifetime, process and results
├─ src/command-runner.js   project programs, arguments, execution plans and output limits
└─ media/               panel.html / panel.css / panel.js: plain DOM, strict CSP, no frameworks; pet.js: the pet (/pet)
```

- **The engine is separate from VS Code.**
  - `engine.js` takes a `Host` interface: `systemPrompt`, `runTool`, `needsApproval`, `save`.
  - It emits events: `delta`, `thinking`, `message`, `running`, `approval`, `usage`, `retrying`, `compacting`, `done`, `stopped`, `error`.
  - Tests drive it with a fake host and a fake gateway.
- **The panel is a client of engine state.** The webview holds no truth: it renders what the extension posts, and it can be rebuilt from the saved chat at any time. VS Code's Agent Host Protocol uses the same split, which keeps a later AHP adapter possible (see [below](#vs-codes-agent-host-protocol-ahp)).
- **Placement.** Contribute a view container to the activity bar. Users can drag it to the secondary side bar, where it stays, and the README says how.

## The tools

| Tool | Arguments | Built on | Approval |
|---|---|---|---|
| `read_file` | path, start_line?, end_line? | `workspace.openTextDocument` (it sees **unsaved** edits), with line numbers. 2,000 lines or 30k characters at most per read. Word, Excel and PowerPoint files are read as the docs index converts them, so their line numbers match the docs search | none |
| `symbols` | path, name?, find?, line? | With only a path, the outline from `vscode.executeDocumentSymbolProvider`: classes, functions and methods, nested, with line ranges (400 entries at most; a cold language server gets a few seconds). With a name, `executeDefinitionProvider` (the definition's whole body, from the outline's extent) or `executeReferenceProvider` (one line per use, 100 at most). Solder finds the name's position itself, because models are bad at columns. With no language support, it gives whole-word text matches, labelled as such. (2026-11-26) For a file VS Code has no outline for, Solder makes one from the text (`src/outline.js`: PowerShell, Structured Text and SCL, TwinCAT and other XML exports, batch labels, Python, SQL), labelled as Solder's own, and a name looked up there gets the definition's body from it; a language that never gives an outline is waited for once a window | none |
| `search` | query, path?, regex?, glob?, files_only?, context_lines?, docs? | VS Code's bundled ripgrep (see below), JS fallback. `path` searches one file or folder, approved as read_file is (an attached file or saved paste with no question); `files_only` lists matching files with their counts. With `docs: true`, the user's docs folders instead (see below) | none |
| `find_files` | glob | `workspace.findFiles`, then a bounded asynchronous walk on empty results for shares where editor search misses files. The walk applies `files.exclude` and nested `.gitignore` rules, skips links and checks plain names as files and folders together. | none |
| `changes` | path?, base?, log?, blame?, start_line?, end_line? | `git` started directly: one fixed program, no shell. It uses the path VS Code's git extension found, with `--no-ext-diff --no-textconv`, no pager, no fsmonitor and no optional locks, so a repo's config can't make Solder run other programs. Default: status plus line counts, and the diff against HEAD when it's 12k characters or less (or one file's/folder's diff). With `base`: merge-base diff and commit list against a branch/tag/commit (PR self-review). With `log`: last N commits (1–50). With `blame: true` and `path`: compact line-by-line blame (capped at 200 lines per call). New files are listed, and unsaved editor changes are flagged | none |
| `edit_file` | path, old_text, new_text, replace_all? | one `WorkspaceEdit`, then save. `old_text` must be unique, or with `replace_all` every place it appears is replaced, exactly as written (no forgiving match there: loose matching in many places is how the wrong text gets changed). Keeps the file's line endings. Accepts a match that differs only in trailing whitespace | none (Undo kept); asks as `write_file` does |
| `write_file` | path, content | create or overwrite through `WorkspaceEdit`, then save | none inside the workspace; asks outside it, and for git's and VS Code's own files, a rules file and a project's `.solder` folder |
| `move_item` | from, to, copy? | `workspace.fs.rename` or `copy` (plain file operations, not a rename with import updates, which would change files Undo doesn't cover). `to` that's a folder, or ends with `/`, means into it; missing folders are created; it never overwrites, and refuses a file with unsaved editor changes. After a move it lists up to 20 lines that still mention the old name, so the model fixes them (a note alone was ignored three times in four). Undo moves it back, or removes the copy | asks when anything leaves or enters the workspace, and for the same files as `write_file` |
| `problems` | path? | `languages.getDiagnostics` (errors and warnings, capped) | none |
| `run_tests` | files, scratch? | One direct Node test invocation for up to eight saved test files in one folder | Every run unless the user allowed this exact repeat |
| `run` | command, explanation, cwd?, timeout_seconds? | One workspace command (via PowerShell on Windows) with a short plain-language explanation, optional subdirectory and timeout (5–600s, default 120s) | Ask each time unless remembered in this chat; shows the model's explanation as plain text ("The model says:") when provided; Decline passes optional reason without banning future commands. |

Details that matter:
- **Check the file behind a clean editor.** Compare its decoded text with the editor, allowing for line endings and a byte-order mark. Bind the original bytes to the resolved path and file identity. Read through a checked handle both before and after the versioned edit, including Undo. With a stable nonzero file ID, a timestamp change alone gets one further read on a new handle after 50 ms. Providers returning zero must agree on all metadata and bytes. Ordinary clean workspace edits up to 5 MiB can also compare across the path lock. Approval cards, worker admission, forced Undo and dirty editors keep their strict checks. Never force a reload or repeat a mutation. Keep the backup if the editor changed and call out unsaved edits separately from an uncertain save.
- **After every edit or write, include the file's new problems.** Wait up to about 2 s for `onDidChangeDiagnostics` on that file, then add any new errors to the result: "New problems in app.ts: 42: Cannot find name 'x'". This is the biggest token saver available. The model sees a broken edit at once instead of running a build to find out. (2026-11-26) A reply's edits and writes are checked together, once, after the last of them. A changed file with no tab is checked in a background tab (some languages, TypeScript among them, check only files in a tab), up to 8 a reply; when it had no tab before, its errors are reported as "now", saying some may be older. A code file nothing in VS Code checks says so once a task, so silence isn't taken for "no errors".
- **Ripgrep.** VS Code ships `rg.exe` inside its install. In 1.141 it is at `<appRoot>/node_modules.asar.unpacked/@vscode/ripgrep-universal/bin/win32-x64/rg.exe`; older builds have `@vscode/ripgrep/bin/rg.exe`. Probe both from `vscode.env.appRoot`. If neither exists, or policy blocks it, fall back to a JS search over `findFiles` with size caps. Output: `path:line: text`, at most 200 matches.
- **No plan tool (decided 2026-11-16).** Solder had a `plan` tool (a checklist the model set and ticked off). An A/B on six multi-step scenarios, three runs each on two models, passed 36/36 both ways, but without plans the same work cost 36% and 53% fewer tokens, with about half the requests: the cost was the extra round trips to set and update it. Frontier models keep to a task without one. Old chats' plan calls are left out of what's sent.
- **Paste in terminal & Terminal Bridge (decided 2026-11-17, extended 2026-12-03 and 2026-12-05).** A shell's code block in an answer (powershell, bash, cmd and the like) has **Paste in terminal** beside Copy: the code goes into VS Code's terminal for the user to run. The user presses Enter. Paste drops trailing newlines. Several lines into a terminal VS Code says is PowerShell are typed in as one command (added 2026-11-25), `Invoke-Expression @'…'@` with the code unchanged in a single-quoted here-string (`src/paste.js`, since 2026-12-19; it was `. { … }` before): PowerShell runs each statement as soon as its line ends, so an `if { }` ran before the `else` on the next line arrived and that line failed; in the here-string nothing is code until its closing `'@` line, which goes in without Enter, so it all waits for Enter and runs as a script would, in the user's session (Invoke-Expression runs in the caller's scope, and works in Constrained Language Mode, where a script block made with `[scriptblock]::Create` doesn't). The braces wrapper needed Solder to tell where PowerShell's braces balance, an emulation of its tokenizer that crafted code could fool into closing the wrapper early; the here-string needs no tokenizer. Code with `using` (which must start a script) isn't wrapped, nor is code with a line that would close the here-string early (one starting with a single quote of any spelling PowerShell accepts, then `@`) or a character a PowerShell might take for a line break (CR, U+0085, U+2028, U+2029): those go in as other shells' do, after asking. Anywhere else several lines go through VS Code's own terminal paste, after Solder asks, since some shells run each line as it arrives. Through VS Code's Terminal Shell Integration (`onDidStartTerminalShellExecution` / `onDidEndTerminalShellExecution`, `src/terminal.js`), when a pasted command finishes or any command exits non-zero, Solder cleans ANSI/OSC escapes, truncates large logs while extracting high-signal failure blocks from the omitted middle (widened to 24k chars when prompt caching is active), and auto-attaches a removable Terminal chip above the composer (replacing any prior auto-captured chip) with one-click **Fix** and **Explain** buttons on failed runs. A `>_` terminal button beside the paperclip grabs either the active terminal selection (working even when shell integration is blocked or unavailable) or the last captured command, and `Copy diagnostics` reports shell-integration availability. The terminal right-click menu also offers **Fix terminal error**, **Explain terminal output**, and **Add terminal output to chat**. Within the organization's AI policy, approved by the user.
- **Native tools first.** Read, search, inspect symbols, check diagnostics, look at Git changes and modify files through Solder's tools. Use the narrow Node.js runner for tests it supports. The `run` tool covers project checks and programs that need a process. Existing test approvals never authorize project commands.

### Project execution

Project commands need no setting (decided 2026-12-18, replacing the `solder.enableRun` opt-in of 0.8.0 and 0.8.1). Every eligible request offers `run`: the interactive, writable Tool parent in a trusted local workspace, while policy allows it. Being offered is not permission: each new command waits on its approval card unless remembered in that chat. `AllowRun=0` disables general commands independently; `AllowTestRuns=0`, malformed execution policies, or unreadable policies fail closed. Command and test tools are attached outside the saved base prefix so the cached prefix holds across `/plan`, review, note, inspection, coordinated, and decline turns. Declining a `run` card declines only that command, returns any optional user reason to the model, and skips remaining calls in that same reply without banning later adjusted commands.

`src/command-runner.js` validates `{ command, explanation?, cwd?, timeout_seconds? }`, resolves `cwd` inside the selected working folder or an open workspace root, rejects external network paths and links, and runs the command non-interactively via PowerShell on Windows (preferring `pwsh.exe`, falling back to `powershell.exe`, with UTF-8 output and `$host.SetShouldExit` exit-code propagation that preserves formatted output) while keeping the user's real environment. `explanation` is required in the model-facing `run` tool schema (same call, no extra turn) and stays optional during local validation so legacy calls keep working; when present, it is normalized to bounded plain text (stripping control/BiDi characters, no HTML/Markdown) and displayed on that command's approval card as **The model says:** above the working folder and literal command, and on the compact command step alongside its live/final status and actual execution time (excluding approval and folder-lock waits), falling back to the command label when absent or blank. Every `run` command can be remembered per chat by normalized `(command, resolved cwd)` (excluding `explanation`) until reload, **Forget**, or trust/mode/policy change. The card shows the launch folder, preserving mapped drives. Under the folder lock, Solder rechecks the logical, resolved and launch paths so a swapped junction cannot redirect launch.

The command holds its folder and real path in the window's path lock so overlapping edits and commands serialize while sibling folders proceed. Stop or timeout requests termination of the Windows process tree (`taskkill /T /F /PID`) or POSIX process group, and notes honestly if a detached background process may still be running after the shell exits. Single `run` calls keep up to 24,000 characters of output (2 MiB raw capture limit, preserving start, first failure line, and tail); multiple `run` calls in one reply share the reply batch budget while keeping exit status. Commands execute with user privileges and can have effects outside the working folder and Undo.

### Test execution

The tool is off until a user configures an absolute Node.js path in machine settings. Only a writable, interactive Tool parent in a trusted local workspace may request tests. `/direct` remains eligible. Workers, Assist, read-only tasks, coordinated work, notes and inspections have no test authority. One call must stand alone, after any edits. A decline closes testing through Resume. New instructions take precedence over a pending approval.

The approval card shows the folder, executable and arguments. Check the route, model, chat revision, policy, runtime, test contents and dirty buffers again under the folder lock before starting. A remembered command can skip a card only in its own selected chat, including when the sidebar is collapsed. Its key includes the folder and runtime identities, recipient and exact arguments. The content stamp covers the named tests. It intentionally leaves imported source free to change between a failing check and its rerun. Keep these exceptions in memory only. Forget revokes them for that chat. Record the displayed command and folder locally on the step with a unique ID, even when the provider reuses a call ID.

The process inherits no terminal input or dependency search path. It uses the built-in test runner in one process with a read grant for the selected folder, a 30-second per-test timeout and a 60-second overall limit. Stop targets that process. Combined output over 512 KiB interrupts the check. Require complete, consistent TAP counts, a successful exit, at least one passing test and no unexpected failures or cancellations for a verified pass. Separate skips, expected TODOs and file-only loads. Bound unsuccessful output to 4,800 characters around the first unexpected failure and label it untrusted. Only trusted code belongs here. The process can have effects outside Undo.

### Workspace context and history

- **Docs search** (`src/docs.js`, ported from Alloy's docsearch).
  - **Where:** the user's `solder.docsFolders`, a per-user setting, are indexed in a local SQLite FTS5 index: `node:sqlite`, which VS Code's runtime ships, with porter stemming and BM25 ranking.
  - **How files are split:** into sections of about 1,400 characters, each located by its lines and the heading above it. A file is read again only when its time or size changes.
  - **What's read:**
    - any plain text in UTF-8 or UTF-16 with a BOM, skipping files with a NUL byte;
    - `.docx`, `.xlsx` and `.pptx`, which are zips of XML, read with `node:zlib`.
  - **What's not:** PDFs, images and the old binary Office formats.
  - **Indexing:** in the background, 15 s after start and when the folders change, yielding between files. Before a search, a catch-up of up to 4 s runs if a folder hasn't been walked for 2 minutes.
  - **Failing to read isn't "empty", and failing to list isn't "deleted"** (2026-11-22). A file that can't be read (open in another program, a share that dropped) keeps its passages, its vectors and its old stamp, so it's read again next time. A folder that wouldn't list, a file that wouldn't stat, or the docs folder itself not answering: nothing known under it is forgotten. Only what a walk could look at and didn't find is taken as gone. Otherwise one bad moment on a network share cost passages that had been paid to embed.
  - **What the model gets:** results are the 10 best passages, with path, lines, heading and a bracketed excerpt. The model then reads the lines it needs with `read_file`.
  - **Restraint:** Alloy's "loose matches" note when the best hits share a third or fewer of the query's words, and a "try once with other words, else carry on" note when nothing matches.
  - **The system prompt:** it lists the folders and the user's one-line description of each.
- **Skills** (`src/skills.js`, decided 2026-11-09). Alloy's skills, without their tools.
  - **What one is:** a `.md` file directly in a skills folder, named after the skill, whose first line is `When to use: …`. A front-matter `description:` (Claude's and Codex's `SKILL.md`) is read too, never written. No folder skills: they exist to ship scripts, and Solder runs nothing.
  - **How the model gets them:** both lanes' prompts list each skill (name, file, when; up to 50) and, when the user has a folder of their own, where to save a new one (offered rarely, saved only when they agree). There's no `read_skill` or `create_skill`: the model reads a skill with `read_file` and saves one with `write_file`, which asks, as the folder is outside the workspace.
  - **The read:** a file that's a skill comes back whole (any range ignored, no line numbers, up to 20,000 characters) as `keep`, so cutting old results leaves it in the chat (Alloy's lesson: a skill read must stay whole). If the chat already holds that text since the last compaction, a short "already read" goes back instead.
  - **Folders:** `solder.skillsFolders` (per user, scope `machine`), and the `SkillsFolders` and `AllowUserSkills` policies, as for docs. Skills folders are read without asking, like docs folders, and a network path is opened inside a docs or skills folder that's set up (compared as written).
  - **Making one:** **New skill…** (Settings, and the `solder.newSkill` command) asks the name and when to use it, then opens the file. With no folder of the user's yet, it makes `~/.solder/skills` and adds it to the setting, so the first skill needs no folder picking. The prompt says where to save a skill only once the user has a folder: someone who never uses skills pays no tokens for them.
  - **/skill:** sends a fixed message (`SKILL` in prompt.js) asking the model to save how the chat's task was done, or a skill for what follows the command; it makes the default folder first, so the prompt says where to save. Alone in a new chat it runs New skill… instead.
  - **Live tests:** `skill-follow`, `skill-plan`, `skill-save`, `skill-unneeded`, `skill-command` (a task, then /skill's message) and `skill-about` in `live/scenarios.js`, on two models and both lanes.
- **Settings in tabs** (`renderSettings` in `media/panel.js`). Connection, Docs, Skills, Rules and Advanced: one tab is drawn at a time, the tab bar is sticky in the scrolling area, and Done lives in the top bar so it never scrolls away. The open tab is the panel's own state (it reopens where you left it); `/settings <tab>` opens at one. A dot on a tab marks something to look at. Tab-list keys: the arrows, Home and End.
- **Where the tokens went** (`breakdown`, `attribute` and `tokenReport` in `engine.js`). Each Tool-lane request's prompt tokens are shared out by what the request was made of (results, system prompt, tool definitions, signatures, stand-ins, kept text and so on, by their share of its characters) and added to `chat.usage.by`, so re-sending shows up as it's paid. Copy diagnostics prints those totals, the next request as it stands, and reads that repeated lines still whole in the chat. Numbers only, as the rest of the log.
- **Undo.** Before the first change a step makes to a file, keep its text (in memory and in `globalStorageUri/backups`). The step's **Undo** restores it. **Review** opens `vscode.diff(backup, current)`. VS Code's own Ctrl+Z also works, because edits go through the editor.
- **Paths.** Everything resolves against the workspace folder. Writes outside it ask first. Reads outside it are allowed but shown in the step line.

## Delegated work

The initiating message carries the `/direct` flag. The engine omits the delegation rule and schema for that task and checks admission again before launching a worker. The cache tracks the same capability, so switching it can replace a pinned prefix. Resume follows the initiating message. The next ordinary task gets its own decision.

Saved prefixes that offered delegation before this rule carry the earlier instructions. Both the usage preview and the engine invalidate those prefixes once. A replacement includes a worker rule revision so subsequent requests can keep it. The first replacement can cost a cache miss. If the old prefix omitted workers and the task still excludes them, no migration is needed.

Automatic admission waits for earlier results before launching a group. A fresh group needs two or more distinct adjacent jobs of the same kind. A verified returning worker can run by itself. Compare the trimmed task and, for editors, the resolved set of owned paths. Two different verified scouts can answer the same follow-up from different histories. Refuse duplicates, including a fresh copy of a returning job or two calls to one worker in a reply. Keep the group direct if one editor could change another's saved evidence. Reserve space for a solo report or both initial reports, including ignored fields and intervening refusals. Recheck scopes during scheduling and preserve the child permission checks.

A failed direct edit blocks overlapping editors in the same reply. A failed, incomplete or deferred editor blocks later changes in its scope. Compare both logical and resolved paths separately from permission to edit. Preserve the original approval reason and keep unrelated work eligible. Before a move or removal within a completed assignment, check for a saved change at the source. A report or an edit to a different file is insufficient. On deferral, protect both move endpoints or the removal path from later changes in the reply. A folder target can defer changes below it until the next reply. These checks do not infer dependencies between unrelated files.

Tool and Assist recognize common normal stop and length-limit spellings. An incomplete reply cannot start new workers or apply changes. After a dropped Assist stream, complete reads can run, and their results identify skipped changes. A later complete reply can request them again. A queued message also prevents workers waiting for a slot from starting.

A completed scout is redundant in the next consecutive scouting batch unless it reported partial results. The comparison resets after a different batch, steering, a new run or Resume. An invalid or redundant proposal with no eligible group closes execution for that task. A cut-off proposal or a group without room for its results can be retried. If earlier reports fill the batch, two or more remaining jobs can retry together. A lone fresh job gets direct-work guidance. A returning worker can retry alone. A full batch still gives the specific refusal for an invalid assignment. A group skipped because of steering, an earlier declined approval or a temporary permission change leaves later proposals eligible.

An automatic refusal can preserve a reusable prefix, including its tool list. A rebuild on a closed task omits workers. When compaction changes eligibility, fetch the instructions again so they match the tool list. Within a cache epoch, a rule update retains the compaction threshold. The engine still denies workers on that task, including after Resume. If the model responds only with unavailable worker calls three times in a row, Solder removes even the cached tool for the rest of the task. A fourth such reply stops the run with a resumable explanation. The same limit applies when settings or policy disable delegation. Direct tool calls, steering and Resume reset the counter. These checks use no classifier call. They cannot detect different descriptions of the same job. Explicit coordination uses the separate plan checks below.

Solder asks the main model to batch its own reads at each step when files answer the same question. The same check across separate file chains stays direct by default. Different conclusions that require independent multi-step investigations can use parallel scouts before the parent reads the files. The model can also honor an explicit request for workers. The prompt also reserves edit workers for substantial independent changes. The model can launch eligible jobs immediately and chooses whether to do so. File counts alone never require workers. Workers get a separate conversation and cannot delegate again. Their tool inputs can receive provider cache hits during that conversation. The parent counts worker usage separately from its own context size and cache display. A read scout uses the allowed Assist twin or another allowed Assist model when available. Without one it runs on Tool, which may incur a charge. A failed Assist request stays on Assist. Edit workers always use Tool and own explicit paths. Both the directory entry and its resolved target must be inside the same grant. An action needing approval goes back to the parent.

Each window admits up to four Assist and three Tool workers in FIFO order, separate from the chat limit. The four-minute deadline includes queue time. A worker with a minute or less remaining at admission gives the slot back without starting. Scouts have 12 rounds and editors 18. A round can contain multiple calls. Each Tool worker checks an estimated 250,000 cumulative prompt tokens before sending and reconciles estimates with reported use. The guard follows a worker through repeated calls in one parent task, including Resume. A new user task resets it. Several workers can exceed that amount together. The parent reserves room for each 14,000-character report and counts child usage without increasing its own context gauge.

The parent records each committed change as it arrives and settles calls in request order. A failed checkpoint stops further work and the parent drains operations already dispatched. A second window keeps a live batch intact when saving metadata. After a host exits, unaccounted calls have unknown outcomes. Inspect their files before continuing. Undo rechecks the original resolved targets and stops on unexpected changes. Shared backups remain subject to the storage limit. A stale clean editor must catch up or be reloaded by the user before a write.

The report separates the worker's own conclusions from observed tool returns. Up to 24 observations fit within 4,000 characters. Failed and partial calls take priority, with an omission count when rows do not fit. A partial range shows what came back, without claiming comprehension or complete coverage.

### Returning to an earlier worker

An automatic Tool worker that completes with verifiable local files can keep its private conversation for a follow-up. `WorkerThreads` holds at most six per chat and 24 per window, evicting the oldest completed workers and dropping each after two idle hours. A new window, fork or extension restart has no copy. The parent chat keeps the normal assignment, report, opaque worker ID, file changes and usage. The private transcript, saved file versions and live list stay in memory. A receipt alone grants no access.

- Worker rule 4 asks the model to reassess each task. One round of reads followed by one round of edits is a reason to stay direct, even on a worker’s earlier files. Reconstructing a separate investigation can justify a return. Parallel requests apply to the requested passes. Keep exact targets, inputs and constraints in assignments because workers lack the parent chat. These are instructions to the model. The engine enforces admission and scope without trying to predict costs. An older saved prefix that includes the delegation tool refreshes once.
- Give the parent a compact list of eligible IDs, roles, tasks, prior files and edit boundaries. The parent can use `delegate` with `resume` and a new instruction. New jobs omit the ID. No extra classifier call or confirmation is required. The engine still enforces user and organization settings, read-only tasks, the worker pool and file approvals.
- In a cached chat, keep earlier lists in the outbound prefix only when their turns, route and every listed ID still match. Avoid repeating an unchanged list. Bound saved lists to 16,000 characters on an active route. Once full, reuse the most recent verified map if it covers every eligible worker. Its examples can then be older. The newer assignments and results still appear after the map. If new workers join, discard the newest saved lists first to make room for an updated map. Count them when deciding whether to compact and verify the remaining receipts again after compaction. Summaries and saved user text omit those lists. A refusal on a warm prefix can preserve a previously displayed list while execution stays closed. Recheck the list after an eviction or file change. When no workers remain, keep a single generic notice after the last receipt. A lost list, a changed permission, a removed query or a list that no longer fits the limit can cost a cache hit.
- Match the parent chat, original recipient and connection instance, workspace roots and folder, project, scratch directory, instructions and available skills. Each worker keeps a running digest of its assignment call IDs. Match it to all its successful receipts in the parent history. Removing even the first assignment, compacting past it or undoing a change retires the conversation. After a saved Edit or Delete, prune the affected histories. Unrelated workers keep their own receipts. Recheck on admission, after queueing, at request dispatch and before edits. Consume the old entry exactly once. A successful continuation can keep the same ID with a new receipt. A failed one cannot replay the old history.
- Read workers stay read-only. Each editor supplies an explicit grant within a single original logical and resolved pair for each requested path. The system prompt keeps the original ceiling for cache reuse. The new task and file guards apply the current grant. A resumed worker can make fresh reads. Its roster is evidence of prior work and can include partial reads.
- Match content and file identity for saved local reads and writes, including applicable folder rules. Limit retained context to 160,000 serialized characters, 24 files, 512 KiB per file with rules and 2 MiB total. A workspace query can lead to a tracked file, but Solder removes raw query results before reuse. A query alone, external evidence, a move, an incomplete job or a failed check can leave no reusable worker. A successful edit that exceeds a retention limit still belongs to Review and Undo.
- Check the binding live for eligible workers of this chat. Within one check the project metadata supplies the skill switches, the scoped tools list skills and the workspace supplies root instructions. No instruction or permission snapshot is reused on the next check.
- `/direct`, explicit coordination, personal notes and visual inspection exclude worker history, including during Resume. Assist workers start fresh. Solder never copies a prior write grant or old changes into the new task's Undo record.
- Count only newly incurred usage after reopening a worker, including paid summaries. A worker shares its 250,000 input token guard across assignments in one parent task. The guard uses the last worker receipt in that task so deleting an older turn cannot transfer its balance. Leave estimated room for the next call when choosing a summary. Copy diagnostics reports worker calls, resumptions, input and cache counts separately from the main conversation. They are a breakdown of the total. Provider discounts depend on the actual requests and endpoint.

### Coordinating edits on request

`/coordinate <task>` works on a writable Tool turn without images. The normal chat, system prefix, tool schemas and delegation threshold stay unchanged. The parent may propose one edit-only batch with 2–3 workers, 4–12 explicitly named files, no duplicate or nested logical or resolved scopes, and a shared contract and acceptance check in the accompanying reply. Solder checks their presence. The parent must judge their meaning. The panel and engine check a 6,000-character encoded limit on the request and shared context before any model request. Automatic Undo notices, the working folder reminder and scratch details stay with the parent. This reserves space for the contract and all assignments within a 10,000-character plan. A refused batch costs no worker calls. The first proposal consumes the grant. Two refused proposals stop the turn. A committed direct edit or delivered steering note closes the opportunity to start a group. A stored turn records the restriction so Resume stays direct. Permission to run the group lives only in the original run.

Active turns and their children share the starting workspace roots and working folder. A folder selection affects the next turn. Changed or missing roots and working folders invalidate the run. Coordinated editors get exact logical and resolved file pairs. They cannot write descendants, use multiply linked files or move or copy directories. Ordinary delegation still supports folder scopes. Recheck eligibility on queue admission, under the lock, before commit and again before saving an open document. The client checks the live route before each transport attempt, including after cooldown and retry waits. These gates cannot retract an operation already handed to an editor, filesystem provider or gateway.

The parent writes `Contract:` followed by the agreement and `Check:` or `Checks:` followed by the acceptance condition. The agreement can contain “must” anywhere. When a check label is absent, an inline “must” clause can supply the condition. An empty labelled check always fails. The trimmed agreement needs at least ten characters and the condition at least five.

Only `--review` allows a fresh check on the parent Tool model and slot. It sees workspace instructions and rules, the plan, observed outcomes and bounded before/after excerpts from successful saves. It gets no docs or skills catalog, chat history, worker prose, tools, session or recovery loop. One gateway invocation, including normal gateway backoff, has a 90-second deadline and a 60,000-character serialized message limit. Reported usage goes into delegated Tool spend. An interrupted stream can lack usage. Reserve 9,000 characters beyond the ordinary reports for gaps and the reply, clipped at 4,000 characters. Only a requested review with usable evidence can save an outstanding status before asking. A failed or interrupted review never funds another attempt. Samples are transient. The reviewer's prose is saved in the last worker result and can repeat code. Normal chat arguments and Undo backups still retain text.

The reviewer starts a report with `FINDINGS` or `INCOMPLETE`. A clean verdict requires complete evidence and a complete, tool-free reply consisting entirely of uppercase `CLEAR`. The parser tolerates a Markdown heading, a `Verdict:` label, bold around the label or word, and a final period. Additional lines or prose disqualify a clean verdict. The parent still receives ambiguous or adverse prose from a completed reply.

The scope of the check is the batch at save time. For each of up to 12 targets, a continuous chain of saves keeps the first observed input and last observed output. Keep at most 500,000 characters per pair and 1,000,000 in all. Each sample covers the changed span with two lines of context where possible (700 characters before, 1,500 after). Long spans show both ends and mark clipping. A move invalidates both names. Copies invalidate the destination. Changes without observed saved text, signed text, broken chains, missing targets, size limits, partial results and clips leave gaps. A successful save that differs from the expected edit is shown as uncertain because formatting and a concurrent save can look alike. The review cannot verify subsequent edits, behavior at runtime or files outside those excerpts. The parent reconciles the result and can repair directly.

## Context the model gets

- **System prompt:** a short set of rules (draft below), then:
  1. **`AGENTS.md`** at the workspace root, if there is one. When a task touches files in a subfolder that has its own `AGENTS.md`, that file is added to the result of the first read in that folder ("This folder's AGENTS.md says: …"). This follows the agents.md convention: the nearest file wins. (2026-11-26) A search or symbols result that names files there brings it too (two rules files a result at most), and a change in a folder whose rules the chat hasn't been given isn't made: the result holds the rules and asks for the change again, following them. That covers a model that finds code by search and edits without reading, or writes a new file in a folder.
  2. **The user's rules:** the `solder.rules` setting, a few plain lines. It can be set by org policy.
  3. **The workspace:** its folder and the OS.

  It stays the same from request to request: no time and no file listing.
- **Each user message** starts with `(date, time)`. Then come any context chips the user kept: the **selection** (file and lines plus the text), the **active file** (path only; the model reads it if it needs to), and **problems** (the current errors in the active file).
- **Instruction files.** The `solder.instructionFiles` setting defaults to `["AGENTS.md"]`. Users can add `CLAUDE.md`, `.github/copilot-instructions.md` and so on.

### System prompt

The base `RULES` in `src/prompt.js` leave commands to the user. When tests are available, `testPrefix` replaces only that sentence on the outgoing request and appends the tool. The stored base prefix stays unchanged. Diagnostics and compaction use the same eligibility check. Switching test availability can lose provider cache reuse: a change of policy, trust or test program, or the chat moving folder. Cache diagnostics treat such a switch as a deliberate tool change. Entering a read-only task (a `/plan` or review, a note or an inspection) or declining a run does not switch it, because the tools stay listed and a call on such a task is refused.

## The panel

- **Transcript**
  - Your messages and the model's answers, with Markdown rendered by our own small, safe renderer: an escape-first port of Alloy's. No `innerHTML` of model text without escaping.
  - **Step lines:** one per call, with an icon, a summary and the time. Click one to expand its output. Edits get **Review** and **Undo**.
  - **Approval cards** (removing anything; a change outside the workspace, to a file with unsaved changes, to git's and VS Code's own files, or to a rules file or a project's `.solder` folder; a read outside the workspace and docs folders) show the file and a preview, with Allow and Decline, and an optional note sent back to the model.
- **Composer**
  - A text box. Enter sends; Shift+Enter adds a new line.
  - Context chips: selection, active file and problems, each removable.
  - The **model picker** and **effort picker** (Low / Medium / High / XHigh; collapses to the chosen word and opens on hover) beside **Send**.
  - Typing while the model works queues a **steer** that pauses unstarted calls, lookahead reads and new approval cards in the current reply (letting already-started work settle with its Undo record) and goes with the next result. A steer that never goes (Stop, a failure, taken back, or refused when it would go as a message of its own) returns once to its own chat's composer, ahead of anything typed since. It is acknowledged by the webview, and a new webview receives it again until then. Its attachments that can still be opened come back, and its selection returns as a paste. Solder names what it couldn't keep and never resends it. Nothing is restored into another chat or kept after the chat is deleted.
  - **Stop** ends the reply. **Resume** continues after a failure from the last finished step.
- **Status bar:** this chat's tokens and the allowance left (`2.1M left · resets 4h`). The tooltip breaks it down per answer.
- **Chats:** a list per workspace (new, rename, delete), saved as JSON in Solder's global storage, one file a chat (`src/store.js`).
  - **Each window keeps its own copy of a chat** (decided 2026-11-22, updated 2026-12-14). Windows share one file per chat. A window remembers the file stamp, the hash of its contents, the hash of the transcript and the settings it read or wrote. It checks again on focus and when acting on a chat. Saves and deletes share the per-chat file lock and PID-aware stale-lock recovery (never stealing a lock from a live writer PID based on file age alone). A change to the name or its source also triggers a content check if the stamp matches.
  - **Preserving work across windows.** A window that changed only the settings keeps the newer transcript from disk. If both windows added turns, the window saving now keeps its turns under the original chat ID and preserves the other transcript in a copy marked “(from another window)”. A stale copy with no new turns cannot revive a deleted chat. When a rejected draft belongs to a chat deleted elsewhere, its text and ordinary attachments can move to a separate draft. A new inspection needs fresh consent.
  - **Names and usage.** An explicit name takes precedence over an automatic title. A pending title waits for note admission to settle or for a visual inspection to finish. When the store keeps a single transcript, it adds only the other window’s positive usage increments since the shared revision. If writing fails, a retry on the same chat object uses the peer revision already merged, so those increments count once. A refresh from disk before that retry can still discard unsaved local usage if another window has changed the file.
  - **The project list is the same** (`ProjectList`): the file is the list, read again (at most once a second) before it's used and always before it's changed, since being on it is the yes to a project's rules.
- **Projects** (`src/projects.js`, decided 2026-11-18). A project is a folder; chats are grouped by it and share its folder, rules and skills.
  - **The folder is the only source of truth.** `.solder\project.json` holds the name, `.solder\skills\*.md` the project's own skills, and its rules are the instruction files at its root (`AGENTS.md`). Nothing about a project's contents is kept anywhere else, so copying or zipping the folder shares the whole project. Paths inside are relative, so it works wherever it's put.
  - **Solder keeps only a list of project folders** (`projects.json` in global storage), and each chat remembers its project's folder. Chats stay in the profile: they aren't the project's to share.
  - **Opening a slow project.** The panel shows folder names while labels load, including on mapped drives. A separate background reader loads the open project's rules, skills and switches together. Redraws share the current read and ignore late results after a switch. Prompts, permissions and user actions check their own inputs independently of the displayed page.
  - **Being on the list is the yes.** A folder that's already a project (someone else set it up) is offered, never just used: its rules and skills are instructions the model follows, so there's a prompt first, and its skills and switches reach no chat before that. Its page can be read before the yes (read-only: nothing to edit, switch or create; every action on a project still checks the list). One exception, decided 2026-11-25: a rules file at the top of a workspace folder applies to every chat in that workspace, as any workspace's does, so a project opened as the workspace itself has its rules followed before the yes. Workspace Trust is the gate for that, as for the workspace's other files.
  - **The model changes a project's files only after asking** (decided 2026-11-22). A rules file (any folder's) and everything under `.solder` are what later chats are given as instructions, so an edit, write, move or copy there shows an approval card, as a change to `.vscode` does. Otherwise one chat that read a hostile file could rewrite the rules, add a skill or flip a skill switch, and every later chat (and whoever the project is shared with) would follow it with nobody having agreed. A `.code-workspace` file asks too: it holds the same settings and tasks as `.vscode`. What you do yourself on the Projects screen and in Settings isn't asked about.
  - **A project file can't change settings.** `project.json` is read for a name and its skill switches, and nothing else. Approvals, read-only mode, the endpoint and the policy are never a project's to set. When policy sets the skills and users can't add their own, a project's skills aren't offered.
  - **Skill switches travel with the project.** A skill can be off everywhere (the `skillsOff` setting, the user's), and on or off in one project whatever it is elsewhere: those switches are in `project.json` (`skills`: names with true or false), so a shared project brings them. They decide only which skills that project's chats are offered, they apply only once the project is on your list (the trust prompt names them), and the organization's skills have no switch.
  - **Export, not a named folder.** A project's files stay in `.solder`, whatever the project is called: putting the name in the folder's name would make renaming a folder rename, and the name isn't always a legal one. What gets passed around is the export: one zip named after the project (`src/zip.js`), holding its own files or the whole folder. Import is left to Windows: unzip, open the folder, and the trust prompt does the rest. Solder writes zips and never unpacks one into a folder.
  - **Its own screen.** The Projects screen (in the chat's place, as Settings is) lists projects with their chats, and a project's page shows its rules and skills in full. They're read there and edited in the editor, which is better at it; the page only renames the project and makes or deletes files.
- **Theme:** VS Code's own CSS variables (`--vscode-*`), so it matches every theme. No CDN, no web fonts.

`src/export-guard.js` protects both project export modes. A listed project may contain the extension's storage even when the current workspace doesn't. Before walking the project, resolve the global storage, workspace storage and scratch folders. Prune those directories by filesystem identity. Reject projects or ZIP destinations inside them and skip links, including hard-linked files. Check open file identity before reading and revalidate the roots before publishing the ZIP. This protects sent history independently of whether a saved note still exists.

## Static Preview and composer admission

Live Preview can stage selected text. Static Preview renders one saved local HTML or SVG source on an isolated 1024 × 768 canvas with page scripts and network access disabled. A selection adds a removable text chip. Only explicit inspection consent and a matching composer submission authorize the full frame. A writable parent can recheck the same saved file after an edit batch, up to four frames total. The run owns the in-memory image map. Only labels remain in history, and historical estimates account for missing-image text. Ordinary images keep their file-backed behavior.

The composer identifies the source chat, submission and visible Preview chips. The host checks route and policy after waits, including retries. Coordinated editing accepts text selections and excludes images. The shared plan omits parent Undo notices and scratch metadata. A pending personal note remains separate from commands and steering. For an explicit Send combining a note and inspection, the note receipt alone settles the draft. Dispatch moves ownership of the prepared chat to both the run and the inspection. A failed admission retires the spent image grant and preserves the text.

Edit returns text and ordinary attachments to the source chat even across navigation. An acknowledged handoff prevents replay after a webview reload. A short receipt history handles delayed composer outcomes. When the extension host restarts without an outcome, the user must check history before resending a recovered draft.

## Personal project knowledge

Saved decisions and findings belong to the user, like chats. They never become project rules or skills. `src/knowledge.js` keeps them in `knowledge.sqlite` under extension global storage. The database requires Node's built-in SQLite and opens on knowledge actions and checks for enabled memory on eligible sends when the file exists. A single conditional statement checks the previous revision on edit or forget. A revision includes a random component and a content hash. A conflict requires reopening the picker. SQLite secure deletion is enabled, with no guarantee about filesystem snapshots or backups.

The scope key includes the canonical directory, filesystem identity and whether the chat belongs to a project. A replacement folder gets a new scope. Reopening a previously removed project in the same directory restores access to its personal notes. A moved or deleted folder can leave inaccessible rows behind. The window checks the current project list on disk, workspace membership, trust and both lexical and resolved paths. File links compare hashes of saved bytes. The user reviews whether the decision still applies.

Windows desktop can open a trusted file workspace by drive letter or UNC name. A mapped folder resolving to the same UNC path and directory identity shares the scope. Where DFS cannot supply a final name, Solder requires a confirmed UNC ancestor and ordinary entries below it. An unresolved drive letter alone cannot identify a folder. Requests recheck the binding. Remote extension hosts, virtual folders and network storage for the database remain unsupported.

`src/knowledge-ui.js` owns the native pickers and pending references. The webview receives only a label, cost and single-use handle. The idle composer echoes the handle and chat ID on Send. A busy composer steers only the run it saw. The panel rechecks scope, revision, policy and source and uses the existing pasted-text wrapper. The source link stays local. No pending reference enters the attachment file allowlist, pasted-file storage, system prefix, background requests, steers or restored Edit drafts.

`src/knowledge-send.js` stages that turn on a private chat copy. The panel binds the original chat, folder, model, lane and endpoint, checking them again after gateway waits. Before dispatch the original remains available to other saves and forks. Rejection clears only the matching chip and returns the unsent text to its chat. The webview holds drafts across reloads and reconciles them with a short list of outcomes containing only handles, chat IDs and status.

The first main request handed to the HTTP transport makes the turn ordinary chat history, even if the response fails. This boundary cannot establish whether the provider received the body. A compaction of earlier turns cannot admit the staged turn. Automatic naming skips chats with a personal note marker. Normal history, deletion, retry, compaction and cache semantics apply to sent text. Forgetting a saved note cannot recall those copies.

## Automatic project and personal memory

Project knowledge uses the same extension storage path as chats. When desktop VS Code reports `vscode-userdata`, the path must match Solder’s global storage in the same profile as the local workspace storage URI. Remote hosts, virtual folders, ambiguous paths and redirected user-data directories remain unsupported.

`automaticMemory()` reads only the application user value or enforced policy. The default is off, independent of stored grants. A change invalidates open actions and outstanding turns through one abort signal, drops review candidates and rotates the in-memory identity used to validate held Assist sessions. The gate is checked before automatic reads and again before dispatch and save. The switch leaves the SQLite rows and chat history intact. Manual inspection, Forget and revocation remain available.

`src/memory-store.js` stores each automatic observation in its own SQLite row with a stable ID, a content-checked revision and creation and update dates. The topic and text indexes use hashes. A settings row holds consent per scope and a separate clock counts completions. No default root in an unfocused multi-root workspace. Each level has its own endpoint consent, revision and optional confirmed reviewer. A folder can exclude personal memory. Old explicit folder opt-outs remain excluded. Previous automatic lists upgrade transactionally in place at first access, including grants, dates, vectors and pinned edits. A damaged row is isolated for explicit Forget. A damaged legacy envelope fails closed. No promotion across scopes and no import of manual notes or chats.

The chat indicator caches readiness from the grant headers. Read feedback comes from dispatch, write feedback from a committed SQLite change. Neither is replayed from history. The Memory tab requests ten current entries at a time over a separate message, outside ordinary panel updates and persisted drafts. A local search filters topic and text. The host keeps the scope binding, recipient, grants and row versions behind a page token. Actions use the same native confirmations and revision checks as Project knowledge. Private notes never enter this list.

Only ordinary writable parent sends participate. An outbound copy carries up to three automatic matches total. Tool appends transient context to the last user or tool message after any private exchange. A separator distinguishes the context from tool output. Assist keeps its single user message. Written rules and current evidence take precedence. Project exceptions override preferences. Render each current version once per stateless request, combining explicit reads with automatic matches. Quotes, recap prose, tool output, earlier chips and provider cache hits cannot establish scope or version. A held Assist session additionally requires its prefix, chat, cut, connection, recipient, session block, grants, context and versions to match. A cold carry rehydrates current rows. No memory view is stored in chat, copied to workers or added to side summaries. Replies can still quote memories. Keeping the suffix at the end preserves the earlier Tool prefix across steps and turns. The last message can still change, and actual provider cache behavior varies.

Tool gets three native schemas on eligible requests. Assist uses a reserved single-line JSON operation because the gateway accepts text only. Both use `memory-protocol.js` before chat persistence and the same `MemoryTurn` handlers. Standalone operations consume a step. Pause memory after three rejections or eight memory operations without new evidence. A new lookup result, newly verified file evidence, a newly staged change or a steer resets the latter count. Ordinary work and final answers can continue. Tool returns the signed request and result on a transient wire copy. Assist drops the session containing the private exchange and carries a clean conversation with the result. Keep memory requests separate from workspace calls. Search is local, paged and keyword-only. Read looks up an exact topic or version. If a peer changes the row during this turn, leave it untouched until a new turn takes a fresh snapshot. A steer during an operation continues the task with the typed message and cancels pending memory changes. The parent can ask for further matches beyond automatic recall. Manual notes never enter this pool.

Each level has an independent optional embedding grant bound to the chat endpoint, same-origin embeddings endpoint and model. After saving the typed question, the parent can send one request containing at most 2,000 characters from it plus up to 32 missing current memory texts total at approved levels. Further questions build the rest. Each synchronous selection checks a bounded number of distinct sources. File checks are repeated before dispatch and on return. The 1.8-second search uses the foreground cancellation signal and falls back to keywords. It shares the embedding budget, vector codec and similarity threshold with docs. Only checksummed entry vectors persist in a private table in `knowledge.sqlite`. Edits, deletion and revocation prune the index in the same transaction. Scope revisions and file freshness are rechecked after the request. Exact identifiers and lexical matches rank ahead of meaning alone. At equal lexical strength, including zero, project decisions come first, followed by similarity order. For a paraphrase the preference’s subjects also help locate applicable local overrides. Matching is heuristic.

A standalone commit reports validation immediately. The same commit can ride on the final answer without another step. Stage one change, deduplicate repeats and finalize only on successful completion. The chip records the result and the next eligible same-route question can include its status. Create requires a free topic. Replace and retire require a reference issued in this run for the enabled scope and exact row revision. Only the current typed message supplies decision evidence. Project choices can occur in later statements. Personal preferences require a screened first sentence verbatim and explicit general scope for their retirement. A delivered steer discards staged changes and prevents further learning that turn. Authorized, current reads remain available unless the steer opts out of memory. The matching model can select a differently worded predecessor. Evidence screening is heuristic. Linked discoveries require a fresh parent read. Verify retirement against that read’s full line. A changed source removes its own context without disabling other operations. A manual edit pins the entry. Keep the SQLite write lock short and recheck grants and target version inside it. Forget and manual correction invalidate outstanding review candidates. Later new evidence can still re-establish a forgotten fact.

Each folder has one counter. A change of personal review consent starts a new batch there on the next eligible turn. One idle 15-second Assist request can run after every fifth eligible completion. Project review has priority if the confirmed models differ. Only the same independently confirmed model can combine both levels. Each batch holds up to five screened user statements in window memory. A project choice may be a later standalone clause or line. Foreground withdrawals are never review saves. At most eight folders have pending candidates. The reviewer sees up to six current unpinned observations across authorized levels. A save selects an eligible sentence by number. Corrections must match a presented topic and related evidence. Consolidation cannot cross levels. A no-change fingerprint suppresses repeated work.

Scope, original message, client, consent, policy, source freshness and revisions are checked before dispatch and application. New foreground work cancels pending review in the window. Other windows share the revisions and counter. There is no retry, paid fallback or history scan.

## What's resent every step

Decided 2026-11-18, after six reviewers were asked for the one change that would save the most. Cost is chat size times round trips, so text that rides along on every step is the expensive kind.

- **Attachments have an inline budget** (`MAX_INLINE_CHARS`, 40,000 characters uncached or 80,000 when prompt caching is active, in the order attached). Past it they go by path: a file from where it is, a paste from a copy saved in global storage (`pastes\<hash of the text>.txt`, kept 90 days). The model reads ranges with `read_file`, without asking, once the message is sent. A user message is never trimmed, so whole text was resent for the life of the task: one allowed paste was the whole compaction limit.
- **Chips show the cost before Send:** an estimate at four characters a token, or "by path". No request is made for it.
- **A read covered by a later read is cut** (`supersedeReads`, in the task in progress only). The newer copy is right after it and holds the same lines, or the right ones after an edit. This is the one cut that can't cause the re-read loop the A/B run found: nothing the model can still want is gone. Its stand-in says to use the later copy, not to read again. A result that carries something kept (a skill, a folder's instruction file) is never cut this way, nor is one whose would-be replacement came back capped.

## Shared embeddings

Decided 2026-11-18.

Embedding the same docs on every PC spends the same tokens each time, against a daily budget. A shared folder (`embeddingsCache`, or the `EmbeddingsCache` policy) lets one PC's work serve the rest.

- **One file per indexed file,** named by a hash of the embeddings model and the exact text of the file's passages, in order. The same file on another PC, wherever it's kept, gives the same name; a changed file gives another. So there's no index to keep in step, and nothing to lock.
- **Written whole, then renamed.** A reader never sees half a file, and two PCs writing the same file write the same bytes. No database on the share: SQLite over a network share isn't safe with several writers.
- **Numbers only.** No text, no paths, no file names. The vectors are still derived from the docs, so the folder is for people who may read them, and the docs say so.
- **Read with suspicion.** A file is used only if its header, counts, size and checksum agree, every number is finite, and the vectors are the length this PC's are. What's read only ever ranks the reader's own passages: a bad file can spoil a search's order, not put text in front of the model.
- **Never needed.** Every read and write is asynchronous and timed (a share that's away can hang a synchronous call for a long time). After three failures in a row the folder is left alone for the run, and embedding goes through the gateway as before.
- **Both ways, every run.** Before the gateway is asked (and before the cost prompt), files with missing vectors take the folder's. Files that are fully embedded here and not known to be there are put there, so a PC that embedded before the folder was set fills it.

## Settings

| Setting | Default | Notes |
|---|---|---|
| `solder.endpoint` | "" | the full `/chat/completions` URL |
| `solder.modelsEndpoint` | "" | worked out from the endpoint when empty |
| API key | — | **SecretStorage** (`Solder: Set API key`), never in settings. Kept with the gateway it was saved for (scheme, host and port, `src/key.js`) and sent nowhere else: a new address gets no key until it's given one, since the models are listed the moment an address is saved. A policy-set address takes the key along |
| `solder.model` | "" | picked from `/models` |
| `solder.modelFilter` | "" | a regex: only models matching it are offered (for example, only tool-capable ones) |
| `solder.modelNames` | {} | `{ "<id>": "<short name>" }` for the picker. Deployments set this privately or by policy |
| `solder.effort` | "low" | per chat in the picker (`low`, `medium`, `high`, `xhigh`); legacy `"default"` maps to `"low"` |
| `solder.promptCaching` | "auto" | `auto` (detect from gateway rate-limit headers), `on` (append-only prefix until compaction; default compact at 225,000), or `off` (aggressive uncached trimming; default compact at 100,000) |
| `solder.compactAtTokens` | 100,000 (225,000 when caching is active) | 30,000 at least; when left unset, follows `solder.promptCaching` automatically; see Decisions |
| `solder.rules` | "" | plain lines added to the system prompt |
| `solder.instructionFiles` | ["AGENTS.md"] | |
| `solder.docsFolders` | [] | per user (scope `machine`): paths, or `{path, about}`. The setting's description lists the file types that are searched. Also set with **Use as Solder docs** on a folder in the Explorer |
| `solder.skillsFolders` | [] | per user (scope `machine`): folders of skills, one `.md` file each; a new one is saved in the first |
| `solder.skillsOff` | [] | the names of skills switched off everywhere (Settings → Skills); a project's own switches are in its `project.json` |
| `solder.meaningFloor` | 0 | how similar a passage must be to a docs search to count; 0 is Solder's own, 0.58 (`MEANING_FLOOR` in `src/docs.js`, where the measurement is noted) |
| `solder.embeddingsCache` | "" | a folder where PCs share docs embeddings (see Shared embeddings) |
| `solder.maxRounds` | 30 (50 when caching is active) | replies with tool calls per answer; when left unset, follows `solder.promptCaching` automatically |
| `solder.assistMaxRounds` | 60 | the same on the Assist lane, whose tokens aren't billed (decided 2026-11-19: that lane isn't trimmed or compacted by itself either) |
| `solder.assistCarryTokens` | 200,000 | how much of a chat a carry-over to an Assist model holds, at four characters a token; its own setting because it follows the Assist models' context, not Compact at |
| `solder.scratchFolder` | "" | optional local parent folder for per-chat scratch subfolders (default: `globalStorageUri/scratch/<chatId>/`, lazily created, removed when the chat is deleted). Lets users place scratch outside `%APPDATA%` on AppLocker PCs |

**Workspace Trust.** Set `capabilities.untrustedWorkspaces: { supported: false }`, so Solder only runs in trusted folders.

**Two lanes (Tool and Assist models).** The `solder.toolModels` pattern sends matching models down the **Tool lane**: a system prompt, native tool calls, and the whole chat on every request. Every other model goes down the **Assist lane**, which has no system prompt and no tools, and works like this:
- **Calls:** the model asks for a tool by writing a JSON block in its reply. `src/assist.js` parses those blocks into ordinary tool calls before they're stored.
- **Storage:** chats are stored the same way on both lanes, so batching, approvals and Undo don't change.
- **Cross-lane handoff asks before expensive or slow switches** (2026-11-24, extended 2026-11-29 and 2026-12-04). `switchAdvice` (`engine.js`) checks three cases and offers **Summarise, then switch** (using a free Assist model when available): (1) an Assist carry-over that exceeds `assistCarryTokens` (`wouldLeaveOut`); (2) an un-warmed Assist carry-over past 30k history tokens, to avoid slow cold-session bootstrap; and (3) moving an untrimmed Assist chat past 15k tokens (60k when prompt caching is active) to a billed Tool model, so exploration condenses free before spending allowance. Small chats, Tool → Tool, and Assist targets already holding a live session switch without asking. The Assist lane's token count adds the session's held conversation to each request (`usage.assistContext`), since a session-keeping gateway reports only the new message.
- **A reply's looks run a few at a time** (2026-11-24). Neighbouring read-only calls (not `problems`, which opens the file to have it checked) run up to eight at once (four until 2026-11-27) and are recorded in the order asked; a change is a barrier in both directions; nothing that needs asking, and no repeat, is started ahead of its turn.
- **A failed change stops what was built on it, not the reply** (2026-11-24). After an edit or write that fails, later changes to the same file are skipped, and any move or removal; other files' changes and all reads go ahead. A decline, or a move or removal that fails, still stops the rest. Measured live with an edit made to miss: 16 of 16 tasks finished (14 of 16 under stop-everything) at about a fifth fewer tokens on the Tool lane.
- **Batches aren't limited, on either lane** (decided 2026-11-23). Every call in a reply runs, up to a guard of 50 against a reply gone wrong. There was a limit of 8 (and of 5 changes before that); models send fifteen or twenty edits for a refactor, and refusing the ones past the limit only cost a step each time, with the whole chat resent on the Tool lane. A change that fails still stops the rest, and a reply's reads together are still held to `MAX_BATCH_RESULT_CHARS`. The Tool lane's prompt suggested up to 8 reads in a reply until 2026-11-27: measured on a current model, it split a 25-file rename and a 16-file read into extra replies (37% more tokens on the rename), so it now says to look at everything needed in one reply.
- **A reply cut off partway carries on by itself, once** (decided 2026-11-23). On the Tool lane a failed request is resent once, but only while nothing of the reply has been shown, since a resend is billed. An Assist reply nearly always starts with words (they're how it explains a step), so that resend almost never applied, and every dropped stream needed a click on Resume. The part that arrived stays in the chat, marked incomplete. When no whole request arrived, the engine asks the model to carry on in the same session. Otherwise the next request includes the results of the recovered reads and any refusals. One for each cut: a second cut straight after shows the error. Never after a Stop, a used-up allowance, or a failure that would only repeat.
- **Rendering:** each lane renders the stored chat its own way.
- **Sessions:** `sessionPlan` sends only each new message while the gateway's session holds the chat. Otherwise it sends the introduction (`ASSIST` in prompt.js), or carries the conversation over inside one user message.
- **The texts:** the two lanes' model-facing texts are separate, and each is pinned by its own test.
- **When the allowance runs out:** on a Tool model, the panel offers to switch the chat to its Assist twin.

**Organization policy (Group Policy, Intune).** Every setting above can be enforced. The guide for admins is [POLICY.md](POLICY.md).
- **Why Solder reads its own keys:** VS Code only applies policies to extension settings listed in its own product.json, which leaves out third-party extensions.
- **The keys:** values under `HKLM` and then `HKCU`, each `\SOFTWARE\Policies\Gremnar\Solder`. Computer policy wins over user policy. A value that's there locks its setting.
- **Reading them:** `src/policy.js` runs `reg.exe export` (directly, with no shell) and parses the UTF-16 `.reg` file. `src/config.js` wraps VS Code's settings, so every read sees the policy.
- **Failing closed:** if the policy can't be read, nothing is sent.
- **Policies that aren't settings:**
  - `AllowUserDocsFolders` adds the user's own docs folders to the enforced ones, and `AllowUserSkills` their own skills folders.
  - `OrgRules` is added after the user's rules, so it reads as the more recent instruction.
  - `FeedbackAddress` replaces Solder's support address in Send feedback. It fails closed: an unusable address, or a policy that can't be read, opens nothing (never Solder's address instead).
- **The API key is never set by policy:** every local user can read the Policies keys.
- **A possible later addition, only if an organization asks:** limiting what Solder can do (for example, no edits, or no writes outside the workspace) by policy.

## Packaging and the Marketplace

- **Build.** `node build/vsix.js` writes `gremnar.solder-<version>.vsix`. A `.vsix` is a zip that holds:
  - `extension.vsixmanifest`;
  - `[Content_Types].xml`;
  - `extension/` (package.json, src, media, README, LICENSE, the icon).

  `node:zlib` has `deflateRawSync` and `crc32`, so the zip writer is about 120 lines with no packages. `@vscode/vsce` is not needed.
- **Marketplace (publisher `gremnar`).**
  - Upload the `.vsix` through the publisher management page.
  - `package.json` needs `publisher: "gremnar"`, `name: "solder"`, `engines.vscode`, `license`, `repository`, a 128 px `icon`, `categories: ["AI", "Programming Languages"]` and the `extensionKind` `["workspace"]`.
  - Marketplace publishing scans the package. Keep it small and free of binaries.
- **Behind a proxy that blocks the Marketplace,** installs don't update automatically. Ship the same `.vsix` through your own channel and install with `code --install-extension gremnar.solder-x.y.z.vsix`. Org policy can pin it with `extensions.allowed` (allow `gremnar.solder`).
- **Tests run with no Node installed:** `ELECTRON_RUN_AS_NODE=1` and VS Code's own `Code.exe` run `--test`.

## VS Code's Agent Host Protocol (AHP)

Research as of November 2026:

**What it is**
- Since about 1.129, VS Code runs agent harnesses (Copilot, plus adapters for Claude and Codex) in a separate **Agent Host** process.
- The chat UI and the Agents window talk to that host over **AHP**: JSON-RPC, a message port when local, WebSocket when remote.
- AHP gives clients a synchronized view of session state, built from immutable state, pure reducers and write-ahead reconciliation.
- Microsoft published the spec under MIT and positions it beside LSP and DAP. There are client libraries in TypeScript (npm), Rust, Go, Kotlin, Swift and .NET.
- Third-party hosts already exist: pi-ahp and ahpd, both over WebSocket.
- Commands: `code agent host` runs a standalone host, and `chat.agentHost.enabled` turns it on.

**Can Solder use it today? Not as its foundation.**
- **No documented way to register a third-party harness** with VS Code's built-in Agent Host or chat UI. The documented adapters are Microsoft's own: Copilot, Claude, Codex.
- **It is Copilot-centred and still rolling out.** One report says managed or sandboxed enterprise setups *require* the Copilot harness for full chat sessions.
- **The TypeScript client is an npm package.** That breaks rule 1, although the protocol itself could be implemented by hand.
- Remote mode is WebSocket networking, which our proxy situation makes unattractive.

**How it still shapes Solder**
- The engine is written as a **host-independent session** that emits events and holds state the panel only renders, which is AHP's own model.
- If VS Code later documents third-party harnesses (watch the AHP repo and the VS Code release notes), Solder's engine can be wrapped as an AHP adapter. The panel would then become optional: the session could show in VS Code's own chat, the Agents window and remote clients.
- Until then, our own webview is the only route with no Copilot dependency, and it works behind any proxy.

**Also considered.**
- VS Code's built-in "bring your own key" / custom-endpoint model providers (`chatLanguageModels.json`) can point Copilot Chat at an OpenAI-compatible endpoint.
- That gives a full agent for free, but:
  - parts need a GitHub account;
  - the proxy blocks GitHub;
  - its agent prompts and tool sets are far heavier than a metered allowance can carry;
  - we'd lose every gateway-specific fix.

  Not our route; worth re-checking now and then.

Sources:
- [Agent Host architecture](https://code.visualstudio.com/docs/agents/concepts/agent-host)
- [microsoft/agent-host-protocol](https://github.com/microsoft/agent-host-protocol)
- [AHP implementations](https://microsoft.github.io/agent-host-protocol/guide/implementations.html)
- [Agent harnesses](https://code.visualstudio.com/docs/agents/run/agent-harnesses)
- [Self-hosting issue #311105](https://github.com/microsoft/vscode/issues/311105)
- [VS Code language models (BYOK)](https://code.visualstudio.com/docs/agent-customization/language-models)

## Build order

| Phase | Done when |
|---|---|
| **0: Connection** (started: `src/gateway.js` done and tested; `Solder: Check connection` scaffolded) | On a work PC, `Solder: Check connection` lists models and makes one tool round trip **from inside the extension host**, through the proxy |
| **1: MVP** | Panel, chat, the 6 tools, approvals, Undo/Review, AGENTS.md, saved chats, status-bar meter. Engine tests with a fake host and gateway; live test over a local test proxy |
| **2: Token discipline** | Result trimming, compaction, problems after edits, steer, Resume, allowance-exhausted message |
| **3: Polish** | Model names, effort picker, context chips, the step clock on High, keyboard shortcuts |
| **4: Ship** | `build/vsix.js`, icon, README for the Marketplace, first upload to `gremnar` |

## Decisions

Made 2026-11-04.

1. **Compaction at 100k tokens** by default, configurable from 30k up. Alloy's 225k is too high when every step resends the whole chat.
2. **Explicit execution.** Start programs directly with structured arguments. Require opt-in and approval for project commands and Node.js tests. Keep native tools first. (Changed 2026-12-18 at the owner's request: project commands need no opt-in, only approval of each new command. The Node.js test runner keeps its opt-in. See [Project execution](#project-execution).)
3. **Tool-calling models only** in v1. A text-protocol lane for models without tool calling waits until usage asks for it. (Superseded 2026-11-09: usage asked for it. That lane is the Assist lane; see **Two lanes** above.)
4. **License:** MIT.

## Still open

- **Icon** for the Marketplace (`gremnar.solder`, display name "Solder").
