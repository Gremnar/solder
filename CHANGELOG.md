# Changelog

## [0.13.6] - 2027-01-01

- **Clickable file links in chat.** Open local, scratch and workspace files from `file://` links. Solder decodes URL escapes and jumps to the specified line, column or range. It recognizes the UNC path of a mapped workspace drive and blocks unsafe schemes and untrusted shares.
- **More accurate symbol references.** Solder counts each use even when several share a line with the declaration. If you omit the line number, it lists other lines where the name appears. Successful language service lookups for references no longer append a workspace text search. For external and scratch files, the fallback text search checks the file or scratch folder and uses unsaved lines from the target editor.
- **Clearer edit results and unsaved changes.** Tool guidance and messages such as `No new problems in app.ts.` make clear which file was checked. `read_file` flags unsaved editor text. After approval, `edit_file` reports when it saved existing unsaved changes along with the edit. A whole-file `write_file` reports when it replaced an unsaved buffer and backed it up for Undo.
- **Mixed line endings.** When using `edit_file` on a closed file with both LF and CRLF, Solder preserves untouched bytes in UTF-8 and BOM-marked UTF-16 files and backs up the original bytes for Review and Undo. TypeScript diagnostics wait for the updated file to load. Solder leaves diagnostic tabs open if you interact with them or select them again. Closed PowerShell scripts stay closed during these checks.
- **More precise rename hints.** `move_item` looks for complete filenames and path-qualified names, avoiding unrelated matches on a bare filename stem. For external and scratch files, it checks only the parent folder.
- **Multiline searches and exact locations.** Both ripgrep and the built-in search handle multiline literals and regular expressions, including line anchors in CRLF files. `edit_file` lists distinct columns for overlapping matches on one line. `read_file` rejects ranges where `end_line` is less than `start_line`.

## 0.13.5 (2027-01-01)

- **Approval notes preserved when approving.** Notes on `run`, `run_tests` and file approval cards now reach the model when you choose **Allow** or **Remember** where available, as well as **Decline**. Solder keeps the note whether the action succeeds or fails. It survives output trimming, compaction and Assist carry-over without duplication.
- **CRLF-safe regular expression search.** Anchored patterns such as `^same$` now match CRLF and LF files the same way in both ripgrep and the JavaScript fallback. This works for single files and folders, including searches with context lines or files-only results. Patterns that explicitly require `\r` still match only where a carriage return is present.
- **Clearer guidance when searches find no matches.** Empty results from `search`, `find_files` and documentation searches now explain how the pattern, case and search scope affect matches, so you can refine the query. Guidance about `.gitignore` and file-size exclusions now applies only to folder searches.

## 0.13.4 (2027-01-01)

- **Faster reads, edits and searches on network drives.** Solder reads closed files in one asynchronous disk read without opening a VS Code editor buffer. Repeated reads and edits on mapped drives briefly reuse verified path and root checks. Clean edits to closed files handled by extensions no longer open hidden tabs to wait for diagnostics. The outline no longer treats symbol names as file paths, and fallback regular expression searches read files concurrently while keeping results in a consistent order.
- **Live progress checkmarks for tool batches.** Each parallel read gets a checkmark as soon as it finishes, even when an earlier read is still running. Completed steps stay checked. Solder still attaches subfolder `AGENTS.md` instructions in request order and shows live Assist steps immediately.
- **Smoother sidebar animations and scrolling.** Solder updates individual rows in place so spinners keep moving on active steps. Expanded tool output stays scrollable, streaming text appears without a blur effect on each chunk, and question cards slide smoothly into view above the composer.

## 0.13.3 (2027-01-01)

- **Clarifying questions during a turn (`ask_user`).** In native Tool chats, including Read-Only, `/plan` and `/review`, Solder can pause to ask one to five focused questions. Cards appear one at a time above the composer. Choose one or more options as the question allows, or type a text-only answer. You can always add a custom note. A **Recommended** badge never selects an option for you.
- **Saving answers and resuming work.** Solder holds back other tools in the same reply until you answer. It saves each answer to disk as you go, keeps it through compaction and chat switches, and shows the questions and answers in a collapsed section of the transcript. **Skip** moves on without granting consent and suppresses identical questions for the rest of the turn, even after **Resume**. **Stop** clears the card immediately and keeps earlier answers.

## 0.13.2 (2026-12-31)

- **Mapped drives and SMB shares.** File tools and commands now handle DFS and SMB reparse points inside mapped workspaces and normalize Windows paths such as `\Device\Mup\` and `\\?\Volume{...}\`. Solder can match open editors, undo edits and check permanent deletions when a share returns zero file IDs or Windows can only provide the original path. A change in a nonzero folder ID still blocks the operation. Solder also makes fewer network requests when checking unmodified tabs, walking workspace folders and locating the shell.
- **Faster Brain saves and background review.** Saves, restores and maintenance reuse cached page heads and scan the latest revisions asynchronously, avoiding repeated reads of the full wiki. Outdated references to chat messages no longer stall the review queue. If a custom Brain folder disconnects, existing chats continue without Solder creating an empty replacement folder. Solder can also recover from more errors when publishing revisions on SMB shares.
- **Editing and searching in Settings → Memory.** Unsaved Brain drafts survive **Embed now** and background maintenance updates, while **Cancel** discards unsaved edits and restores the saved page values. Choose **Restore this revision** on a historical or conflicting entry in **Timeline**, or press Enter in the search box to run a search. Memory now explains when to change **Read-Only** or **Connection** settings and clears stuck loading indicators.

## 0.13.1 (2026-12-31)

- **Responsive Brain loading on network shares.** Choosing a shared folder under **Settings → Memory → Brain folder** no longer freezes VS Code while Solder reads page history. The Memory overview now scans once, reading only the latest revisions asynchronously with a limit on simultaneous reads. Solder keeps the head cache (`brain-cache.sqlite`) in your local VS Code profile.
- **Offline folders and read errors.** If the Brain folder is unavailable, **Settings → Memory** offers **Retry**. You can keep chatting in Tool and Assist. Solder skips caching failed reads and prevents temporary errors from cutting entries out of shared catalogs. Folder validation is read-only, and Solder supports more ways to publish changes on SMB shares.
- **Memory controls and upgrades.** **Choose folder…** and **Reset to default** stay available for a custom folder while Memory loads or **Automatic memory** is off. Opening Memory with it off leaves the Brain folder untouched. Solder confirms that changing folders leaves existing files in place. Late responses no longer undo a reset or overwrite an open draft. If VS Code hasn’t registered a new setting after an update, Solder offers **Reload Window** or explains how to close and reopen VS Code.

## 0.13.0 (2026-12-30)

- **Alloy-compatible Brain memory.** A versioned Markdown Brain replaces the old Project and Personal memory stores. Pages can apply to all chats (`global`), one project (`project`) or one chat (`chat`). Each edit adds an immutable revision. The wiki includes `wiki/.alloy-wiki`, `index.md` and `log.md`. Solder quarantines conflicting revisions and keeps SQLite caches in your local VS Code profile.
- **Memory on mapped drives.** Memory no longer needs native Windows path lookups or checks across workspace folders. Keep the default local Brain or choose an existing Alloy or synced folder under **Settings → Memory → Brain folder**.
- **Recall during a chat.** Turn on **Automatic memory** and confirm gateway access to let Solder send relevant excerpts on Tool and Assist turns. Local search combines SQLite FTS5 (`porter unicode61`) with exact matches for identifiers, IP addresses and ports. For optional meaning search, choose **Embed now**. Solder replays excerpts on their original turns to preserve prompt-cache prefixes. Expand the recall summary under a message to see what was used.
- **Brain tools and maintenance.** Models can use `brain_page`, `recall_history` and `queue_brain_maintenance`. Read-Only mode, `/plan` and `/review` limit Brain tools to reads. The `# The PC` section identifies the local computer by hostname. Unbilled Assist can review changes in the background. When the model queues maintenance, you decide when to run the batch. A badge in the chat header shows pending work.
- **Manage pages in Settings → Memory.** Edit Markdown inline or restore a revision from **Timeline**. A one-time banner lets you import personal memories or export old notes and memories without changing `knowledge.sqlite`. Automatic memory remains off by default and respects the existing `AutomaticMemory` Group Policy.

## 0.12.10 (2026-12-28)

- **Tool progress.** When tools run together, you can see each one finish while the others are still running. If you expand a result during the batch, it updates to show the final output.
- **Automatic memory.** A refresh that leaves the Memory page unchanged no longer interrupts **Enable** or its confirmation.
- **Windows mapped drives.** Memory can now use some readable folders when Windows cannot report their full path but Solder can verify the share above them. If verification fails in a workspace with several folders, Solder points to the affected folder by its position in VS Code Explorer.

## 0.12.9 (2026-12-28)

Solder is less likely to interrupt edits to existing files on Windows mapped drives and shared folders when the file contents are unchanged. If VS Code Auto Save has already saved the edit, Solder skips the extra save. If a save fails, Solder keeps text you typed while it was saving.

## 0.12.8 (2026-12-28)

On some Windows mapped drives and shared folders, Solder could read an existing file but refused to edit it when Windows reported that the path was missing. Edits can now proceed when Solder verifies the same file and folder. When undoing file creation, Solder also checks for a remapped drive before deleting the file.

## 0.12.7 (2026-12-28)

- **Edits on Windows shared folders.** If Windows can't report the full path of an existing file, edits and **Undo** can still proceed when Solder can verify the file, its contents and its folder. If verification fails, the step gives a more specific reason.
- **Faster reads and listings.** Solder skips repeated checks when reading small files together or listing a folder. **Stop** stays responsive while checks are pending, and Solder rechecks the selected folder before returning results.

## 0.12.6 (2026-12-27)

The updated guide follows a CSV export bug in Ledger from a read-only question through steering the chat, approving a test command and reviewing the fix. The guide includes 15 current screenshots, with new views of command approval and memory settings.

This documentation-only release also updates the Marketplace description and clarifies the reference, security and policy guides. Solder's behavior is unchanged.

## 0.12.5 (2026-12-26)

You can change direction while Solder is editing, keep working while shared folders load and see which settings still need attention.

- **Steer a running chat.** Send a correction to pause edits that have yet to start and withdraw a pending file approval. Work already underway can finish, and completed edits stay available in **Undo**.
- **Follow-ups and drafts.** Queued messages keep their working folder and attachments. If the model or working folder changes while a message waits, Solder returns the message to the original chat for review. Progress updates leave your draft and file picks in place.
- **Narrow sidebars.** Click the effort level to open a menu above the message box, leaving room for **Send** and **Stop**.
- **Shared folders.** Project details and Skills load in the background. If VS Code finds no matches, Solder checks files and folders in one pass. You can use **Stop** during the search.
- **Memory.** Repeated unsuccessful memory requests pause so the answer can continue. Memory also recognizes equivalent Windows paths and project rules that include short commands.
- **Windows commands and tests.** Approval cards show the folder where the command will start. With no folder selected, Solder finds the only Git repository or asks which one to use when several are open. Test requests accept common Windows path spellings and explain which input needs fixing.
- **Undo and Skills.** If the Recycle Bin is unavailable during Undo, retry or cancel. When Solder can verify the item, you can also choose **Delete permanently** for that item alone. If recycling a skill fails, Solder stops and asks you to check the file.
- **Settings.** If a save fails on another tab, **Done** takes you to the field and keeps your entry so you can correct it or choose **Done** again to discard it. Switching chats or starting a new one keeps a slow Settings page from covering the chat.

## 0.12.4 (2026-12-23)

File edits and ordinary Undo can now continue when only a timestamp changes and Solder can verify that the file and its contents are the same. This reduces interruptions on Windows network shares.

- **Protect newer changes.** Solder checks the saved file before applying an edit and again before saving. If it detects a different file, newer contents or an unreadable copy, it stops. Expand the step to see what happened.
- **Check unsaved edit.** Solder stopped before requesting a save. Compare the editor with the saved file and preserve any typing or outside changes before merging.
- **Check file.** A save may already have reached disk. Inspect the editor, the saved file and **Review** before retrying or using **Undo**. If several files were involved, check each one separately.

## 0.12.3 (2026-12-23)

Project knowledge and Memory now work in trusted Windows desktop VS Code workspaces on mapped drives and direct UNC shares, including nested chat folders, when Solder can verify the folder.

- **Local storage.** Notes, memories and search vectors stay in your local VS Code profile. Workspace Trust, gateway permissions and opt-ins are unchanged.
- **Folder access.** Every workspace folder must be accessible. Reconnect unavailable folders or open the folder you need in a separate window. Use a consistent share path because different DFS names can have separate scopes and approvals.
- **Getting started.** Click the brain in chat to open **Settings → Memory**. If needed, turn on **Automatic memory**, select **Project**, click **Enable project…** and confirm the gateway. Personal memory remains a separate choice.

## 0.12.2 (2026-12-23)

Click the brain in chat to open **Settings → Memory**, now between **Rules** and **Advanced**. The brain shows when Solder reads, saves, corrects or removes a memory.

- **Manage saved entries.** Choose **Project** or **Personal** to search or browse recent entries. Inspect an entry, choose **Correct** to edit it or confirm **Forget** to remove it.
- **Control access.** Automatic memory stays off by default. Upgrading keeps your existing choice. Approve project and personal memory separately for your gateway. Meaning search and optional Assist review still need separate approval. Turning memory off keeps your entries and permissions.
- **Windows profiles.** Project knowledge now recognizes local storage that desktop VS Code reports as user data when Solder can verify it belongs to the same profile.
- **PowerShell approvals.** When the model supplies an explanation, the approval card shows it above the exact command. Check the command and working folder before approving.
- **Command progress.** Each command shows its status and execution time, excluding time spent waiting for approval or a folder lock. Expand it to see the command and captured output. Summaries no longer count stopped, declined or skipped steps as failures. Windows cleanup is more reliable when you stop a command or it times out.

## 0.12.1 (2026-12-22)

Panel responsiveness fixes and automatic memory controls and lookups.

- **Immediate local send feedback.** Pressing **Enter** or clicking **Send** now renders an honest local **Sending…** indicator right away instead of waiting for disk I/O or a prior answer's fade-out. Rejected sends clear the pending bubble and restore your draft and attachments ahead of type-ahead without showing the message as accepted or creating duplicates.
- **Per-turn elapsed timer from 1 second.** The turn clock now appears at `0:01` instead of waiting eight seconds, stays scoped to each chat and turn without carrying over idle gaps from earlier turns, and preserves real elapsed time across slow preflight waits, chat switches, and panel reloads.
- **Prompt `Thinking…` clearing on reply finish.** Stale pre-stream status (`Thinking…` and Assist session notices) clears as soon as text streams or the reply finishes, including while typing a follow-up, without duplicating the streamed answer during slow saves or hiding genuinely active tools. Disk persistence can still keep **Stop** active briefly until saving completes.
- **Automatic memory master switch (off by default) and Group Policy.** Automatic memory now starts **Off**—including after upgrading with saved entries—under **Solder Settings → Rules → Automatic memory**. Turning it **On** resumes existing per-level and gateway approvals from **⋯ → Project knowledge…**; turning it **Off** pauses recall, model memory tools, saves, meaning search, and Assist review while keeping saved entries available to inspect or forget. Administrators can manage the master switch with Windows Group Policy (`AutomaticMemory`, requiring both updated `Solder.admx` and `Solder.adml` templates) without granting access to project or personal levels. Written rules, private notes, and Docs search remain separate.
- **Versioned memory search, read, and commit across Tool and Assist.** Ordinary chats still send up to three relevant automatic matches sharing one budget across enabled levels. When enabled, both Tool and Assist models can also search and read current entries locally (`memory_search` and `memory_read`, costing an extra chat step when results are returned) and propose one change per answer (`memory_commit`), saved only after a clean completion and discarded on **Stop** or steering. Later project decisions in a message and named withdrawals are recognized while screening out quoted or pasted text.

Turning memory off or forgetting an entry cannot retract earlier requests or replies. The updated memory protocol and panel paths were verified with offline scripted suites; live-model behavior and gateway latency still depend on your configured provider.

## 0.12.0 (2026-12-22)

Solder can now remember project decisions and personal preferences between chats. **Both start off.** Open **⋯ → Project knowledge…** in a trusted workspace to choose either or both.

- **Project memory** keeps decisions and file findings in the current project or working folder. For example, tell Solder how this project formats exports, then ask about exports in a fresh chat.
- **Personal memory** can save a preference from your first sentence verbatim and reuse it across trusted projects in this VS Code profile, including new ones. Choose **Pause personal memory here** to exclude a folder. Written instructions take priority, followed by project decisions and then personal preferences.
- **Keyword matching runs locally.** Ordinary Tool and Assist chats can send up to three relevant memories in total to your configured chat provider. These count toward chat context. Select **Memory** under a question to inspect what matched, why it matched and what changed.
- **Meaning search is a separate opt-in at each level.** To find paraphrases, Solder can send the embeddings provider up to 2,000 characters of each eligible question and up to 32 new or changed memory texts across enabled levels per request. Larger lists build over several questions. Vectors stay local. Embeddings can cost tokens even with unbilled chat. Check usage under **Settings → Docs / RAG**.
- **The coding model can propose one change per answer.** It can correct a decision, verify a finding after reading its changed source, or retire a specific obsolete entry with supporting evidence. Changed, missing or unsaved sources keep findings out of normal recall. Use **Correct** to protect an edit or **Forget** to remove an entry.
- **Optional Assist review** can recover missed decisions, correct or consolidate memories, or leave them alone. Enable it separately at each level only for a model you know is unbilled. Every five eligible turns in a folder, one review can send up to five recent user sentences and six memories. Solder cannot verify pricing and has no paid fallback.

Manual notes still require **Attach** and **Send**. Solder does not scan old chats to populate memory. Entries are stored locally in plain text. Matching and privacy filters can miss things, so keep sensitive details out. Turning memory off keeps entries. Forget cannot retract earlier requests or replies.

## 0.11.2 (2026-12-21)

- **Mapped drives with DFS/SMB reparse points and native realpath fallbacks in `run`.** Trusts the workspace and chat working folder directly instead of running network-link checks against ancestor segments, and falls back cleanly when Windows SMB/DFS/offline-files drivers throw from native realpath or return kernel/volume prefixes (`\Device\Mup\...`, `\\?\Volume{...}\...`), while still rejecting external UNC paths and unreadable or external-network child symlinks before touching `statSync`.
- **Repeated chat-subfolder `cwd` handling and clearer folder errors.** When a chat works inside a workspace subfolder, `run` now resolves a repeated workspace-relative `cwd` prefix cleanly to that subfolder (or a directory inside it) instead of doubling the path, and folder errors include the specific path and reason (without exposing external symlink destinations).

## 0.11.1 (2026-12-21)

- **Mapped network drives & UNC workspaces in `run`.** Fixed `run` working-directory validation so workspaces opened on Windows mapped network drives (such as `U:\...`) and direct UNC paths (`\\server\share\...`) work as expected. Mapped-drive workspaces launch commands with the mapped drive letter rather than the resolved UNC path so `.cmd`/`.bat` shims (`npm`, `yarn`, `tsc`, etc.) run cleanly, while external network paths and network-pointing symlinks or junctions are still rejected before touching the filesystem.

## 0.11.0 (2026-12-20)

A developer-first simplification built on `v0.9.3`'s reliability, speed, and prompt-cache foundation.

- **General `run` tool.** Replaces the static-allowlist `program`/`args` runner with a general PowerShell command runner (`{ command, cwd?, timeout_seconds? }`) that prefers `pwsh.exe` when available and falls back to Windows PowerShell (`powershell.exe`). Supports pipelines, redirects, `.cmd`/`.bat` shims, chained commands, and any CLI tool while preserving your real environment variables (`HTTP_PROXY`, `VIRTUAL_ENV`, `PATH`, etc.), UTF-8 output, accurate exit codes, full process-tree termination on Stop/timeout, and 24,000-character output excerpts.
- **Simpler command approvals.** Every `run` card shows the exact command in a bounded scrollable block, lets you **Remember this command in this chat** (by command and working folder, revocable with **Forget**), and adds an optional **Decline** reason input passed directly to the model without banning further commands on that task. `run` can also batch sequentially alongside native tools such as `edit_file` in one reply.
- **Removed experimental 0.10.0 MCP client.** Drops the experimental MCP client and the `approval-hardening` wave to keep Solder lean and reliable while revisiting MCP separately later.
- **Trimmed noisy file-edit prompts.** Removed routine project and build configuration files (`pytest.ini`, `tox.ini`, `go.work`, `global.json`, `nuget.config`, `Directory.Build.props`, `.npmrc`, `.cargo`, `.devcontainer`, etc.) from file-edit approval prompts while keeping high-value checkpoints (`.git`, `.vscode`, `*.code-workspace`, `AGENTS.md`, `.solder`, outside-workspace access, unsaved buffers, and deletes).
- **Uncapped Tool-lane rounds & better edit-miss recovery.** Tool chats are no longer artificially halted at 30/50 rounds (`solder.maxRounds` now defaults to `0` = unlimited, while Assist chats, subagents, and explicit user/policy caps still apply). Failed `edit_file` matches now include an unambiguous nearby-anchor fallback returning bounded numbered lines so the model can self-correct without an extra read.

## 0.9.3 (2026-12-20)

A small release after 0.9.2. The fixed prompts and tool definitions are unchanged, so existing cached chats don't miss on them.

**Remembered commands ask less often.** These ordinary test selections are now remembered like other plain values:

- go test's `-run`, `-skip` and `-bench` take a regular expression, such as `^TestX$`, `TestA|TestB` or `.`, and its `-cpu` a list such as `1,2,4`. Only `go test` takes them; `-fuzz` and `-list` still ask.
- `cargo test` takes one test name before `--` and any number after it, with `::` between names, as in `cargo test tests::slow` or `cargo test -- --skip tests::slow`. cargo's `-p` and `--package` take `name@version`, as in `-p core@1.2.0`.
- dotnet test's `--filter` may have spaces between its parts and a parenthesis at either end, as in `Name=A | Name=B` or `(Category=Unit)`. A filter that starts with `!` still asks: dotnet's test filter doesn't accept it.
- A script's own arguments may be comma lists, such as `--tags=a,b`, and for node, python, bash and sh short flags run together or with a value attached, such as `-vx` or `-n5`. Each name is checked as a word of its own: it must stay in the working folder, and one that is a saved file is checked for changes too; one with unsaved edits makes the command ask. A file named directly, as a whole argument or a flag's value, still stops the command while it has unsaved changes. A flag word that is also the name of something in the run folder asks. A value with a colon, such as `localhost:3000` or a time, still asks, since Windows could read it as a drive or a stream.

**Where Solder now asks first.**

- **Tool settings a remembered command watches.** Writing, editing or moving these files now waits for your approval, as it already did for `Directory.Build.props` (removing any file already asked): `rust-toolchain` and `rust-toolchain.toml`, `global.json`, `nuget.config`, `MSBuild.rsp`, `Directory.Build.rsp`, `Directory.Packages.props`, `Directory.Solution.props` and `.targets`, a solution's `before.` and `after.` targets, a project's `.user` file, a `.slnf` solution filter, `go.work`, `pytest.ini`, `pytest.toml` and their dotted forms, and `tox.ini`. Everyday project files, such as `package.json`, `Cargo.toml`, `go.mod`, project and solution files and `pyproject.toml`, go ahead as before; a remembered command still asks again after any of them changes.
- **`dotnet build --filter`** asks each time. `--filter` is dotnet test's: dotnet build hands it to MSBuild, which stops with an unknown-switch error.

**Interface.**

- **Add preview selection** no longer shows on SVG, Markdown or other static previews, where it had nothing to read. It shows on a file's HTML Live Preview in a trusted workspace.
- **Send waiting for a message put back in the box.** When Solder puts a message back in a chat's box, such as an Edit's text or a message typed while it worked that never went, Send in that chat waits until the box has it. So does Send in the new chat that takes over the draft of a chat deleted in another window, which could go without it. If it never arrived, every Send said "The conversation, recipient or attachments changed" until you reloaded the window. Now Send says Solder is putting a message back. If it still hasn't arrived on the next try, Solder offers **Reload panel**, which reloads only the panel. Your draft stays in the box, and the message isn't added twice.
- **A chip you turned off stays off** when the panel's page loads again, as after **Reload panel**. The open-file chip stays off for any file. For the selection chip, Solder remembers the one selection you turned off, by its file's path, ignoring letter case, and its exact range, and keeps the chip off for it, also with no editor or only a caret in between. A selection with a different path or range starts with its chip on, even the same lines in another file or other columns on the same lines, which used to stay off. **Add to chat** or a click on the chip turns it back on. Add to chat applies only while the selection shown is the one it started on, by path, ignoring letter case, and exact range; once the panel has been told the Add started, a later click on the chip on that page wins. Before, the next Send could include the selection you had left out. An editor that isn't a file's, such as an untitled one, no longer shows a selection chip: its text never went with a message.
- **Node.js test runner.** A working folder named by its Windows short name, such as one under `C:\Users\RUNNER~1`, now runs its tests, by the folder's real path, which the approval card shows. A folder reached through a link or a junction still runs no tests, and Solder now says why and suggests opening the real path.

**Speed.** A go command with several packages checks every package's name before it walks any package's folders, so one that asks anyway (such as `fmt`, or a path out of the working folder) no longer waits for a whole tree to be read first.

## 0.9.2 (2026-12-19)

This release follows 0.9.0. Version 0.9.1 was skipped and never published.

**Where Solder now asks or refuses.** Some steps that went ahead in 0.9.0 now ask first or are refused:

- **Remembered commands ask again sooner.** A pytest or `python -m unittest` command is remembered only when it names its test files by path, as in `python -m pytest tests/test_invoice.py`, and its only options are flags such as `-q`, `-v`, `-x` or `--lf`. With no target, a folder, a module name or anything else that isn't a saved test file, or any other option, such as `-k`, `-c`, `--rootdir` or `-o`, it asks each time. A `cargo`, `go`, `dotnet` or `npm` check is remembered only when every word after the command is one of its listed options, a saved file it reads or, for go, a package inside the working folder. Options that only pick a package, feature, test or build configuration, such as cargo's `-p` and `--features`, go's `-run` or dotnet's `-c Release`, are still remembered when their value is plain. A plain value has an ASCII letter, digit or `_` at each end and only those, `.`, `-` and `+` between, as in `Release`, `net8.0` or `my-crate`. A few options allow more between the ends: commas in cargo's `--features` and go's `-tags` (`a,b`), `::` in clippy's lint names (`clippy::pedantic`), and the operators `= ! ~ | & ( )` in dotnet's `--filter`. Any other value asks, such as `-c Release;X=1`, a pattern such as go's `-run ^TestX$` or `-bench .`, a path, or a value with a space. Anything else asks each time too: an option that can name a configuration, project, folder or program, such as cargo's `--config` or `--manifest-path`, go's `-C` or `-exec`, dotnet's `-p:` properties or npm's `--prefix`; a response file such as `@x.rsp`; a test-name filter; a go package that isn't named by a local path, or whose folder leads out of the working folder or holds a link; `go test ./...` on a very large tree (more than 500 folders, or 20,000 files and folders) or one with a link or junction anywhere in it; words after go's `-args`; and words after `--`, apart from listed libtest options for `cargo test`, lint levels for `cargo clippy` and saved files for an npm script. A remembered script's own arguments, as in `node verify.js --fast`, must be `--name` flags, one-letter flags such as `-v` (PowerShell's `-File` also keeps longer `-Name` parameters), plain values or saved files in the working folder. A script argument with a folder separator that doesn't name a saved file, such as `src/sub` or `--out=out/new.json`, asks each time, and so does any path with a name that ends in a dot or a space or holds a colon, such as `foo.txt.` or `foo.txt:stream`. A remembered test command also asks again after a change to `conftest.py`, `pytest.toml`, `pytest.ini`, `pyproject.toml`, `tox.ini` or `setup.cfg` in the folders above a named test. A remembered `cargo` command asks again after a change to `build.rs`, `.cargo/config.toml` or `rust-toolchain.toml`, and a `dotnet` command after a change to its MSBuild or NuGet files, such as a project or solution file, a project's `.user` file, `Directory.Build.props`, `Directory.Build.rsp`, `MSBuild.rsp`, `Directory.Packages.props` or `nuget.config`, in the run folder, a named project's folder or a folder above them, up to the working folder. A command whose project file, such as `package.json` or `Cargo.toml`, is a link to somewhere outside the working folder asks each time.
- **Settings files of tools that start programs ask first.** Changes to `.cargo`, `.devcontainer`, `.devcontainer.json`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.envrc`, `Directory.Build.props` and `Directory.Build.targets` now wait for your approval, as `.git` and `.vscode` do. A protected name written with a trailing dot or space, such as `.vscode./tasks.json`, counts too.
- **Links to network shares are refused.** Solder's file tools, search and preview links now refuse a link or junction in the workspace that points to a network share, as they refuse a typed `\\server\share` path, before anything reaches that server. Workspace, docs and skills folders set up on a share, and mapped drives, keep working. Run still asks before it runs anything.
- **Writes that would lose text in a legacy encoding are refused.** An edit to an open Windows-1252 file with characters that encoding can't hold is refused, instead of saving "?" in their place and reporting success. After a save in any legacy encoding, Solder reads the file back and asks you to check it if anything was lost.
- **Previews are more limited.** A link in a chat to a file outside the workspace or this chat's scratch folder is no longer previewed. The **Preview** command asks before it opens a file outside the workspace, or in a window with no folder, and opens it static: its scripts don't run and it shows only files from its own folder. SVG previews no longer run scripts, so they don't report runtime errors, and **Add preview selection** can't take a selection from them.
- **PowerShell paste uses a new wrapper.** Several lines pasted into PowerShell now go in as `Invoke-Expression @'…'@`, with your code unchanged between the quotes. Nothing runs until you press **Enter**. Variables and functions it defines stay in your session, and it works under Constrained Language Mode. Code with its own single-quoted here-string (a line starting with `'@`) isn't wrapped, and Solder asks first.
- **Run checks the program a link leads to.** `cmd` and elevation tools such as `sudo` or `runas` are refused also when a link or another name leads to them. A toolchain home such as `CARGO_HOME` or `GOPATH` that links into the workspace, or doesn't exist yet, is no longer passed to the program.

**For administrators: policy values that now fail closed.**

- A `ReadOnly`, `EmbedDailyBudget` or `DocsSearch` value that isn't usable no longer leaves the setting to the user. Solder enforces and locks the safe value: read-only mode, no embedding, or keyword search. A `ReadOnly` other than `0` or `1` and an `EmbedDailyBudget` above 100,000,000 count as unusable. A malformed `AllowRun` or `AllowTestRuns` still blocks the tools it covers, as in 0.9.0. Check these values before deploying this version.
- When the organization's settings can't be read, Solder doesn't connect and stays read-only until they can be. Settings locks its access switch, and Settings, **Enable tools** and the setup say the organization's settings couldn't be read. A fresh install whose first start can't read them starts read-only, as any fresh install does.

**Speed.**

- The chat list reads only the start of each saved chat, so a window with many long chats opens its panel about three times faster.
- Indexing docs is about three times faster: each file's commit no longer waits for the disk.
- **Problems** with no path checks the links on the way to the workspace's files once per folder, not once per file, so a workspace on a network share answers much sooner. It still lists the problems in a folder it can't read.
- Solder reads the computer and user policy at the same time, and stops early when neither has a Solder policy.
- Saving a very large chat takes slightly longer, because Solder now rechecks the whole file before writing.

**Fewer cache misses.** `run` and `run_tests` now stay listed on `/plan` and review turns, notes, inspections, coordinated work and after you decline a command, and are refused there instead. Before, each of those turns cost the whole chat's cache going in and again coming out. An existing cached chat can still miss once, on its first request after the update. This change was checked with scripted offline sessions only, and hasn't yet been tried with live models.

**Reliability.**

- **Chats.** A summary that was cut off, filtered or empty no longer replaces the chat's history: the chat keeps everything and says the summary failed. The notice stays up long enough to read, and a failed automatic summary isn't requested (and billed) again before every step. A new message tries it again once the chat has grown by a tenth of the compaction threshold, or is a fifth past it, whichever comes first, so a chat already a fifth past it tries once with each new message. Within the same task it waits until the chat has grown by a fifth of the threshold. `/compact` always tries. An Assist summary sent whole without a finish reason is used when it's complete.
- **Saving and deleting.** Saving a chat gives up after three seconds when its lock file can't be removed, instead of hanging. Two windows saving one chat at the same moment no longer lose one window's turns. Deleting a chat that changed in another window while you were confirming asks again, showing the chat as it is now, instead of deleting turns you hadn't seen. A chat whose file is damaged now shows in the chats list, where you can delete it, and Solder passes over it when it opens the newest chat. Chats from 0.1.3 and earlier are marked as moved only once every copy has been checked.
- **Messages typed while Solder works.** A queued message that never goes, because you stopped the reply, it failed, you took the message back, or it couldn't start as a message of its own, returns once to its own chat's box, ahead of anything you've typed since. Its attachments come back, and the editor selection returns as an attachment you can review. Solder names anything it couldn't keep and never sends it again by itself. Before, it could be lost, and its attachments and selection always were.
- **Gateway.** Reaching the gateway has its own 30-second limit, covering name lookup and the secure handshake. A rate limit on the last retry holds every chat on that model for the wait the gateway asked for. A tool call that arrives after the gateway said a reply had finished is refused, not run. Stop during a retry wait ends it at once. After you stop an Assist reply, Resume no longer sends your last message to the gateway's session a second time: it carries the conversation over instead. Abort listeners no longer pile up after failed requests, and dismissing an approval notification no longer causes an error.
- **Files.** An open file in another legacy encoding, such as Windows-1250, with letters outside ASCII is no longer refused as changed on disk: Solder compares it in the file's own encoding. Search without ripgrep, and `find_files`, no longer follow links out of the folder they search, and **Problems** with no path lists only the files in the workspace and this chat's scratch folder. With VS Code's Git extension off or still starting, Solder finds git on the trusted search path, never in the workspace. Run keeps the last bytes of output that isn't UTF-8, shown as �, instead of dropping them.
- **Docs.** Embeddings that come back broken (the wrong size, or not numbers) are refused instead of being stored and counted as indexed. After embeddings of another size than a model's stored ones, Solder sends that model nothing more by itself until you choose **Try again** in Settings, use another embeddings model or reload VS Code. A SQLite database in the workspace is opened read-only with its schema untrusted, and its virtual tables are listed but never queried. Office files are measured by what they really unpack to.
- **Live Preview.** A `<base>` tag that hides its address or has no readable one is removed, and Solder's own base always comes first, so a page can't point its relative links elsewhere. When the **Preview** command can't open a file, it says why, such as "larger than 5 MB".
- **Copy diagnostics** shows, per language, how soon problems checks after a save heard back and how often they waited the full time.

**Release and CI.**

- Before uploading to the Marketplace, the publish workflow checks the release's `.vsix`, `Solder.admx` and `Solder.adml` against a clean build of the tag, also when run by hand. It reads the package as a strict reader would. Releases made before these checks need **older** ticked to publish again.
- Publishing no longer passes its Marketplace credential or tokens through the workflow environment or command lines, and sends them over HTTPS only, with TLS 1.2 or later. The test jobs no longer write the GitHub token into the checkout's git config.
- The tests that need a standalone Node.js 24 run on a pinned, checksum-verified Node.js 24.24.0. The job fails if they skip, or if its test results are missing or empty. `media/visual.js` is syntax-checked.

## 0.9.0 (2026-12-18)

- **Project commands need no setup.** In a trusted local workspace, a Tool chat with changes enabled can ask to run tests, builds, linters, scripts and short app checks without a setting to turn on. Each new command still waits for your approval on its card, apart from an exact repeat you allowed in that chat. **Decline**, **Forget**, **Stop**, read-only mode and every other limit work as before. The separate Node.js test runner still needs `solder.nodeTestRunner`.
- **`solder.enableRun` is retired.** Solder no longer reads it in user, workspace or folder settings, and never changes or removes it. A leftover `true` changes nothing, and a leftover `false` no longer keeps commands unavailable. To keep them off, keep Solder in read-only mode or ask your administrator to set `AllowRun` to `0`. VS Code may mark the leftover entry as an unknown setting. You can delete it.
- **For administrators.** With `AllowRun` unset or `1`, commands are now available without a user opt-in. Neither value grants approval or lifts another limit. Set `AllowRun` to `0` before deploying this version if commands must stay off. `AllowRun=0`, or a malformed `AllowRun`, blocks project commands only and leaves the Node.js test runner available. `AllowTestRuns=0` or a malformed `AllowTestRuns`, enforced read-only mode and a policy that can't be read still block both execution tools. The Group Policy template describes the change.
- **Token use.** Each eligible request now carries the command tool and its instruction, about 350 tokens at four characters a token. In an existing chat that uses prompt caching, the first such request can cost one cache miss. So can each turn that leaves the tool out (a /plan or review, a note, an inspection, coordinated work, or the rest of a task after you decline a command), once going in and again coming out.

## 0.8.1 (2026-12-17)

Solder can now reproduce a failure, edit the code and run the check again with your approval. Try asking “Run `python verify.py`, fix the calculation, verify the result and document what changed.”

- **Run project commands.** Commands are disabled by default. In a trusted local workspace, enable `solder.enableRun` in VS Code user settings and use a Tool chat with changes enabled. Solder can run tests, builds, linters, scripts and short app checks. It prefers native tools for file work and the separate Node.js test runner for supported tests.
- **Choose what runs.** Review the program, arguments and working folder before each launch. For eligible commands, you can allow exact repeats in that chat until reload. Use **Forget** to revoke repeat permission. Changing the named script requires new approval.
- **Work across chats.** Switch tasks while a command runs. Its result stays with the original chat. Commands in separate folders can run at the same time. Solder queues overlapping edits and commands within one window.
- **Set organization policy.** Administrators can disable project commands with `AllowRun`. Setting `AllowTestRuns` to `0` blocks both execution tools.

**Run only trusted code.** Programs run with your account’s permissions, can use the network and can change files outside Undo. Imported code and discovered tests may change between repeats. Up to 6,000 characters of output can reach the model. Solder requests a stop after ten minutes or 2 MiB of output.

## 0.7.0 (2026-12-17)

Solder can run selected Node.js tests with your approval, use the failure details to fix the code and check the result again. It can also return to a worker that already knows part of your project.

- **Run tests.** In a trusted local workspace, set `solder.nodeTestRunner` to the full path of a trusted Node.js 24 or newer executable outside your projects and scratch folder. In a writable Tool chat, try “Run `unit/add.test.cjs`, fix the implementation if it fails and run the test again.” The runner starts disabled. Administrators can block it with `AllowTestRuns`.
- **Choose when to approve.** Solder shows the command and folder and asks before each run by default. You can allow repeats of the same command in this chat until reload. Changing a selected test requires fresh approval. Use **Forget** to clear remembered commands.
- **Follow up across files.** Solder can start independent jobs in parallel and resume a worker when rebuilding its context would take several steps. It checks the files and permissions again before reuse. Routine changes can stay with the main model. Use `/direct` to keep a task and its resumes with the main model.
- **Review each pass.** Review and Undo cover Solder’s edits separately for each pass. If an earlier edit or move could not run, Solder defers dependent changes. **Copy diagnostics** shows worker returns and reported cache use.

**Run only trusted tests.** Review the tests and their imports before approving. Imported code can change between runs, access files in the selected folder and make network requests. Failed or incomplete runs can send up to 4,800 characters of output to the model. Undo cannot reverse the effects of running code.

## 0.6.0 (2026-12-14)

Solder can inspect a saved HTML or SVG page, edit the source and check a new rendering in the same turn. You can ask it to look for clipped text or spacing problems without moving screenshots between windows.

1. Choose **Open Static Preview for visual inspection** on a saved file in a trusted local workspace or the chat’s scratch folder.
2. Choose **Inspect with Solder**, confirm an image-capable Tool model, describe the issue and press **Send**. This shares the entire 1024 × 768 image, even if you marked a smaller area. For coordinates or a passage alone, use **Add selection to draft**. If the status says Page text is included, close Page text to leave it out.
3. After edits to that file, Solder can inspect up to three new views in the same turn. Each request can bill for earlier views again. Stop or close Static Preview to end the inspection. For a read-only check, use `/plan` or `/review`.

**Scope and privacy.** Static Preview supports self-contained HTML and SVG. It skips interactive states and does not run scripts or fetch linked resources. Compare the result with your running page. Preview pixels stay in memory for that turn and cannot be replayed by Edit or Resume. The chat keeps labels, sent text and any coordinates. Ordinary image attachments still use local storage.

## 0.5.3 (2026-12-14)

Save a decision or finding once and choose when to share it. Open **⋯ → Project knowledge…** in a trusted local workspace to save, search, inspect, edit or forget a note for the current project or folder.

- **Check the source.** Link a note to the line under your cursor in a saved file. If the file changes, has unsaved edits or goes missing, Solder asks you to review the link before sending.
- **Control what goes into a chat.** Choose **Attach to this chat…**, check the note and recipient, then press **Send** in an idle chat. Remove the chip to leave it out. A stale note, changed folder or changed recipient stops the send. If another window deletes the chat while you’re working elsewhere, the rejected draft stays accessible without bringing back the deleted messages.
- **Keep chat history intact.** Delayed naming replies and retries respect newer turns. Renaming a chat from another window takes precedence over an automatic title.
- **Storage and privacy.** Notes are unencrypted in local VS Code profile storage and excluded from project exports. Keep secrets out. Sent text becomes part of chat history. Forgetting a note leaves copies in messages, summaries and forks intact.

## 0.5.2 (2026-12-14)

Use `/coordinate <task>` in a writable Tool chat to give two or three editors a shared plan and separate files. Describe the cross-file requirement in the command. A small change can still stay with the main chat.

- **Optional review.** Use `/coordinate --review <task>` to allow one extra billed request to check the combined saves. Expand the last editor step to see findings and missing evidence. The reviewer sees excerpts, so verify important changes yourself. Later edits need a fresh check.
- **Folder and chat safety.** Running edits stay in the folder where they started. Send, Review and Undo check that the target still matches what you saw. If another window deletes a chat during Send, a rejected draft can be recovered without sending it again.
- **Attachments.** Edit checks the combined image size and removes duplicates before changing history. If Edit or Delete cannot save, the original turn and pending attachments stay in place.
- **Project exports.** Both ZIP options exclude Solder's private storage, including chats, attachments and backups, even when it falls inside the exported folder. Check other project files for sensitive content before sharing.

Delegation must be enabled. Coordinated work supports 4–12 files and up to 6,000 characters of encoded task and shared context. Use text attachments or selections. Editors can incur additional charges.

## 0.5.1 (2026-12-10)

*Delegated subagents (`delegate`): Assist-first read-only scouts and scoped Tool-lane edit workers (`SIM-029`).*

- **Stop, Review and Undo.** Launched workers finish recording changes before a chat goes idle. Changes are checkpointed during the run. If recording fails, further work stops. After a crash, check any files marked as having an unknown outcome before continuing. Disjoint scopes use the working folder and resolved paths. Queued writes recheck permission, cancellation and file state. New files are created exclusively. If an editor cannot catch up with a changed file, Solder asks you to reload it. Undo checks for newer typing. Backups can remain on disk after chat deletion until size-based pruning removes them (5 GB by default). This keeps Undo available to other windows, forks and conflict copies.
- **Inspecting reports.** Expand a worker to compare its answer with a bounded list of observed tool results, including returned line ranges, partial searches, failed calls and clipping. A stopped, timed-out or interrupted worker keeps its recorded changes and reports incomplete status. Earlier narration is never substituted for a final answer.
- **Delegation cost and queueing.** Workers skip chat naming. A queued worker inherits the next free slot in order, with the 240-second timeout including queue time. Workers with a minute or less left at admission skip the request. Batches reserve room for reports before launch. Tool workers check an estimated 250,000 cumulative prompt-token budget before each request. Diagnostics and the latest answer include delegated Tool usage.
- **Read-only research & audit scouts (Phase A, `mode: "read"`).**
  - Tool-lane chats can now dispatch isolated `delegate` subagents for broad exploration, security/bug sweeps, and 4+-file multi-folder reads — keeping bulk raw file contents out of the main chat context and returning concise `path:line`-cited summaries.
  - Read scouts prefer the paired Assist model, then another allowed Assist model. With no Assist target or a policy-locked Tool model they use the current Tool model and spend Tool allowance. A failed Assist scout is never silently retried on the paid lane. Up to 4 Assist scouts run concurrently with FIFO queuing for larger fan-outs.
  - Strictly read-only, capped at 12 tool-call rounds / 240 s with a 14,000-character report ceiling, non-recursive (`maxDepth = 1`), and non-interactive (out-of-workspace reads are refused cleanly back to the parent instead of popping surprise approval cards).
- **Scoped edit workers (Phase B, `mode: "edit"`).**
  - Supports self-contained parallel multi-file edits on explicit, disjoint `paths` — always executed on the **Tool lane** (never Assist), up to 3 concurrent workers with FIFO queuing, capped at 18 tool-call rounds / 240 s.
  - Overlapping edit scopes serialize automatically in `Engine._batch` and at filesystem write time via `PathLock`. Up-front scope validation and runtime guards block writes/moves outside assigned paths, file/folder deletions (`remove_item`), and any approval-protected targets (outside the workspace, `.git`, `.vscode`, rules files), returning those items for the parent chat to handle directly.
  - Blocked automatically in global read-only mode (where `mode` and `paths` are omitted from the schema) and on turn-scoped `/plan` and `/review` turns.
- **Unified Review, Undo, live progress & accounting.**
  - Edit subagents store pre-edit backups under the parent chat's ID (`backupChatId`) and roll every `change` record into `meta.changes[]` (saved immediately, including partial changes written before Stop), wiring directly into step-level **Review** / **Undo**, turn-level **Review all** / **Undo all**, and turn fold change counts.
  - Parallel running subagents update their individual pending step lines inline with lane, tool-call count (deduplicated per call ID), active tool label, and elapsed timer without cluttering the chat dropdown.
  - Subagent token totals roll into the parent's session `tokens` / `assistTokens` without disturbing its context-window gauge or prompt-cache percentage. Active Tool-lane subagents pause background docs embedding and reset streamed `CacheDiscount` stretches to avoid skewing discount detection.
- **Prompt calibration (`SIM-029`).**
  - Added focused Tool-lane guidance (`DELEGATE_RULE`, omitted inside child subagents; Assist-lane `ASSIST_PINNED` unchanged) so 1–3 known files, symbol lookups, and small edits stay direct while multi-folder audits delegate in parallel. Omitted an optional `deep` escalation flag after live testing showed models eagerly toggled it on routine audits, bypassing Assist offloading.

## 0.5.0 (2026-12-10)

*Multi-chat concurrency and clearer, header-aware rate-limit backoff (`src/prompt.js` unchanged).*

- **Multi-chat concurrency.**
  - **Run multiple chats in parallel in the same window:** Switch to another chat (or start a new one, fork, compact, resume, `/plan`, or `/review`) without waiting for an in-flight reply to finish. Up to **4** Tool-lane chats can run concurrently per window; **Assist-lane chats do not count** toward that cap.
  - **Per-run isolation & write safety (`src/runs.js`, `WorkspaceTools.forChat`):** Each active turn runs on its own `Engine` instance and lightweight scoped `WorkspaceTools` clone — isolating working folder, per-chat scratch directory, attached-path allowlist, project skills, and pending diagnostics while sharing the root VS Code diagnostics listener, caches, and single `DocsIndex` SQLite handle. Reads run concurrently across chats, while overlapping mutating file calls (`edit_file`, `write_file`, `move_item`, `remove_item`) and Undo serialize through a FIFO path-level async lock (`PathLock`) with ancestor/descendant awareness and deadlock-free sorted multi-path locking.
  - **Background run discipline & routing:** Deleting an actively running chat stays blocked until stopped (idle chats can be deleted freely while others run). All active chat IDs stay pinned against store eviction, background docs embedding pauses while any Tool-lane run is active, workspace-folder additions wait until running chats finish so roots don't shift mid-turn, Live Preview auto-opens only for the focused chat (still refreshing an already-open preview in place), IPC actions (`stop`, `decide`, `previewApproval`, `unsteer`) carry `chatId` so clicks racing a chat switch target the intended run, switching directly onto a streaming chat flushes its full live buffer with `chatId` filtering, and the compact away banner summarizes additional background runs (e.g., `(+N more running)`) while prioritizing chats waiting for approval.
  - **Prompt-cache discount safety:** Overlapping billed Tool-lane runs drop in-progress streamed stretches via `CacheDiscount.resetStretch()` so interleaved upfront prompt pre-holds can't skew automatic discount detection, while self-contained per-request `used` verdicts still record normally.
  - **Multi-window deletion fallback:** Fixed deleted-chat fallback selection in `syncChat()` and delete handlers to explicitly exclude the removed chat ID so a stale index entry cannot reopen the closed chat.
- **Rate-limit handling & live countdown.**
  - **Clearer retry status with live 1 s countdown:** Distinct wording for HTTP 429 (`Rate limit hit — waiting to replenish (Xs)…`, ticking down locally in the webview every second and updating to `retrying now…` at 0 s without extra host IPC) and HTTP 503 (`Gateway busy; retrying (Xs)…`).
  - **Partial-remaining short-window resets & window rounding:** On HTTP 429 responses without `Retry-After`, falls back to the tightest depleted short-window `x-ratelimit-reset-*` header even when `remaining > 0` (such as when a large prompt exceeds what remains in a per-minute token bucket), while keeping daily/long-window exhaustion checks strictly at `remaining === 0`. Raised `MAX_RETRY_AFTER_MS` from 60 s to 65 s to accommodate minute-boundary rounding and allowed one additional retry when a 429 returns an explicit wait duration.
  - **Shared reactive per-model cooldown:** When a model hits a transient HTTP 429 wait, sibling concurrent requests targeting that same model pause through the recorded cooldown window (honoring Stop immediately) instead of colliding immediately and burning a retry attempt; unrelated models (including Assist-lane models) remain unaffected.

## 0.4.4 (2026-12-09)

*Reliability, security, streaming, preview, and multi-window hardening pass (`src/prompt.js` unchanged).*

- **Streaming, transcript, clipboard & editor actions.**
  - **Mid-stream live text sync:** Fixed a race where posting panel state mid-stream advanced the delta offset ahead of the webview (blanking or clipping streamed replies until completion), synced overlapping delta chunks safely, and forced a full live resync when the webview reloads mid-turn.
  - **Long-chat windowing:** Always includes and preserves `itemsHidden` when unchanged `items` are omitted over IPC, honors `itemsHidden === 0` so **Show earlier** / **Show all** neither vanishes nor immediately folds back, and resets transcript expansion whenever the active chat or compaction epoch changes.
  - **Source Control commit messages & Quick Fixes:** Fixed **Generate commit message** reading the configured endpoint and passing lane settings to `laneTarget()`, and kept pre-picked snippets in `fixDiagnostic()` when no `file:` text editor is currently active.
  - **Windows clipboard restoration:** Replaced the leading-NUL terminal-copy sentinel (which truncated to `""` on Windows `CF_UNICODETEXT`) with a printable random sentinel and tracked whitespace-only clipboard writes so `>_` / buffer fallback no longer wipes the user's clipboard.
  - **Terminal Bridge, Settings, Setup & pet polish:** Joined raw terminal output tails *before* stripping ANSI escapes so split colored localhost URLs are still detected; prevented exited terminal commands from lingering in the **Open localhost** chip; preserved extracted middle failure snippets under `maxChars` truncation; gated Guided Setup checks against stale/navigation aborts and moved `policy.gate()` ahead of 30 s timers; validated explicit Settings tab switches (even while already open), aborted in-flight connection checks on close, rejected blank `embedBudget`/`embedRate` entries (instead of saving `0`), and enforced live `policy.locked()` checks when policy refreshes while Settings is open; restored typed `/plan`/`/review` text on early send bailouts and checked missing working folders before `/review fork`; and fixed the pet timer so consecutive step + turn errors can't leave it stuck in the error pose.
- **Live Preview, Markdown rendering & Paste in terminal safety.**
  - **ReDoS & CSP hardening:** Eliminated exponential backtracking in Live Preview's Markdown link/image URL regexes; stripped leading UTF-8 BOMs across disk reads, Markdown preview, and HTML preview; expanded HTML structure scanning to skip `<title>`, `<xmp>`, `<noscript>`, and `<iframe>`, track attribute quotes strictly after `=`, and prepend a real `<head>` wrapper whenever text or unexpected tags precede `<head>`; injected Solder's `<base href>` whenever a document's `<base>` tag has no usable href (and supported unquoted `href`); prevented `data-src` from intercepting script cache-busting; and blocked backslash/mixed-slash protocol-relative Markdown URLs.
  - **Preview reload races & attribution:** Separated in-place reload counters from `openFile()` sequences and cleared pending reload timers up front so debounced reloads can't cancel an in-flight open; fell through to sibling-asset reloads when auto-opening another previewable asset is skipped; verified `currentInfo().full` matches the edited file before appending `SIM-028` Live Preview notes; and matched uppercase `.HTML`/`.MD` extensions in Explorer/editor context menus.
  - **Chat Markdown & PowerShell paste:** Preserved `<ol start="N">` on continued numbered lists, split table cells while respecting `\|` escapes and inline backticks, excluded `\x00` from localhost URL detection, and treated PowerShell `#` comments starting after `|`, `)`, `=`, `,`, `[`, and `]` as comments inside `bracesBalance()`.
- **Engine, gateway, Assist parser & lanes.**
  - **Preventing truncated tool calls:** Rejected trailing non-whitespace in `decode()`, required fenced Assist JSON requests to end cleanly at EOF, a closing fence, or the next opening fence (otherwise salvaging the full fenced body instead of accepting a truncated prefix), and flagged trailing unmatched tokens in `tool_code` call syntax as broken.
  - **Prompt-cache & gateway accuracy:** Bounded streamed `CacheDiscount.record()` stretches against upfront gateway prompt pre-holds on growing chats, ignored request-count buckets and cross-bucket single `used` headers, and discarded impossible discount shares (`> 1.05`); lowered cached runaway `trim()` target to `compactAt`; honored short `Retry-After` headers and epoch reset timestamps on 429s; stopped marking pre-write transport resets (`ECONNRESET`/`EPIPE`/`ECONNABORTED`/`ETIMEDOUT`) uncertain; separated colliding integer tool-call indices with distinct IDs and skipped non-object stream entries; flushed buffered final SSE events on EOF; capped total outbound encoded image bytes at 6.5 MiB (newest kept, resolving each URL once); harvested settled folder-rule `keep` notes on stopped ahead-reads and cleared `agentsSeen` in `removeTurn()` when rule-bearing turns are removed; and required a separator after the Assist prefix in `assistTwin()`.
- **Workspace tools, workers, Review, Outline & persistence hardening.**
  - **Tools, Undo & workers:** Checked `mayRead()` on pathless workspace-symbol hits before opening external files; re-read raw disk bytes with stable before/after stat in `freshen()`; hashed raw file bytes (`b:` prefix) in copy-Undo `stampOf()`; prevented `saveOrRevert()` from rolling back concurrent user typing; verified moved items exist and reversibly staged occupied targets before trashing in Force-Undo; switched `replace_all` line numbering to a single O(N) pass; included embedding `dims` in the worker vector slab cache key and validated `slab.dims` on reuse; kept disposed worker slots permanently shut down against queued tasks; attributed move → edit → remove items back to their original path in Review; and made TwinCAT smallest-enclosing XML span lookup O(1).
  - **Keys, policy, locks, docs index & ZIP export:** Serialized `SavedKey` reads/writes and re-verified the raw record across legacy two-key migration to prevent concurrent cross-gateway mispairing; failed closed in Windows Group Policy loading when a recognized Solder policy value uses an unsupported `.reg` encoding; gave newly created empty lockfiles a 2 s grace window with content re-checks before stale removal and failed closed on lock timeouts for chat files and project lists; stopped treating non-`ENOENT` stat/read errors in chat `settle()` as permission to overwrite newer history; preserved user-edited conflict copies by allocating a new ID when a prior copy's hash changed; blocked creating or writing `.solder/project.json` through symlinks/junctions or over unreadable existing metadata; threw on `.docx` archives missing `word/document.xml` so refresh preserves indexed passages/vectors; re-verified ordered passage IDs and `PassagesHash` inside the shared-cache import write transaction; stopped paid embedding batches when heartbeat detects lease loss; fell back to keyword BM25 results on vector worker timeout instead of allocating synchronously on the extension host; and used PID + random hex exclusive (`wx`) temp files for concurrent ZIP exports.
- **CI:** Added `media/pet.js` to the syntax check in `.github/workflows/tests.yml` and fixed the blank-message error log fallback in `.github/workflows/marketplace.yml`.

## 0.4.3 (2026-12-09)

- **`xhigh` (`XHigh`) thinking effort level.**
  - Added `xhigh` alongside `low`, `medium`, and `high` across all Tool models: the composer effort pill (distinct active tint and right-aligned tooltip for narrow sidebars), **Settings → Connection → Effort**, `/effort` (including prefix match `/effort x`), Command Palette **Set this chat's effort**, `solder.effort`, and Windows Group Policy / Intune (`Effort` in `policy/Solder.admx` and `policy/en-US/Solder.adml`).
  - Exported shared `EFFORT_LEVELS` in `src/engine.js` and updated `effortOf()` and `higherEffort()` so one-turn `medium` workflow floors (`/plan`, `/review`) never downgrade `high` or `xhigh`. Low remains the default; tooltips and docs note that some endpoints map `xhigh` to `high`.
  - Updated `src/gateway.js` JSDoc typing (`reasoning_effort` passes through unchanged) and synced `README.md`, `docs/POLICY.md`, `docs/REFERENCE.md`, and `docs/DESIGN.md`.
- **Release packaging & Group Policy release assets.**
  - Updated `build/vsix.js` to output `gremnar.solder-<version>.vsix` (`<publisher>.<name>-<version>.vsix`) while keeping the Marketplace extension identity `gremnar.solder` unchanged.
  - Updated `.github/workflows/marketplace.yml` and `.github/workflows/tests.yml` to verify the exact `gremnar.solder-<version>.vsix` filename and require `Solder.admx` and `Solder.adml` on every published GitHub release, and documented the policy in `AGENTS.md`, `CONTRIBUTING.md`, `README.md`, and `docs/DESIGN.md`.

## 0.4.2 (2026-12-07)

- **One-time Live Preview status note in edit results (`SIM-028`).**
  - When `write_file` or `edit_file` opens or live-reloads a file in Live Preview, Solder now appends a concise, first-person-safe note directly to that tool result telling the model the file is already visible and refreshes automatically on subsequent edits (and noting that HTML/SVG previews block external network/CDN loads so styles, scripts, and assets stay inline or local).
  - Emitted only when Live Preview actually opens or reloads (bounded by a 1.5 s timeout; silent when `autoPreview` is off, the tab was dismissed, or the file was auto-skipped), capped to once per previewed file per compaction epoch (inherited across `/fork` and reset on compaction). Adds zero tokens to `systemPrompt` and keeps Tool-lane prompt prefixes strictly append-only.
- **Bundled `solder:help` self-reference groundwork.**
  - Added a compact built-in reference manual (`docs/REFERENCE.md`, packaged inside the `.vsix`) covering Live Preview's offline CSP rules, Markdown rendering, Terminal Bridge, workspace tools and approval boundaries, per-chat scratch folders, Projects, Skills, Docs search, Tool/Assist lanes & prompt caching, slash commands, and Group Policy keys.
  - Resolved read-only virtual path `solder:help` (and aliases `solder:docs`, `solder:reference`) inside `read_file`, `search` (including `context_lines`), and `symbols` with zero approval prompts, clean virtual path labels (no local install-path leakage), and read-only refusal on all mutating tools — without polluting user `docsFolders` search results. *(The one-line `systemPrompt` pointer remains held pending live-gateway verification.)*
- **Docs:** Added the `AutoPreview` policy row to `docs/POLICY.md`.

## 0.4.1 (2026-12-05)

- **Live Preview & Integrated Browser handoff (`SIM-027`).**
  - **Built-in Live Preview for HTML, SVG, and Markdown:** Preview workspace or scratch `.html` / `.htm` / `.svg` / `.md` / `.markdown` files in one reusable tab inside your existing editor group (without splitting your layout) via the right-click menu (**Preview in Solder**), chat step/path actions, or the **Preview** button on HTML/SVG/Markdown code blocks. When Solder creates or edits a renderable HTML, SVG, or Markdown file (skipping server templates, unbuilt bundler shells, and internal rule/skill/changelog files; configurable via **Settings → Advanced → Live preview**, on by default, and enforceable via Group Policy / Intune `AutoPreview`), the preview opens and live-reloads automatically — with a local-only CSP error bridge for HTML/SVG that captures runtime console/page errors into a composer chip, and strict zero-JS XSS-safe GFM rendering (headings, tables, task lists, GitHub alerts, local images, front matter) for Markdown.
  - **Integrated Browser handoff for local dev servers:** Detects localhost server URLs appearing in terminal output and surfaces an **Open localhost** action above the composer (and routes localhost links in chat directly to VS Code's Integrated Browser in your active editor group).
- **Streaming, UI & chat-storage performance.**
  - **Linear-time streaming & incremental Markdown rendering:** Eliminated O(N²) hot loops in tool-argument path inspection (`ChatStream._pathOf`), Assist streaming visibility parsing, and live-delta IPC (`postLive` now sends deltas instead of resending the entire reply on every chunk, and the webview freezes completed Markdown blocks instead of re-parsing the whole answer on every animation tick).
  - **Hidden-panel pause & stable scroll window:** Pauses webview posting, editor context updates, and pet canvas animation while the Solder side bar is hidden; steps the long-chat item window in chunks to avoid per-step DOM churn and scroll jumps; coalesces per-batch chat saves; prunes oversized pre-compaction write arguments and raw payloads; and caches Projects page reads by file mtime.
  - **Uncapped async chat search & bounded caches:** Chat search now runs asynchronously across all workspace chats (no longer capped at the newest 100) using a pre-lowercased, memory-capped search index with request cancellation; `ChatStore` bounds loaded chat memory with LRU eviction while pinning active chats, eliminates duplicate startup/refresh reads, and refreshes project names and discovery asynchronously without stalling on unreachable network shares.
- **Built-in `node:worker_threads` isolation & non-blocking tools.**
  - **Off-host worker execution with hard timeouts:** Added a zero-dependency `node:worker_threads` runner (`src/worker.js`) with instant worker termination on timeout or cancellation. Offloads JavaScript/Office regex search (eliminating ReDoS stalls), SQLite inspection, Office zip/XML extraction, and hybrid semantic vector scoring (with a 128 MiB slab cap and paged SQLite fallback) off the VS Code extension host.
  - **Faster, safer workspace tools:** SQLite previews never execute views and cap row counts and cell sizes in SQL; `symbols` references skip opening files beyond the 100-line preview limit; symbol providers respect a shared deadline and abort signal; TwinCAT/XML outlines run in a single O(N) pass; `freshen()` memoizes disk/editor snapshots; and Settings polling only refreshes the active tab without blocking on network `statSync` calls.
- **Prompt-cache & dual-lane reliability.**
  - Hardened cache-discount detection with higher sample thresholds and 2-sample hysteresis; pinned cache settings per compaction epoch; skipped redundant mid-turn `systemPrompt()` rebuilds; memoized content-addressed image data URLs; added incremental `prefixHash` caching for Assist carry-overs; locked Assist→Tool fold decisions so prefixes stay stable; and prevented uncertain retries from double-posting stateful Assist sessions.
- **Multi-window, docs index, Terminal Bridge & security hardening.**
  - **Atomic multi-window state:** Added recoverable lock files around concurrent chat saves and project-list updates; keyed pending project-chat handoffs per folder + request ID so simultaneous launches never clobber each other; consolidated API keys into a single atomic SecretStorage record (with automatic migration); enforced strict `.reg` parsing and locale-independent Registry absence verification in Group Policy loading; and added full-write looping in ZIP export.
  - **Docs index & embeddings resilience:** Added heartbeat-renewed cross-window embedding leases, fail-closed damaged-zip handling (preserving paid vectors on half-saved Office files), transactional passage revalidation on commit, shared-cache blob verification, and atomic SQLite migration.
  - **Terminal, preview & undo edge cases:** Replaced quadratic backtracking in terminal error and escape-sequence parsers with linear forward-only scanners; enforced async 5 MiB caps and sequence guards in `PreviewHost`; serialized clipboard capture during buffer fallback; fixed SCM commit-box race conditions; preserved pre-move paths when a moved file is subsequently removed; and hardened `undoStatus()` and `git check-attr` error handling.

## 0.4.0 (2026-12-05)

*Milestone release marking true prompt-cache usage across the Tool lane (append-only prefixes, per-epoch pinning, warm compaction, warm `/fork` / `/plan` / `/review`, cache hit telemetry, and automatic `225k` compaction / `50` round defaults), alongside Terminal Bridge, the composer header bar, and multi-million-token chat performance landed across `0.3.25`–`0.4.0`.*

- **Semantic `symbols` references polish (`SIM-026`).**
  - **Live buffer previews everywhere:** `symbols` (`references` and `definitions`) now resolves preview lines from live VS Code documents — including unsaved edits — across the workspace, per-chat scratch folders, configured docs/skills folders, and attached files (fixing blank dangling colons on scratch-file hits). When a hit lies outside readable roots or cannot be read, Solder reports `(outside the workspace …)` or `(preview unavailable)` explicitly instead of an empty trailing colon.
  - **Declaration vs. reference labels:** `references` now queries VS Code's definition provider in parallel with the reference provider, tagging matched sites as `[declaration]` and other hits as `[reference]` under a neutral `name — N locations in M files` summary so the model can tell where a symbol is declared and how it is used in one turn without follow-up reads.
- **Clickable scratch file links & right-click `Save copy to…`.**
  - **Open scratch links directly from chat:** Clicking or right-clicking `scratch/<file>`, `scratch/<chatId>/<file>`, or a bare scratch filename in chat messages now resolves against the shown chat's scratch folder (after checking the workspace first, with symlink-safe containment blocking `../` traversal).
  - **`Save copy to…` in the file link menu:** Right-clicking any workspace or scratch file link in chat now includes **Save copy to…**, defaulting the native Save dialog to the chat's working folder and saving the live editor buffer (including unsaved edits) when open, or copying the file bytes directly from disk.

## 0.3.27 (2026-12-05)

- **Long-chat UI & save performance (multi-compaction / multi-million-token chats).**
  - **Lazy step outputs & cached transcript IPC:** `items()` now sends a lightweight `hasOutput` boolean per tool step instead of shipping up to 6,000 characters of every historical tool output on every `post()`, fetching step output on demand only when expanded. Tool-call metadata is cached per call object, and composer/menu updates (changing effort, attaching chips, switching models, changing folder) omit unchanged `items` over IPC and skip transcript redraws completely.
  - **Windowed transcript + `content-visibility: auto`:** Long chats now mount the active compaction epoch (or latest 40 items) by default with **Show earlier** / **Show all** controls at the top (preserving scroll position), and apply `content-visibility: auto` to transcript blocks so offscreen turns skip layout & paint.
  - **Non-blocking metadata saves & pre-compaction pruning:** Effort, model, folder, and rename updates post to the UI immediately before flushing to disk; `ChatStore.write()` now serializes `messages` in a single pass instead of twice; and compaction caps unreachable pre-compaction tool tails at 6,000 chars and strips pre-compaction thought signatures so multi-compaction chat files stay lean on disk.
- **Composer header bar & Terminal Bridge polish.**
  - **Working folder & actions above the composer:** Moved the working-folder selector (with subfolder reset `✕`) and contextual terminal **Fix** / **Explain** buttons into a slim collar bar above the input box — folder on the left, actions on the right — reserving the input box's chip row cleanly for attachments and editor context. Also fixed the error-accent variable on failed terminal chips and the `>_` error indicator (`--bad`).
  - **At most one terminal chip (latest wins):** Attaching terminal output (auto-captured, `>_` button, right-click menu, or terminal selection) now always replaces any existing terminal chip instead of stacking duplicates above the composer.
  - **Show what ran on the chip & preview:** Terminal chips and `>_` tooltips now include a compact snippet of the command that ran (e.g. `Terminal · get-datee · exit 1 · 6 lines`), alongside `Command:` in the attachment body and expanded PowerShell error matching (`The term '...' is not recognized`, `+ CategoryInfo`, `+ FullyQualifiedErrorId`) for hover summaries.
  - **Windows PowerShell xterm buffer fallback:** When VS Code's `execution.read()` stream or `execution.commandLine` comes back empty (e.g. Windows PowerShell 5.1 without rich `OSC 633;E/C` hooks, fast ConPTY bursts, or commands run before Solder opened), Solder strips prompt prefixes / separates glued PowerShell errors and recovers the command and output from VS Code's active terminal buffer without stealing focus or clobbering the clipboard. Hollow captures with neither command nor output no longer auto-attach an empty chip.

## 0.3.26 (2026-12-05)

- **Prompt cache protection, warm compaction & cache telemetry.**
  - **Chat-ID-free `systemPrompt` & warm-cache `/fork`:** Moved the Tool-lane per-chat scratch path out of `systemPrompt` into a once-per-epoch context note on the user turn so chats in the same workspace share a byte-identical system prompt and `/fork` inherits the parent chat's warm KV cache on step 1 while getting its own isolated scratch folder.
  - **Per-epoch prefix pinning:** While prompt caching is active, Tool-lane chats pin message `[0]` and tool definitions per compaction epoch so mid-chat edits to `AGENTS.md`, skills, docs, or rules never bust the prompt cache. External updates are delivered once as a compact section delta on the next user turn; security-sensitive `readOnly` toggles, newly added docs folders, and compaction refresh the snapshot immediately.
  - **Warm-prefix Tool compaction fallback:** Free Assist twins are still tried first when compacting; when a Tool model compacts itself while caching is active, it appends a no-tools summary prompt onto the existing warm cached prefix (preserving full verbatim history instead of a truncated transcript), falling back cleanly to the cold transcript summarizer if needed.
  - **Cache hit % & drop diagnostics:** Displays `X% cached` in the Tool chat footer, estimates cache savings from the gateway's measured discount in the status bar tooltip and **Copy diagnostics**, and logs sharp consecutive-step `Cache drop:` events with elapsed idle time.
  - **Wider cached limits & automatic `50` / `30` max rounds:** While prompt caching is active, `solder.maxRounds` automatically defaults to **50** (vs **30** uncached, with **Reset to auto** in Settings → Advanced when customized), single/batch tool caps widen to **60k / 180k** chars, inline attachments widen to **80k** chars, and the Assist → Tool switch prompt threshold widens to **60k** tokens.
- **Warm-cache `/plan` & upgraded `/review [fork] [base]`.**
  - Added `/plan [task]` (standalone or inside an existing chat) enforcing turn-scoped read-only execution without mutating `systemPrompt` or `tools`, so transitioning from `/plan` to implementation keeps the entire prompt cache hot.
  - Upgraded `/review` to enforce read-only execution, accept any git base ref (`/review main`, `/review HEAD~3`), and support `/review fork [base]` to fork the active chat (inheriting its warm KV cache) for a fresh adversarial review pass. Cached Tool `/plan` and `/review` turns also receive a one-turn `medium` effort floor (respecting org locks and never downgrading `high`).
- **Terminal Bridge Phase 2.**
  - **Error-aware middle truncation & cached budget:** Large terminal logs now extract high-signal failure context blocks (test assertions, compiler errors, stack traces, and Windows PowerShell errors) from omitted middle lines instead of blindly dropping the middle, with a wider **24k** char budget while prompt caching is active.
  - **Composer `>_` Terminal button & shell-integration fallback:** Added a terminal attach button beside the paperclip that grabs any active terminal selection first (working even when VS Code Shell Integration is blocked or unavailable) or attaches the last captured command, and reports shell-integration availability in **Copy diagnostics**.
  - **One-click `Fix` & `Explain` chips:** Failed terminal chips above the composer now show inline **Fix** (hidden in read-only mode) and **Explain** buttons for single-click red → green debugging loops.

## 0.3.25 (2026-12-04)

- **Append-only prompt caching mode (`solder.promptCaching`) & Group Policy `PromptCaching`.**
  - Added a **Prompt caching** setting (`Auto` | `On` | `Off`, default `Auto`) under **Settings → Advanced → Cost** (and matching Windows Group Policy / Intune `PromptCaching` `REG_SZ` policy in `policy/Solder.admx` and `policy/en-US/Solder.adml`), showing the live detected gateway cache-discount verdict.
  - When prompt caching is active (`On`, or `Auto` with a discounted gateway detected), Tool-lane chats keep the prompt prefix strictly byte-for-byte append-only until compaction: skips mid-chat result trimming (`trim`), skips superseding earlier reads (`supersedeReads`), keeps earlier `thought_signature` (`extra_content`) fields, keeps earlier attached images at full detail, and keeps `writtenOver` wording stable across turn boundaries. When off or unverified, all existing uncached token-saving behaviors remain active.
  - **Automatic `225,000` / `100,000` compaction default.** Whenever `solder.compactAtTokens` isn't explicitly set by you or your organization (`CompactAtTokens`), auto-compaction automatically defaults to **225,000** tokens while prompt caching is active and **100,000** tokens when off. Includes a one-click **Reset to auto** button in **Settings → Advanced → Cost** when a custom threshold is set, and reports prompt caching status in **Copy diagnostics**.
- **Three new pixel pets (`/pet`): Bloop, Spark, and Pip.** Join Bit, Mote, and Pippin with three new animated desk companions — a bouncy slime (`Bloop`), a hovering electric wisp (`Spark`), and a tiny chick (`Pip`) — selectable via `/pet` or the pet switcher.

## 0.3.24 (2026-12-03)

- **Move chats into and out of projects.** Drag and drop chats directly between project groups and **Other chats** in both the chats dropdown and the **Projects** screen, or right-click any chat and pick **Move to project…** / **Remove from project**. Moving a chat aligns its working folder with the target project (preserving subfolders already inside it) and refreshes the active project's rules and skills right away.
- **Reliable new-chat launch on newly created projects.**
  - Launching a new chat (or opening an existing project chat) in a project outside your single-folder workspace now survives VS Code's single-to-multi-root extension host restart and lands straight into that chat instead of dropping back to the previous chat.
  - Launching a project chat now also works from an empty VS Code window (**Open folder** prompt) and offers **Open in new window** alongside **Add to workspace**.
  - Renaming a new project on its page and immediately clicking **New chat in this project** no longer swallows the click during the `"Saved."` notice update.
  - Added a **`+`** button on every project header and a clickable **New chat in \<project\>** action for empty projects inside the chats dropdown, **Start a chat** links for empty projects on the Projects screen, and a clickable project badge on the welcome screen for new project chats.
  - Hardened project folder loading with a `realpathSync` fallback for virtual/DFS shares and automatic 60-character truncation for long auto-derived folder names.
- **Fix: `changes` pathspec under Windows 8.3 short paths.** Resolved canonical paths when computing git-relative scopes so `changes` works reliably on Windows accounts with short-name (`~1`) paths.

## 0.3.23 (2026-12-03)

- **Undo at will (even after signing or later turns).** Single-step **Undo** and turn-level **Undo all** no longer dead-end when a file changed after that step (such as Authenticode-signing a PowerShell script or rolling back several turns up). Unchanged files still undo immediately; modified files show a confirmation modal with **Undo anyway** and **Review diff** (and **Undo unchanged only** on mixed tasks), specifically calling out when only an Authenticode signature block changed.
- **Terminal Bridge (Phase 1).** Still zero shell execution (Solder never presses Enter): VS Code's Terminal Shell Integration now captures command output with ANSI/OSC stripping and head+tail truncation for large logs, automatically surfacing a removable **Terminal chip** above the composer whenever a command pasted via **Paste in terminal** finishes or any command exits non-zero. Also adds a **Solder** right-click menu in VS Code's terminal (**Fix terminal error**, **Explain terminal output**, **Add terminal output to chat**) and Command Palette **Attach last terminal command output**.
- **IDE-native quick wins.**
  - **Lightbulb Quick Fix (`Ctrl+.` → Fix with Solder)** on editor lines with errors or warnings.
  - **Explorer right-click on files → Add to Solder chat** (supports multi-select).
  - **Source Control Generate commit message** (`$(sparkle)` button in the Git Source Control bar) using hardened `git` and preferring a free Assist twin when available, filling VS Code's commit box directly.
- **Git `base`, `log`, and `blame` in `changes`.** The `changes` tool now accepts optional `base` (merge-base PR review diff + commit list against a branch, tag, or commit such as `main`), `log` (last 1–50 commits), and `blame` (line-by-line blame on a file/line range, capped at 200 lines) — all on hardened direct `git` with strict ref validation.
- **Per-chat scratch folder.** Each chat now gets its own lazily created scratch folder (`globalStorageUri/scratch/<chatId>/`, auto-deleted when the chat is deleted) for throwaway scripts, SQL queries, or analysis notes without dirtying `git status` or triggering outside-workspace approval prompts. Configurable in **Settings → Advanced → Storage → Scratch folder** (`solder.scratchFolder`) and enforceable via Group Policy / Intune (`ScratchFolder`) so you can keep drafts outside `%APPDATA%` on AppLocker PCs.

## 0.3.22 (2026-12-02)

- **Pet animation pacing & mid-turn failure feedback.** Each distinct activity on the pet (`reading`, `searching`, `writing`) now holds for at least 1.6 s (queued up to three beats) so fast reads, searches, and edits are clearly visible before returning to thinking or done, while urgent states (approval cards, fatal errors, Stop) still preempt immediately. Real mid-turn step failures (excluding declined, skipped, or stopped steps) briefly flash red on the working status line with plain-English wording and trigger the pet's error reaction before carrying on.
- **Search past chats & live status dots.** The chats dropdown now includes a search bar that filters titles immediately and searches across past user messages, answers, and step summaries (never raw tool output) with match snippets, plus colored status dots for chats that are working, waiting for approval, or finished/failed while you were looking elsewhere.
- **Notify when away.** On by default (toggle under **Settings → Advanced → Notifications**, and enforceable via Group Policy / Intune `NotifyWhenAway`): shows a VS Code notification with an **Open Solder** action when a reply finishes, pauses at the step limit, fails, or needs approval while VS Code isn't focused or Solder's side bar is hidden.
- **Code-block `Save` & Markdown table `Copy for Excel`.** Fenced code blocks now offer **Save** beside **Copy** (and **Paste in terminal** on shell blocks) using VS Code's native Save dialog, and rendered Markdown tables offer **Copy for Excel** (tab-separated values).
- **Adaptive cache-discount Tool trimming.** Solder now watches response rate-limit headers against reported `cached_tokens` to detect whether your gateway discounts cached prompt tokens, keeping tight trimming (`12k / 2k`) on uncached gateways and automatically widening earlier-turn retention (`30k / 10k`) when a real discount is measured.
- **Files, SQLite & Assist parser improvements.**
  - `read_file` automatically opens SQLite databases (`.db`, `.sqlite`, etc.) read-only via Node's built-in `node:sqlite` and shows table/view schemas, row counts, and sample rows.
  - Lossless legacy Windows-1252 / ANSI file decoding and write preservation (upgrading cleanly to UTF-8 only when new non-ANSI characters are added, instead of introducing replacement characters).
  - `.ps1xml` XML-comment Authenticode signature blocks (`<!-- SIG # Begin signature block -->`) are now folded across `read_file`, docs indexing, and `changes` diffs.
  - Assist parser fallback for Python-style `tool_code` function calls (`read_file(...)` / `print(default_api.read_file(...))`) inside fenced tool blocks without mistaking ordinary Python code in answers for tool calls.

## 0.3.21 (2026-12-01)

- **Substantially fewer tokens on both lanes.** Earlier completed turns no longer carry large raw file dumps, repeated `changes` or `symbols` outlines, or resolved `edit_file` error dumps into every later step, and completed Tool turns drop their internal thinking signatures once a turn finishes (keeping them whenever a turn is still open or paused). On Assist models, cold-start carry-overs after a lane switch or session reset now shorten older results first instead of sending the whole raw transcript, and dead or idle sessions recover without extra 502 retries.
- **Effort defaults to `low`, with clearer token reporting.** New chats start at `low` effort instead of `medium` (you can still pick `medium` or `high` any time with `/effort` or the bar). `/tokens` now reports thinking tokens even on endpoints that include them only in `total_tokens`, shows cached prompt tokens when reported, and counts earlier-turn images at their low-detail size.
- **Dual-lane controls and UI polish.**
  - `/assist` and `/tool` switch directly between your Tool and Assist lanes (and the model menu now groups Tool and Assist models separately, noting that free Assist usage depends on your gateway).
  - The `Assist` badge stays visible in narrow sidebars instead of being cut off with the model name, and the footer shows `in context` only for the active lane.
  - Compaction dividers can be expanded to inspect the saved summary, and approval cards and errors appear immediately without waiting for the word fade-in timer.
- **Fewer wasted tool round trips.** Better `edit_file` mismatch recovery and indentation handling; cleaner `symbols` references, `search` glob/cap handling, `find_files` folder lookup, workspace `problems` sorting, and PowerShell / Structured Text / XML / Python / SQL outlines; faster skill loading with YAML comment and UTF-16 support; and stronger Assist reply parsing for multi-block, CRLF, and trailing-prose replies.
- **Docs index and multi-window hardening.** Safer concurrent docs index writes and retries across windows, per-chat tracking when pausing background embeddings during a Tool run, and fixes for interrupted mid-turn lane switches and undone edits.

## 0.3.20 (2026-11-27)

- **More in the Command Palette.** Type *Solder* in the Command Palette for what the slash commands and the panel's bar do: **Rename**, **Fork** and **Summarise this chat**, **Review changes since the last commit**, **Attach files to the next message**, **Switch this chat's model** and **Set this chat's effort** (each a list to pick from), **Open settings**, **Projects**, and for the pet, **Show or hide the pet** and **Choose a pet** (Bit, Flux or Wisp, its corner on or off, or hiding it). Each brings Solder's panel up first, so you see what it did.

- **Images, for Tool models.** Paste a screenshot into the box, or attach a PNG or JPEG with the paperclip, and the model sees it with your message. Every image costs about 1,100 tokens whatever its size, and is sent again with each step like the rest of the chat; it goes at full detail during the task it came with, and at low detail (about 300 tokens) in later ones. A big screenshot is made smaller (a JPEG no more than 2,560 pixels across) before it goes, which only makes it quicker to send. Assist models read text only, so Solder won't send an image to one: it says so and puts your words back in the box. Images are kept in Solder's storage, not in the chat file, and removed 90 days after they were last attached; one that's gone is named in its place. While Solder is working, an image waits above the box for your next message (what you add mid-reply goes as text).

## 0.3.19 (2026-11-26)

- **A pet, if you'd like one.** `/pet` shows a small pixel companion over the chat's top right corner, and `/pet` again hides it. There are three, each with a corner of its own: **Bit**, a robot at a workbench (`/pet bit`), **Flux**, a cat on a shelf (`/pet flux`), and **Wisp**, a ghost in a night sky (`/pet wisp`); `/pet corner` takes the corner away or gives it back. It acts out what Solder is doing: a thought bubble while the model thinks, a book for reading, a magnifying glass for searching, a laptop while a file is written, a question mark when Solder asks you something, a hop when the reply is done, and a nap after five quiet minutes. It's off until you ask for it, and your choice is remembered. Messages pass under it and it takes no clicks; it's hidden in Settings, the setup and Projects, and in a very narrow panel. With reduced motion turned on in your system it holds a still pose. It's drawn in the panel from a few hundred lines of code, with no image files: nothing about it is sent to the model, and it uses no tokens.

- **Docs folders skip what can't be a document.** Files with a binary extension (images, archives, programs, and build output such as `.o`, `.rlib` and `.rmeta`) are now left out as the folder is walked: not looked at, not kept in the index, and not counted toward a folder's 20,000-file limit, which a build's output could fill before the documents were reached. Folders that mark themselves as a cache (a `CACHEDIR.TAG` file, as Rust's `target` folder has) are skipped whole. Anything like that already in your index goes on the next refresh.

## 0.3.18 (2026-11-26)

- **Fix: a big docs folder you'd removed could freeze VS Code for an hour, on every start.** Fourteen days after a docs folder leaves your settings, Solder clears it out of its docs index. It did that one file at a time, and each file meant reading every passage in the index, with nothing else able to run meanwhile. A folder of 24,000 files took about an hour, the panel looked frozen throughout, and since nothing was kept until the end, every window load started it again. Each passage's file is now kept in a small indexed list, so finding a file's passages is immediate; a folder is cleared a batch at a time, with VS Code free between batches; and what's done is kept, so a reload carries on from there. Forgetting 3,000 files went from 9 seconds of frozen window to a third of a second. Updating a changed file in a large index is faster for the same reason. An index made before this gets its list filled in once, in a single pass.

## 0.3.17 (2026-11-26)

- **Tool models look at everything they need in one reply.** The instructions said "up to 8 reads" a reply, and a current model held to it: a rename across 25 files and a question needing 16 files read each took extra replies. Without the limit it did each in one, with 37% fewer tokens on the rename and the rest of the live tests unchanged. Reads in a reply now also run eight at a time, not four.

- **Fix: some models sent a second whole-file write with no text.** To save tokens, Solder sent an earlier task's long `write_file` and `edit_file` calls without their text. Some models copy the shape of their own earlier calls, so in a follow-up turn they sent `write_file` with a path and no content: it failed, and cost a round trip each time. Those calls now go as they came. Measured on such a model, a chat that writes two files and then changes the first: before, 0 of 4 runs passed, at 8.5 requests and about 33k input tokens; now 4 of 4, at 6 requests and about 25k. A long chat is still kept in bounds by its summary.

## 0.3.16 (2026-11-26)

From an eight-reviewer engine review (2026-11-25), step 1:

- **Assist models: a reply that says what it will do but sends nothing is asked once to send it.** An Assist model sometimes ends with "I'll inspect the function first." and no request, so nothing ran and the turn ended as if done: the most common way an Assist task failed in the live tests. Solder now answers such a reply once a turn, for free, asking for the request (or the answer, if it's done). Never after Stop, at the step limit, or with a message of yours waiting.
- **The problems check after a change tells the truth.**
  - A file that isn't open in a tab is checked too, in a background tab that's closed again: some languages (TypeScript among them) check only files in a tab, so a broken edit there used to look clean.
  - A reply's edits and writes are checked together, once, after the last of them, so several writes no longer wait one after another, and a file isn't checked before the rest of the reply is written.
  - A code file that nothing in VS Code checks (a PowerShell script with no PowerShell extension, say) says so once, so the model doesn't take silence for "no errors".
- **search takes a file or folder (`path`), and can list just the matching files (`files_only`).** A long attached file or paste is saved outside the workspace, where search couldn't reach it: finding one line in a 5,000-line log took several reads. Now it's one search, with the same approval rules as reading.
- **A file written whole replaces the task's earlier reads of it**, so the old copy isn't sent again with every later step (fewer tokens on the Tool lane).
- **Search around a match in minified code shows the match**, not the first 300 characters of the line.
- **Fix: two Undo backups made at the same moment for files of the same name** (in different folders) could overwrite each other, so one Undo put back the other file's text.
- **Fix: symbols never found a PowerShell `$variable`** by name, and `Get-Uptime` also matched inside `My-Get-Uptime`.

Step 2:

- **An outline for files VS Code can't outline.** For a PowerShell script with no PowerShell extension, Structured Text or SCL, a TwinCAT or other PLC XML export, a batch file, Python or SQL, Solder makes the outline from the text (functions, blocks and sections, with their lines), says so, and finds a name's definition in it. Before, the model's only way into a big script was reading it whole. A language that never gives an outline is waited for once, not every time.
- **A folder's own rules arrive before the first change there.** A subfolder's AGENTS.md used to reach the model only with a read in that folder, so a change made from a search, or a new file, could miss it. Now a search or symbols result brings it, and a change in a folder whose rules the model hasn't seen yet waits: the rules come back, and the model makes the change again following them.
- **A look at a file in the wrong folder (read_file or symbols) finds the right one**, when there's exactly one file of that name in the workspace, and says where it is. Changes are never redirected: they still need the exact path.
- **Edits written with spaces land on files indented with tabs** (and the other way round), when it's clear one tab stands for 2 or 4 spaces throughout, with the new text indented to match.
- **Tool models are nudged to make independent changes together** after reading several files, rather than one change a reply.
- **Assist models:**
  - A conversation carried over in one message (no session, a dead one, a switch) keeps your current request, your messages after it, and the skills and folder rules the task is using: earlier turns are shortened first, and only then are the oldest left out. A skill that had to be left out is sent again when it's read.
  - A reply cut off partway keeps the requests that arrived whole: they run, and the model is told the rest didn't arrive. When the session still holds the conversation, only what's new is sent.
  - Tool results reach the model as they were: a line of a file that happened to read like one of Solder's own notes was reworded, and a tab at a line's end was dropped.
- **A reply cut off at the model's output limit** is kept and marked unfinished, with Resume, instead of ending as if it were done.

Step 3:

- **Fewer tokens on every Tool-model request.** The instructions and tool descriptions are sent with every request, and in the live tests they were more than half of all tokens. They're shorter now, saying the same things once: the rules no longer list every tool (each tool's own description says what it does), the note on relative and full paths is said once instead of in every path argument, and search's docs argument is left out when you have no docs folders. About 1,400 characters (some 350 tokens) less on every request; the Assist setup message is about 1,000 characters shorter too.

## 0.3.15 (2026-11-25)

Fixes from an eight-reviewer bug hunt (2026-11-25). Nothing looks or works differently, except that these no longer happen.

- **Paste in terminal:**
  - PowerShell code whose braces don't balance (a stray `}`) is no longer sent as one `. { … }` command: the `}` closed it early, and the lines after it ran as they arrived, without Enter. It's asked about first, as other terminals are.
  - Something you copied while a paste was going in is no longer overwritten when the clipboard is put back.
- **Files and Undo:**
  - `write_file` on an open file that changed on disk unnoticed (network drives) brings it up to date first, so Undo and Review use what was really there, and a write is never wrongly called "unchanged".
  - A file whose details couldn't be read for a moment is no longer overwritten as if it were new, with no backup.
  - Typing in a file while Solder waits for its problems check is no longer taken for part of Solder's edit: Undo refuses, as for any change of yours since.
  - A binary file is refused cleanly, and an `old_text` that was only a line number no longer locks up the window.
- **What the model is shown:**
  - Search results keep the file's own backslashes (`C:\Temp` came back as `C:/Temp`).
  - A read past a file's end, or one that shortened long lines, no longer replaces an earlier full read.
  - Merge conflicts in `changes` are reported as conflicts.
  - A subfolder's AGENTS.md is found when the workspace is a drive root (`Z:\`).
- **Reading the model's requests (both lanes):**
  - Valid requests are taken exactly as written: a `,]` or `,}` inside a file's text is no longer removed.
  - A Windows path written with single backslashes keeps its `\t` and `\n` (`src\tools\new.ps1`).
  - On the Assist lane, a broken request no longer swallows the requests after it, and a block holding a list of requests runs each one.
  - A read you decline stops the rest of that reply, as a declined change does.
- **Chats and windows:**
  - Changing the working folder while a task runs in that chat applies from the next message: the running task, and any change waiting for your answer, stay where they started.
  - A folder chosen for a chat made in another window is saved so it means the same folder. A chat whose folder isn't in this window's workspace says so, instead of working in this window's first folder.
  - File links in the chat you're reading open that chat's files, not those of a task running in another chat.
  - Deleting a chat's last turn no longer deletes turns another window saved meanwhile. A late save of a deleted chat no longer brings it back. A chats folder that can't be listed for a moment no longer leaves the spinner going.
  - "Summarise, then switch" acts on the chat it was asked in, even if you opened another meanwhile; so do Rename and Delete.
  - Stop pressed while the last answer was being saved no longer sends the message you'd queued.
  - The status bar shows the open chat's tokens.
- **Setup, Settings and the key:**
  - Closing Settings, or the guided setup, while a save or Check connection is still going no longer shows an error.
  - Going Back in the guided setup to change the gateway clears the key typed for the old one.
  - Your organization's model filter applies in the guided setup and Check connection as it does in chats.
  - The key is loaded at start, so Explain this run before the side bar is opened sends it; a key changed in one window is used by the others.
  - Model lists that come back out of order no longer replace a newer one.
  - Settings applies folder changes to the folders as they are now (another window's changes stay), and keeps Assist models the filter hides; moving the last Assist model to Tool sticks.
- **Projects and export:**
  - Read it first opens a project you picked yourself, and each Edit under a project's Rules opens its own file.
  - A project's skills folder that's a link leading out of the project isn't read or written. Rename keeps the project's skill switches.
  - Export names folders it couldn't read, keeps a file beside the zip whose name starts the same, and Stop leaves an existing zip as it was.
- **Docs and embeddings:**
  - An embedding batch the gateway may have seen is no longer sent again (billed twice).
  - Results with bad positions are refused, not stored against the wrong passage.
  - A gateway that sends no token count still spends from the daily budget.
  - Search by meaning sees another window's reindex.
- **Streaming:** a reply cut off after the gateway reported its tokens counts them, and an event split across three chunks at a CR is read.
- **Webview:** code inside a Markdown link stays part of that link, and a step no longer goes missing when the next reply starts within a second.

## 0.3.14 (2026-11-25)

- **Fix: Paste in terminal broke multi-line PowerShell.** PowerShell runs each pasted line as soon as it ends, so an `if { }` ran before the `else` on the next line arrived, and that line failed on its own (the same for `catch`, or a line starting with `|` or `.Method()`). In a terminal VS Code says is PowerShell, several lines now go in as one command, wrapped in `. { … }`: nothing runs until you press **Enter**, it then runs as a script would, and its variables stay in your terminal. It isn't asked about any more there, since nothing runs early. Code with `using` goes in as before. Other terminals are as they were.

## 0.3.13 (2026-11-25)

- **Set the default model from the model picker.** Right-click a model in the picker beside Send (or press **Shift+F10** on it) for **Use in this chat** and **Set as default**. The default is what new chats start on, as **Settings → Connection** sets it, and it's marked *default* in the list. When your organization sets the model, there's nothing to change.
- **The guided setup spots an Assist model.** After you pick your default model, Solder asks it to call a tool (one small request, a few seconds). If it answers without one, your endpoint serves it without tool calling: the setup says so and offers **Mark it as an Assist model**, or **Keep it as a Tool model**. Before, such a model was left as a Tool model, and answered without ever looking at your files until you found the setting. A model already marked, or one the check can't reach, goes straight on.
- **Check connection offers the same.** When the model answers without calling the tool, the message has **Mark as an Assist model**. When your organization sets which models are which, it says so instead.
- **Read it first: a project you haven't added yet.** When Solder finds a project in your workspace (a `.solder` folder you haven't used), its row on the Projects screen, and the question that offers it, have **Read it first**: its page, read-only, with its rules file and skills, so you can see what it would tell the model before you use it. None of it is used until you choose **Use this project**.
- **Fix: the docs overpromised about a project you haven't added.** README, SECURITY.md and the design notes said nothing of such a project reaches the model. Its skills and skill switches don't, but a rules file (`AGENTS.md`) at the top of a workspace folder applies to every chat in that folder, project or not, as it always has. They now say so, and suggest reading it first.
- **New screenshots in the README**, among them the approval card and the setup's Assist offer.

## 0.3.12 (2026-11-24)

- **Solder asks before a long chat is moved to an Assist model that couldn't be sent all of it.** An Assist model that doesn't hold a chat yet (one you switch to, or the one offered when your allowance runs out) is sent the conversation in one message, up to **Assist carry-over tokens**: past that, the oldest part, your first request among it, was left out without a word. When that would happen, Solder now says how big the chat is and how much would go, and offers **Summarise, then switch**: the model the chat is on now writes a summary, and the new model is sent that and the recent turns. **Switch anyway** goes ahead as before. A chat that fits, or a switch to a Tool model (which is sent the whole chat, trimmed and summarised as ever), isn't asked about.
- **Fix: an Assist chat's token count was far too low.** The footer's **free** count added up what the gateway reported, and a gateway that keeps the conversation in a session counts only each new message, not the conversation the model holds. Each request now counts the conversation the session held as well (Solder's own estimate, where it's larger than the gateway's). The footer also shows how big the conversation the model holds is now (**in context**), which is what a switch to another model has to carry over.

## 0.3.11 (2026-11-24)

- **A finished turn says how long it worked.** Its row showed a time that was only how long the tools took to run, adding up to a second or two for a task that took ten minutes of the model's time. It now says **Worked for 10m 15s**: the whole turn, from your message to the answer, a Resume included and any time a card waited for your Allow left out. Chats from before this have no time on their rows.
- **README:** a section near the top on Tool models and Assist models: an Assist model gets no `tools` array but still uses all of Solder's tools, how to tell which kind a model is, and how to set it.

## 0.3.10 (2026-11-24)

- **A reply's edits are checked for problems once, together.** After an edit, Solder waits a moment for VS Code's language support and reports any new errors in the file. Several edits to one file already shared one check; edits to different files each waited for their own, so a reply that changed twenty files waited twenty times, and reported the errors a half-made change always has (a function given a new parameter before its callers are updated). Every file a reply edits is now checked at the end of its edits, all at once.
- **A change that fails no longer stops the changes to other files.** When one call in a reply failed, every call after it was skipped. Now that a reply can carry twenty edits, a miss at the third meant the other seventeen were written out and sent again. A failed edit or write now stops only what was built on it: later changes to the same file, and any move or removal after it. Changes to other files go ahead, and so do reads. A change you decline still stops everything after it, and so does a move or a removal that fails. In live runs with one edit made to miss, tasks finished every time on both kinds of model (it was 14 of 16), for about a fifth fewer tokens on a Tool model.
- **Search can show the lines around each match.** A search returns the matching lines, and when the model needed the code around one it read the file: another step. With `context_lines` (1 to 5) it gets each match with the lines before and after it, numbered as a file read numbers them, with matches near each other shown as one stretch.
- **Assist models are told what each argument means.** Solder describes its tools to an Assist model in plain words, and gave each tool's arguments by name only: what `glob` covers, what `docs` does, or that `line` is a number was left to be guessed. Each argument now comes with what it means, whether it's needed, and what kind of value it takes, as a Tool model has always been given.
- **`edit_file` can replace every place at once.** An edit changes one exact piece of text, so renaming something used six times in a file took six edits, each with enough around it to be unique, or a rewrite of the whole file. With `replace_all`, one edit changes every place the text appears in the file, exactly as written, and says how many places and on which lines. In live runs a rename across eight files took about half the requests.
- **Approval cards show the change.** A card asking about an edit showed its file and the reason, and nothing of the edit itself (only a whole-file write showed its text). It now shows the text taken out and the text put in, and both kinds of card have **Show diff**, which opens the file as it is beside the file as the change would leave it, worked out exactly as the change will be. Nothing is changed by looking, and an edit that wouldn't go through says why instead.
- **Review all.** A finished turn's row has **Review** beside **Undo all**. It opens VS Code's changes editor with one diff for each file the turn changed, from before the turn's first change to it to the file as it is now. A file edited five times is one diff, a new file is shown against nothing, a removed one against what it was, and moves are listed. Each step's own Review is still there; it compares only that step's copy with the file now, so a turn of twenty edits was twenty overlapping diffs.
- **Assist models: the panel says what's being written.** An Assist model writes its tool requests as text, which Solder doesn't show, so during a big write or a reply with many edits the panel sat still for up to a minute and a half and looked stuck. It now says which request is being written and how far it's got ("Editing src/app.ps1 (step 7) · 2.1 KB so far"), as it does on a Tool model.
- **The panel no longer lags behind a long reply.** Words appear at a reading pace, and when a lot arrived at once the rest was let out at a fixed rate: a long answer could go on appearing for half a minute after it had finished, with its buttons (Allow, Resume, Undo) held back until it was done. A backlog now catches up in a couple of seconds, and what's left when the reply finishes appears in under a second. With reduced motion set, text appears at once.
- **Assist models are no longer called a fallback.** The model picker, Settings and the guided setup describe the two kinds as they are (a Tool model: faster steps, uses your allowance; an Assist model: slower steps, doesn't, and may take more of them), without recommending one. The guided setup keeps a model you had already chosen, whichever kind it is: it used to swap an Assist model for a Tool one. The status bar shows a chat's Assist tokens as unbilled, where it showed 0.
- **When the allowance runs out, the switch is offered even without a matching name.** Solder offered to move the chat to "the Assist version of the same model", found by its name. Where the names don't pair up, it now offers the best Assist model there is.
- **Fix: "Index again" was missing when every docs folder comes from your organization.** It showed only when you had a folder of your own.
- **A reply's reads run side by side.** Calls that only look (reading a file, searching, finding files, symbols, changes), next to each other in a reply, ran one after another: eight reads of a slow share were eight waits. Up to four now run at once. The model still gets their results in the order it asked, a change still waits for the looks before it and holds back the ones after it, and a call that has to be asked about runs in its own turn.
- **Tool models: a call's small slips are forgiven.** Another agent's name for an argument (`file_path` for `path`, `old_string` for `old_text`), a trailing comma, a Windows path with single backslashes, a real line break inside a string: an Assist model's requests were already read through these, and a Tool model's call was refused, a billed step to send it again. Both are read the same way now.

- **Fix: an Assist model's tool request that couldn't be used was dropped without a word, sometimes with the ones after it.** When a reply held several requests and one in the middle couldn't be used (an argument missing, a tool that doesn't exist, text that couldn't be read, or the last one cut short at the length limit), the ones before it ran and the model was told nothing about the rest. With a sentence after the requests, the bad one was taken for an example and skipped while the later ones still ran. Either way the model could report a refactor done with only part of it made. Now the requests before it run, the one that couldn't be used and those after it don't, and the model is told so with the results: which one, why, how many came after, and to send them again. The step in the panel says a later request wasn't run.

## 0.3.9 (2026-11-23)

- **Assist models: a reply that's cut off carries on by itself.** When an Assist model's reply stopped partway (the gateway's stream ended early, the connection dropped, it went quiet), Solder showed the error and waited for **Resume**, every time. It now does what Resume does, once, without asking: what had arrived stays in the chat, and the model is asked to carry on in the same session. The status line says the reply was cut off and is being carried on, and the chat shows the **Carry on** it sent. If the reply is cut off again straight away, the error is shown with **Resume** as before. A reply you stopped is never carried on, nor is one that failed for a reason that would only repeat.
- **Every call in a reply runs.** A reply's calls were run up to 8 and the rest refused, to be sent again. For a big refactor a model sends fifteen or twenty edits at once, so the limit only cost steps, and on a Tool model the whole chat sent once more with each. All of them now run, in order, on Tool and Assist models alike (up to 50, a guard against a reply gone wrong). A change that fails still stops the ones after it, and what one reply's reads may bring back together is held to the same size as before.

## 0.3.8 (2026-11-23)

- **A reply can make up to 8 changes in one step.** A reply's calls were run up to 8, but only 5 of them could change files, so a model that sent six, seven or eight edits it already knew had the ones past the fifth refused and had to send them again: a step more, and the whole chat sent once more with it. The 8 now covers reads and changes alike. A change that fails still stops the ones after it.

## 0.3.7 (2026-11-22)

- **Solder asks before the model changes a rules file or a project's own files.** An edit, write, move or copy that touches `AGENTS.md` (or whichever names **Instruction files** gives, in any folder) or anything in a project's `.solder` folder (its skills, its name, its skill switches) now shows an approval card first. Later chats follow those files, so a change made in one chat would have carried into every chat after it, and to anyone the project is shared with, without anyone agreeing to it. Reading them is as free as before, and what you do yourself on the Projects screen and in Settings isn't asked about.
- **A workspace file asks too.** A change to a `.code-workspace` file is asked about like one to `.vscode`: it holds the same settings and tasks.
- **Fix: your key went to a newly entered gateway address.** Typing another gateway's address in Settings or the guided setup listed that gateway's models at once, with the key saved for the old one. A key now goes only to the gateway it was saved for (its scheme, host and port). Change the address and nothing is sent there with the old key: Settings and the guided setup say the saved key is another gateway's, and ask for this one's. A key you already have is taken as your current gateway's, so nothing changes until the address does. An address your organization sets by policy takes the key with it.
- **Fix: two VS Code windows could undo each other's chats.** Each window kept its own copy of a chat it had opened and saved the whole copy back. So pinning or renaming a chat in one window could erase the turns added to it in another, and a chat deleted in one window could come back from the other. Now:
  - a chat another window went on with shows its newer turns when you come back to the window, and before anything is done to it there;
  - a pin, a name or a model set from a copy that's behind lands on the chat as it is now, and the other window's turns stay;
  - a chat deleted in one window stays deleted, unless the other window has added turns of its own since;
  - if both windows added turns to the same chat, both are kept: one under the chat, the other as a copy named **(from another window)**.
- **Fix: a project removed in one window could come back from another.** The list of your projects was also each window's own copy, saved whole: adding a project in one window put back one you had removed in the other, and with it your yes to its rules and skills. Every window now goes by the one list, and changes it as it is at that moment.
- **Fix: a document that couldn't be read once could vanish from docs search.** A file that was open in another program, or on a share that dropped for a moment, was indexed as empty: its passages and their embeddings went, and stayed gone until the file next changed. A folder that failed to list took everything under it out the same way. Such a file or folder now keeps what the index has, and is tried again the next time; only what's really gone is forgotten. The log says how many files couldn't be read.
- **The multi-line paste warning can be switched off for a chat.** The question before pasting several lines into the terminal has a second button, **Paste, and don't ask again in this chat**. It applies to that chat only; every other chat still asks.
- **Fix: two terminal pastes in quick succession left the first one on your clipboard.** What you had copied is put back after a multi-line paste; a second paste within a second took the first paste for it.
- **The project's chip above the message box is gone.** The project is already named before the chat's title at the top of the panel, and clicking it there opens the project's page.

## 0.3.6 (2026-11-19)

- **Embedding has a Start and Stop button, in Settings.** A big embedding run used to ask in a notification at the bottom right, which went away and didn't come back until meaning search was turned off and on again. Now Settings → Docs / RAG has a row that says where embedding stands (waiting, running, stopped, waiting for tomorrow's budget, done) with one button: **Start embedding** or **Stop embedding**. A big run waits there for Start for as long as it takes; a notification says once that it's waiting, with a button to open Settings. Once started, a run carries on across restarts and over as many days as the budget needs without asking again. Stop holds everything until you press Start; what's embedded is kept and still used.
- **Embedding is paced.** Docs search by meaning now sends at most so many tokens a minute to the embeddings model, 250,000 unless you change it, so a big folder is embedded at a steady pace and isn't refused part-way by a gateway's per-minute limit. **Pace** in Settings → Docs / RAG sets it (0 for no limit), and the `EmbedTokensPerMinute` policy sets it for everyone. A gateway on this PC isn't paced.

## 0.3.5 (2026-11-19)

- **Fix: Settings, the guided setup and Projects wouldn't open while a reply was streaming.** They waited for the words to finish appearing. They now open at once, work while the reply goes on, and the reply is there when you go back.
- **Assist models are held back less.** Their tokens aren't billed, so the limits that are there to save tokens no longer apply to them:
  - **Nothing is trimmed.** Older tool results are no longer cut to stand-ins on the Assist lane (they were never summarised by themselves there).
  - **More steps a message.** A chat on an Assist model may take 60 steps with tool calls before it pauses, against 30 on a Tool model. The new **Assist max rounds** setting (and `AssistMaxRounds` policy) changes it.
  - **A bigger carry-over, set on its own.** When a conversation has to go to an Assist model in one request (a chat switched to one, or the gateway's session ended), it now takes up to 200,000 tokens of it, where it took four fifths of Compact at. The new **Assist carry-over tokens** setting (and `AssistCarryTokens` policy) sets it: keep it well inside what your Assist models can hold.

## 0.3.4 (2026-11-19)

- **The Explorer's right-click entry is named for Solder.** "Work in this folder" on a folder is now **Solder: Work in this folder**, so it's clear whose it is, as the docs and skills entries beside it already were.

- **Fix: right-clicking a file's name in an answer.** The menu was VS Code's own, with Cut, and a Copy that copied nothing. A file's name now has its own menu: **Copy** (the name as shown), **Copy as path** (its full path), **Open in VS Code** and **Show in Explorer**. It opens from the keyboard too (Shift+F10 or the menu key).

## 0.3.3 (2026-11-19)

- **Paste in terminal asks before pasting several lines.** Some terminals, Windows PowerShell among them, run each line of a paste as it arrives, without waiting for Enter. A block of more than one line now asks once, saying how many lines and why, before anything goes to the terminal. A single line is pasted as before.
- **Export a project.** A project's page has **Export…**: it writes one zip named after the project (`Script tests.solder.zip`), with either the project's own files (its rules, name, skills and their switches) or the whole folder, code included. Whoever gets it unzips it and opens the folder, and the Projects screen offers it. The whole-folder export leaves out git's history and `node_modules`, never follows links out of the folder, and asks first, since every file in the folder goes in.
- **Fix: the Projects screen could take seconds to open.** Opening it looked for projects in every folder of the workspace, one at a time, before drawing anything, and read every project's rules and skills just to show its name. On a network drive that was hundreds of round trips. The screen now opens at once and the look goes on behind it; a project's name comes from its own small file; and one pass over the saved chats serves a whole redraw.

## 0.3.2 (2026-11-18)

- **A chat's project shows in the bar.** In a project's chat, the project's name comes before the chat's title at the top of the panel (`Work › Fix the build`), so you can see which project you're in, or that you're in none, without opening anything. Clicking the name opens the project.

## 0.3.1 (2026-11-18)

- **Search by meaning no longer returns noise.** A passage now has to be near enough in meaning to count. Before, a question about nothing in your docs still brought back its nearest passages, whatever they were. The floor is a similarity of 0.58, measured with real questions on real docs. A search with nothing near enough falls back to keywords alone. Embeddings models score on their own scales, so the log (Copy diagnostics) shows each search's best similarity, and the new **Meaning floor** setting changes the floor for yours.
- **What you attach costs less.** Attached text goes whole with your message only up to about 40,000 characters in all. Past that, the rest goes by its path and the model reads the lines it needs: a file from where it is, a paste from a copy Solder saves in its own storage. Whole text is sent again with every step of a task, so a 400,000-character log used to cost about 100,000 tokens a step.
- **Each chip says what it will cost** before you send: about how many tokens when it goes whole, or "by path".
- **A file read twice in one task is kept once.** When the model reads lines of a file it has already read in the same task (often to check an edit), the older copy is cut to a line pointing at the newer one. Both used to be sent again with every later step. In a live test of read, edit, read again, the task used about 15% fewer tokens.

Fixes from a review of 0.3.0 by six reviewers.

- **Fix: sending from another chat could move a running task's files.** With a task working in one chat, pressing Send in another was refused, but first switched Solder to that other chat's folder and skills, so the task's next file could land in the wrong folder. A running task now keeps its folder, its skills and what it may read until it's done.
- **Fix: an attached file stayed readable without asking after its chip was removed.** A long file attached from outside the workspace is read without asking only once it's sent, only in that chat, and no longer once the message it went with is deleted. What's attached and unsent stays with its chat instead of following you into the next one.
- **Fix: a folder's own `.vscode` settings could set Solder's.** Rules, the step limit, Compact at, the model, model names, effort and instruction files are now your own settings only, so a repository you open can't supply them. The step limit and Compact at are also held to their ranges wherever they're read. If you had set one of these in a workspace's settings, set it in your user settings instead.
- **Fix: a project's skills folder could point somewhere else.** A project whose `.solder\skills` is a link or junction out of the project isn't used: it would have made that other place readable without asking.
- **Fix: a project's chat opened in another window could work in the wrong folder.** A chat's folder is now the folder it was saved for, not one of the same name in whichever window opens it, and a project's chat with no folder of its own works in its project.
- **Fix: deleting a chat's only turn, or editing its first message, left the old conversation on disk,** to come back after a reload.
- **Fix: a new profile with only the gateway's address in its settings had changes turned on.** It now starts read-only like any new install; only a saved key or saved chats count as having used Solder before.
- **Fix: the `changes` tool could run programs named in a repository's own git config** (filters, on a copied or cloned-in repository). Those are switched off for Solder's git; filters you set up yourself, such as Git LFS, still run.
- **Fix: Paste in terminal passed control characters through,** which a shell can read as key presses, one of them running the line. They're taken out, so nothing runs until you press Enter.
- **Fix: removing a docs folder, or turning search by meaning off, didn't stop the indexing run already going,** which kept sending that folder's passages to be embedded. The run now stops at once.
- **Fix: read-only mode arriving while a reply's steps ran didn't stop a change queued behind them,** or one waiting for your Allow.
- **Fix: a message queued while Solder worked was sent by itself when the reply failed,** clearing the error and its Resume button, and with the allowance used up failing again at once. It now goes back in the box.
- **Fix: a reply streaming in could draw the chat over Settings, the guided setup or Projects,** losing what you'd typed there, and a late update could flip the panel back to the chat you'd just left.
- **Fix: smaller things in the panel.** Escape in a project's new-skill form stopped the running task (Escape now stops a reply only from the chat itself); Shift+Tab in the slash-command list ran `/new`; a long run of `>` in an answer stopped the chat drawing; and a fence line inside a code block ended it early, so Copy took only part.

## 0.3.0 (2026-11-18)

- **Docs embeddings can be shared between PCs.** Set **Shared embeddings folder** (Settings → Docs / RAG, or the new `EmbeddingsCache` policy) to a folder your team shares. What one PC has embedded for search by meaning is put there and the others take it: no tokens, and nothing against the daily embedding budget. It applies where a file's text and the embeddings model are exactly the same; the folder holds numbers only (no text, no file names). A PC that had already embedded its docs puts them there too. If the folder can't be reached, embedding goes through the gateway as before.
- **Skills can be switched off, everywhere or in one project.** Each of your skills has a switch in **Settings → Skills**: off, the model isn't told about it. A project's page lists your skills with switches for that project alone, so a skill can be off in one project, or on only there; the project's own skills have switches too. A project's switches are kept in its folder, so they travel with it when it's shared. Your organization's skills are always on.

## 0.2.19 (2026-11-18)

- **Projects.** A project is a folder you work in, with its own rules, skills and chats.
  - **Starting a chat in one:** the arrow beside **+** lists your projects (**+** itself starts a chat in no project).
  - **The chats list is grouped by project:** the project you're in first, your other projects folded under it, then **Other chats**; each group sorted as before (pinned, then by age).
  - **The Projects screen** (the new button at the top of the panel) lists your projects with their chats, and has **New project…**.
  - **A project's page** shows all of it to read: its `AGENTS.md` in full, each of its skills, and its chats. You can rename it, edit or create its rules, and add, edit or delete its skills from there.
  - **Sharing:** everything a project is lives in its own folder (`AGENTS.md`, and a `.solder` folder with its name and skills), so copying or zipping the folder shares it; chats stay on your PC. Solder asks before using a project someone else set up, and a project can't change your settings.
- **The version shows in Settings,** at the top right of every tab.
- **A turn keeps more of what it read.** What the turn in progress has read now stays whole up to twice **Compact at** (it was one and a half times), so reading a long file through is less likely to have its start cut while the model still needs it.
- **Settings explains AGENTS.md, and makes one.** Settings → Rules now says what an instruction file is (one you write yourself, in a project's top folder), whether this workspace has one, and has **Create AGENTS.md** (or **Open** when it's there).
- **Fix: Resume and Continue could summarise the task in progress.** Pressing Resume or Continue (after the step limit, a Stop or an error) in a chat past **Compact at** summarised everything, the task being resumed included, so the model lost its place and read things again. Now only earlier turns are summarised, as before any other step.
- **Attach text files.** A paperclip beside Send attaches text files to your next message (Word, Excel and PowerPoint as their text). A file up to about 40,000 characters is sent whole; a longer one goes by its path, and the model reads only the parts it needs, without asking (you attached it). A signed script goes without its signature block.
- **Long pastes become chips.** Text you paste that's over 40 lines (or 4,000 characters) goes above the box as a chip, not into it, and shows in the chat as a chip too, so a hundred lines of log don't fill the scroll. ✕ takes it off before sending; a click shows it. Edit on a message brings its attachments back with its words.

## 0.2.18 (2026-11-18)

- **Fix: edits to a file on a network drive could lock up.** When a file changed outside VS Code (a script signed again, say) and VS Code never noticed, as happens on mapped and network drives, every edit was refused with "changed on disk a moment ago", and reading the file again gave the same old copy, so it never cleared. Now a read gives what's on disk, and before an edit Solder has VS Code reload the file, then makes the change. Your unsaved changes are never reloaded away.
- **Fix: a placeholder could be written into a file.** To save tokens, Solder sent earlier edits' long text as a one-line note inside the call. A model could copy that note as the text of a new edit, which failed several times and once wrote the note into the file. The long text is now left out without a note in its place (what's said about it goes with the call's result), the task being worked on keeps its calls whole even after Resume, and an edit whose text is that note is refused.

## 0.2.17 (2026-11-17)

- **Paste in terminal.** A shell's code block in an answer (PowerShell, bash, cmd and the like) has **Paste in terminal** beside **Copy**. It puts the command into VS Code's terminal for you to check and run with Enter; Solder never runs it. Several lines go through VS Code's own paste, with its warning where the shell would run each line as it arrives, and your clipboard is put back.

## 0.2.16 (2026-11-17)

- **Fix: an enforced `ToolModels` pattern can't be overridden.** A user's own Assist models list (made by moving models in Settings → Advanced → Kinds of model) used to win over the organization's pattern. Now the pattern decides, the user's list doesn't apply while it's enforced, and Kinds of model is locked.
- **A daily budget for docs search by meaning.** Embedding counts against the same daily allowance as the models, so it's now held to 250,000 tokens a day by default (from midnight UTC; Settings → Docs / RAG → Daily budget). Past it, embedding waits for the next day while keyword search goes on, and **raise it for today** carries on now. A gateway on your own PC isn't counted. New `EmbedDailyBudget` policy.
- **Fix: the `ReadOnly` and `AssistModels` policies didn't take effect.** In the ADMX templates since 0.2.10 (`AssistModels`) and 0.2.11 (`ReadOnly`), their registry path had lost its backslashes, so Group Policy wrote them where Solder doesn't look. Use the templates from this release; a new test checks every policy's path against the code.

## 0.2.15 (2026-11-17)

- **First start with your organization's gateway.** When the gateway comes from policy and you have no key yet, Solder now starts the guided setup (at the key, as the gateway is set) instead of showing a connection error (HTTP 401). A key that's there but turned away still shows the connection problem, now with **Guided setup** beside Try again, Settings and Set API key.

## 0.2.14 (2026-11-16)

- **Summaries and titles by the Assist twin.** When a chat's Tool model has an Assist twin on offer, the twin writes the chat's summary (compaction) and its title: they no longer use your allowance, and still work once it's used up. If the twin fails, or your organization's model filter doesn't allow it, the chat's own model does it, as before.
- **No more plans.** The model no longer sets out a checklist for longer tasks. Measured on six multi-step tasks, three runs each on two models: every task still succeeded (36 of 36 both ways), and without plans the same work took 36% and 53% fewer tokens, with about half the requests. Setting and ticking off a plan cost extra round trips, and each one resends the whole chat. Chats from before keep working: their old plan steps just aren't shown or sent.
- **Edit or delete your messages.** Point at one of your messages: **Delete** (the bin) takes it and its reply out of the chat, after asking; **Edit** (the pencil) takes it and everything after it, and puts your words back in the box. Files Solder changed stay as they are. On the Assist lane, the next message carries the chat over afresh, so the gateway's session doesn't keep what you removed.

## 0.2.13 (2026-11-15)

- **Help writing a skill.** Settings → Skills has a new button: **I have an idea for a skill, but I don't know how to write it**. It starts a chat where Solder asks you a few questions at a time, shows you a draft, and saves the skill once you say it's right (it makes your skills folder first if you have none).
- **Tool or Assist, made plain.** The guided setup lists the Tool models first, as recommended, with one chosen for you; the Assist models are folded away below as the fallback, with a short comparison of the two (how each works, speed, reliability, Effort, your allowance, and when to use which). Settings's Default model groups them the same way, and the Assist tag in the model menu now says it's the fallback (it used to lead with "Free"). The model chosen for you (in setup, or for a first chat with no default) is the best Tool model by its name: never a lite, mini or nano one while another is on offer, then the highest version, then a pro or max variant.

## 0.2.12 (2026-11-15)

- **Security fixes from a two-reviewer review.** A new `.gitattributes`, `.gitmodules` or `.gitconfig` written with an NTFS stream suffix (`.gitattributes::$DATA`) now asks for approval like the plain name. An instruction file (AGENTS.md) that is a link to somewhere outside the workspace is no longer read and sent as instructions. An Assist session block in a gateway response can no longer set fields of the next request (its model, tools or limits).
- **Fixes:** a link in a reply keeps the underscores and stars in its address (they were turned into italics, which broke the link); a reply containing NUL characters no longer stops the chat from redrawing; when an Assist chat is carried over after a setup change, none of the old setup is left in it (a line of your rules or AGENTS.md ending in a bracket could cut the note short).

## 0.2.11 (2026-11-12)

- **Read-only mode, on by default.** A new install of Solder reads, searches and explains code, but can't create, edit, move or delete files: the tools that change files aren't offered to the model, and aren't run if it asks for one anyway. It shows the change instead. Turn changes on once with **Enable tools** at the top of the panel, in the guided setup (a new last step), or in **Settings → Connection → Changes**; Solder never turns read-only mode back on by itself. If you set Solder up before this version, changes stay on. Organizations can enforce either with the new `ReadOnly` policy (in the ADMX templates). In read-only mode, `/skill` opens the New skill form, as the model can't write the file.

## 0.2.10 (2026-11-12)

- **A finished turn folds up.** While Solder works, every step shows as it happens. Once the turn is done, its steps fold into one row (how many, how many changes, how long), with **Undo all** on it; click the row to see them again, with Review and Undo on each.
- **The plan shows once.** While a planned task runs, its checklist is only above the box; when the turn is done, it's shown completed after the answer (it used to be in the chat and above the box at once).
- **The step limit is a pause, not an error.** A turn that reaches the most steps for one message says "Paused after 30 steps", in a calm colour, with **Continue** and **Stop here**. It's no longer nudged to carry on right at the limit (which made it try one more step, refused), and **Continue** tells the model it has a fresh allowance (it sometimes read the refused step as still blocked).
- **In Settings, the title closes them** (as Done does); it used to open a list of chats that did nothing there.
- **Fix:** Undo all was hard to read in some themes.
- **Security fixes from a twelve-reviewer bug hunt.** A path written with a Windows short name (`GIT~1` for `.git`) or through a link no longer gets past the approval for git's and VS Code's own files. `problems` on a file outside the workspace now asks first. An Assist model's example of a tool request inside a file it writes is no longer run as a request. An enforced **Model filter** now applies to what's sent, not only to the picker, and one that isn't a valid pattern offers no models (it used to offer all of them). **Copy diagnostics** no longer lets parts of a path with spaces through. An organization's skill can't be deleted when its policy folder starts with `~`.
- **Fixes for hangs and lost work.** A crafted Word, Excel or PowerPoint file in a docs folder could freeze VS Code while indexing (it now reads in linear time), and so could a regular-expression search with a pathological pattern. An Assist side request that timed out could be sent again (and billed again). `write_file` on a file that wasn't open now keeps its encoding (a UTF-8 BOM, UTF-16) and CRLF line endings. **Undo all** no longer stops at a moved or copied file edited later in the same task. A deleted item's backup can't be pruned away by a small storage limit, and a deleted chat no longer comes back when a save was waiting.
- **Plans trim like any task.** A finished step's results used to be cut as soon as the step was done, so models read the same lines again (the same walkthrough cost 115k tokens with a plan, 41k without). They now stay in the chat, and go first only if a long task outgrows its room. Live, on a long-file walkthrough: Sol's re-reads fell from about 4 a run to 1, and its tokens by about a quarter.
- **Spent and in context.** Under the box: what the chat has spent, and how much is in context now (what each step sends), which is what decides when it's summarised.
- **Kinds of model, picked by hand.** Settings → Advanced → Kinds of model lists your gateway's models as Tool models, and an arrow moves each Assist model across: no regular expression needed. Also by policy (`AssistModels`, in the ADMX templates).
- **New skill in Settings.** It's a form on the Skills tab now, not prompts at the top of the window; the guided setup makes your skills folder (`%APPDATA%\Solder\skills`).
- **The open file's path matches the working folder.** It was given relative to the workspace while relative paths start at the working folder, so the model's first call on it often failed.
- **Docs / RAG.** The Docs tab is renamed.
- **Smaller fixes:** search in docs keeps words in every language (it cut "Übersicht" to "bersicht" and dropped "東京"); `changes` reads paths like `app/[slug]` literally; a skill that opens with a `---` rule isn't taken for front matter; reset headers like `6m0s` are read as minutes; an Assist model gets two repairs for each request, not for the whole turn; two plans in one Assist reply stay two; a rename or pin of the chat a task runs in is kept; a stopped last step near the limit is resumed properly; a glob left open, and a git timeout, give clear messages; the arrow keys on a link in Settings' Rules tab no longer switch tabs; the starter cards come in one after another again.

## 0.2.9 (2026-11-11)

- **Skills.** A skill is your instructions for a kind of task, in one Markdown file named after it, whose first line says when to use it (`When to use: Writing or changing a PowerShell script.`); a front-matter `description:`, as in Claude's and Codex's `SKILL.md` files, works too. Add folders of them in **Settings → Your skills** (or the **Skills folders** setting). The model is told each skill's name, file and when to use it, and reads one before a task it covers, with read_file: no new tool, no approval to read, and the skill comes back whole (no line numbers, whatever range was asked) and stays in the chat when old results are cut or its plan step is done. A skill the chat still holds isn't sent twice. Settings lists the skills found, flags one with no "When to use" line, and makes a new one with **New skill…**; ask the model to save one and it writes it to your first skills folder, after asking. Up to 50 skills are offered, and 20,000 characters of each are read.
- **Making and managing skills.** **New skill…** (in Settings, and as **Solder: New skill** in the command palette) asks a skill's name and when to use it, then opens the file to write; with no skills folder yet it makes one, `.solder\skills` in your home folder. Settings lists your skills first, each with ✕ to delete it (to the recycle bin, after asking). **Use as Solder skills** on a folder in the Explorer adds a folder you already have, and the guided setup's summary mentions skills.
- **Settings in tabs.** The settings screen was one long page; it's now five tabs (Connection, Docs, Skills, Rules, Advanced) that stay in view as you scroll, with **Done** in the bar at the top. A dot marks a tab that wants a look (no gateway or key yet, a skill with a problem). The Advanced tab gains **Tool models**, **Assist session block** and **Undo's storage limit**, which were only in VS Code's settings before. `/settings skills` opens Settings at a tab.
- **Undo all.** A task that changed two or more things ends with **Undo all N changes**: after asking, it puts every file back, newest change first. It stops at a file you've changed since, and says how far it got.
- **Settings in the top bar.** A Settings button sits beside ⋯ (it was inside the ⋯ menu).
- **A file with no "When to use" line isn't offered as a skill.** A README or notes in a skills folder was offered to the model by name; now Settings flags it and the model isn't told about it.
- **/skill.** After a task you'll do again, `/skill` has the model write up how it was done as a skill (it asks before saving); `/skill` with what it's for writes one from that; in a new chat with nothing typed it asks you for the skill by hand. Your skills folder is made if you have none.
- **Where a chat's tokens went.** Copy diagnostics now breaks a chat's tokens down, in numbers only: requests, tokens in and out (and how much of the output was thinking, when the gateway says), what the tokens in carried over every request (tool results, the system prompt, the tool definitions, thought signatures, stand-ins, kept instructions), what the next request holds, and how many reads repeated lines still in the chat. Recorded from this version on.
- **Fix:** an Assist model's empty reply that came with a token count was added to the chat's billed tokens; Assist tokens are free, and are now counted as such there too.
- **Organization skills.** The `SkillsFolders` policy gives every user the same skills (from a share if you like), and `AllowUserSkills` lets them add folders of their own beside them. Both are in the ADMX templates.
- **Organization feedback address.** The `FeedbackAddress` policy sends **Send feedback** to your organization's own address instead of Solder's support, so feedback that may mention your code stays inside. It fails closed: an address that isn't usable, or a policy that can't be read, opens nothing rather than falling back to Solder's address. In the ADMX templates, under Support.
- **Docs and skills folders on a share now work.** Network paths are opened inside the docs and skills folders you or your organization set up (compared as written, so no other server is contacted), as well as in the workspace. Before, a passage in a docs folder on a share couldn't be read.

## 0.2.8 (2026-11-09)

- **Assist models (a second kind of model).** Some gateways offer, beside the usual Tool models (system prompt, native tool calls), Assist models that take plain text only and keep the conversation in a session of their own. Set **Tool models** to a pattern for your Tool models' ids, and every other model is an Assist model: Solder introduces your workspace and its tools in plain first person, the model asks for tools by writing a request in its reply (read leniently: Windows paths, broken JSON in a long file, a forgotten fence), and steps, approvals, Review and Undo work as always. With **Assist session block** set, only each new message is sent while the gateway's session holds the chat; otherwise, and whenever it doesn't (a switch, a fork, compaction, a session that ended), the conversation is carried over in one message. Assist tokens are shown as free. Both settings can be enforced by policy.
- **Switch and carry on when the allowance runs out.** On a Tool model whose Assist twin is on offer, the used-up message offers **Switch to … and resume**: the chat moves to the Assist model, which doesn't use the allowance, and the task carries on where it stopped.
- In the picker, Assist models are tagged **Assist**, and the effort control is hidden for them (they take no thinking level).
- The Marketplace page now leads with what organizations get (Group Policy and Intune control).

## 0.2.7 (2026-11-09)

- **Fix: the status bar showed a per-minute limit as the allowance left.** A gateway that reports several allowances (a daily one and a per-minute one, say) had the emptiest shown, which just after a big request is the per-minute one. What’s shown as left is now the allowance with the longest window. The emptiest still decides whether a refusal means “used up” (a per-minute limit at 0 is only a moment’s wait).

## 0.2.6 (2026-11-08)

A bug-fix round: 18 bugs found by five independent reviews, each checked against the code before it was fixed.

- **Organization policy really fails closed now.** A `reg.exe` export that failed for any reason other than a missing key (access denied, or a temp folder that can’t be written, which a user could arrange) read as “no policy”: now Solder asks `reg.exe query` whether the key is there, and if it is, doesn’t connect. Check connection (in Settings, the guided setup and the command) now honours a policy that can’t be read, and a connection made before a policy change no longer survives it (opening Settings applies the change at once).
- **edit_file:** old_text that loosely matches two places is refused as ambiguous instead of being matched somewhere else by its indentation; a missed edit copied with line numbers, or with a wrong extra first line, still shows the closest lines.
- **Undo:** overwriting a UTF-16 file that wasn’t open (Windows PowerShell 5’s default) no longer saves a garbled backup; undoing a copied folder is refused if anything in the copy has changed since; a git diff view of a file is no longer mistaken for the file (wrong backups, false “changed on disk”).
- **symbols** no longer loops when VS Code’s index names a file the name has left, and a definition or use outside the workspace and docs folders is named but not shown (reading it asks first, as read_file does).
- **search:** without ripgrep, a folder glob (`src`, `src/`) finds what’s in it; and with several workspace folders, a ripgrep that fails to start no longer doubles the paths.
- **The engine:** Resume’s and the plan nudge’s “carry on” continue the same task (its results keep their protection, and it isn’t summarised partway); the nudge isn’t put off by a `?` in code or a URL; the model can’t be switched while its task runs (its thought signatures belong to the running model); a read in the reply that finishes a plan step, and the step in progress at a re-plan, now leave the chat with their step.
- **Chats:** saves of one chat made at the same moment no longer collide on one temporary file.

## 0.2.5 (2026-11-08)

- **Settings an organization enforces (Group Policy and Intune).** Every setting can be set and locked for users, under `HKLM` or `HKCUSOFTWAREPoliciesGremnarSolder` (computer policy wins). A value that’s there is used instead of the user’s own setting, and its field in Settings is locked and marked “Set by your organization”; guided setup skips what’s set; an enforced model or effort also locks the picker and /model and /effort. Two more: `AllowUserDocsFolders` lets users add docs folders of their own beside the organization’s, and `OrgRules` adds rules after the user’s own, for every chat. If the policy can’t be read, Solder doesn’t connect. ADMX and ADML templates are in `policy/` and attached to each release; the guide is docs/POLICY.md. The API key is never set by policy.

## 0.2.4 (2026-11-07)

- **A task that stops with plan steps left is asked to carry on, once.** A weak model sometimes ends a planned task partway, with steps still to do and nothing asked. Solder now sends one short message listing the steps left (“please carry on, or if you stopped on purpose, say so”), shown in the chat as “Carry on (the plan had N steps left)”. Not when the reply asks you something, not twice for one message, and not for a plan from an earlier message. In the live suite it caught one such stop in a 12-module task, which then finished correctly.
- **A live test suite** (`live/`, for contributors): 14 scenarios on throwaway workspaces, run against any OpenAI-compatible endpoint and checked by running the result, with a table of passes, tokens and requests beside a baseline run. See live/README.md.

## 0.2.3 (2026-11-07)

- **symbols looks across the workspace when the name isn’t in the file given,** and says so, instead of an error asking for another try; and it reads “parseRow()” and “Parser.parse” as the names they mean. In a live test, both models answered from that one call, 4 times in 4.
- **A missed edit finds the closest lines by voting.** Each line of old_text found in the file points to where old_text would start; the place most of them point to is shown (“2 of its 3 lines match there”), so a generic first line (a closing brace) no longer shows the wrong function, and a wrong first line no longer shows nothing. When it’s a tie, nothing is shown rather than a guess. In a live test with the first line changed under the model, both models fixed the edit straight from those lines, 4 times in 4.
- **old_text copied with read_file’s line numbers** (“12	…”) is matched without them, as a last try, and the model is told. A trailing line break on old_text no longer stops the forgiving matches.
- **A wrong path names the files that exist.** A path that isn’t there gets the files of that name in the workspace (any case, node_modules aside, most alike first), or the same name with another extension; a folder given as a file lists what’s in it. Only suggested: nothing is read or changed in their place.
- **Plan calls don’t count toward the calls one reply can run,** and a reply can now run up to 8 calls with at most 5 of them changes (it was 5 for any reply with a change in it). A plan update alongside 8 reads no longer drops the last read.
- **An older plan result is left out once the newest holds all of it** (every plan call returns the whole plan, so a long task carried many copies). One a re-plan dropped something from stays whole.
- **Every argument problem in one message.** A call missing several arguments says so at once, and arguments a tool doesn’t take are named (old_string for old_text), instead of being dropped silently.
- **Search globs read as find_files reads them:** any case, backslashes, and a folder name as everything in it. A search stopped at its time limit is no longer reported as “no matches”.
- **A failed automatic summary isn’t asked for again before every step of the same task,** and compaction sizes earlier turns as they’re actually sent.

## 0.2.2 (2026-11-07)

- **No text alongside tool calls.** The model now goes straight to its calls (you see each step), writing only to ask you something or flag a surprise. Less visible text in a chat also gives a model less to copy when it starts thinking out loud.
- **Reads it already knows it needs go out together,** up to 8 in one reply, instead of one per reply: each extra reply sends the whole chat again. In a live test on a 12-module task, one model used 55% fewer tokens (1.23M to 0.54M on average) and the other about the same.
- **Questions come with a recommendation.** When a request is unclear and reading the code can’t settle it, the model asks one to three short questions, each with the choice it would make (“createdAt (recommended), updatedAt or shippedAt?”), so you can just say yes.
- **A long line can be read whole.** A line over 2,000 characters (a long string, a Markdown paragraph, a SQL query) is still shown by its start in a wide read, but a read of one to three lines now shows it whole, up to 30,000 characters, and the note says how.
- **Fix: symbols with no path, for a name defined in several files, used only the first.** It now shows every definition (up to 5), or for references, names the other files where it’s defined. And for TypeScript and JavaScript functions it now finds the definition at all: VS Code names them with their parentheses there, so they never matched and fell back to text matches.
- **edit_file forgives indentation that’s off by one even amount.** When old_text matches in one place with every line indented by the same amount more or less than the file (a deep block copied a level off), it’s applied at the file’s own depth, new_text shifted the same way, and the model is told. Uneven indentation, or tabs for spaces, is still refused rather than guessed at.
- **A missed edit shows the file’s lines.** When old_text isn’t found but its first line is, the error includes the lines around there as they are now (up to 40), so the next try copies from them with no read in between. old_text found in several places shows each of the first three with a line either side. In a live test, both models fixed the edit straight from those lines, 4 times in 4.
- **Several edits to one file in a reply are checked once.** The problems check waits for the last of them (up to 2.5 s saved for each of the others) and compares with the file as it was before the first, so a break that a later edit fixes is never reported. If the later edit fails, the check still runs.
- **Fix: a plan step marked done in the same reply as the next step’s first reads swallowed those reads.** A step now ends where the reply that finishes it begins.
- The “Writing …” line finds the file a call is about near the call’s start only, and before its content (whose text may hold a “path” of its own), instead of rescanning the whole call as it streams in.
- **A used-up allowance is recognised from the gateway’s words too.** A 429 that says its credit limit or quota is reached now counts as used up even without an allowance header or a long Retry-After: it isn’t retried, it shows as used up (with Resume for after the reset), and the status bar’s allowance goes to 0. The limit and the reset time are read from the message when no header gives them (“500/500 credits used … reset is in 3h 12m”), and the message says when it resets: “The allowance is used up (500 credits). It resets in about 3 hours, at 4:12 PM.” A 429 that asks for a short wait is still retried, even if it says quota.

## 0.2.1 (2026-11-06)

- **Scroll to bottom.** Scroll up in a chat and a round ↓ button appears just above the box; it takes you back to the end.
- **problems checks files that aren’t open.** Some language support (TypeScript’s among it) only checks files in an editor tab, so a file Solder had changed but you didn’t have open came back “not checked”. It’s now opened in a background tab for the check, which leaves the editor you’re looking at and the cursor where they are, doesn’t replace a preview tab, and is closed again afterwards. A clean file no longer reads as unchecked where that kind of file does get checked, and when a file really can’t be checked, the model now tells you.
- **Fix: Done in Settings (or leaving the guided setup) opened the chat at its start.** It now opens at the end, where you left it.

## 0.2.0 (2026-11-06)

- **The plan stays in view while it works.** A compact copy of the checklist sits just above the message box while a task with unfinished steps runs, so it no longer scrolls away as the steps pile up. The card in the chat stays where it was.
- **Plans from two steps up.** The model now sets out a plan for any task of two or more steps, not three.
- **Nothing already embedded is sent again by accident.** A docs folder that drops off the list (removed, or a settings file lost for a while) keeps its index and vectors for 14 days, out of searches, so putting it back costs nothing. Vectors made with another embeddings model are no longer deleted when you switch. A file that looks changed keeps the vectors of its unchanged passages, so a copy with new dates sends nothing and an edit to one function sends one passage. And an embedding run of 300 passages or more now asks first, with its estimated tokens (Embed them, or Not now).

## 0.1.8 (2026-11-06)

- **Plans for longer tasks (an 11th tool, `plan`).** For a task of three or more steps, the model sets out a plan: each step's goal, which you see as a checklist in the chat (done ✓, now, to do), and the details it needs, which only it sees. When it finishes a step it writes notes on what it did and what later steps need, and that step's tool output is then left out of the chat, replaced by the notes, so long tasks stay small and focused.
- **Read other chats while one works.** The chats list opens any chat while Solder is busy in another. A banner there says where it's working, or that it's waiting for your approval (with a notification too), or that it finished, with a button to go back. The task's live text, approvals and messages you queued stay with its own chat; you can't send from another chat until it's done.

## 0.1.7 (2026-11-06)

- **Minified and generated files.** A search that matches inside a very long line (a bundled `extension.js`, minified code, one-line JSON) shows the text around each match instead of the line's first 300 characters, where the match almost never is. `read_file` shows such a line by its first 1,000 characters with a note to search instead of reading it in pieces, then goes on with the next lines. In a live test on a minified bundle, both models got the answer right 4 times in 4 (0 in 4 before), with a quarter of the tokens.

## 0.1.6 (2026-11-05)

- **Docs search by meaning (optional).** Settings → Your docs → **Keywords + meaning**, with your gateway's embeddings model (**Test** checks it). Each passage gets a vector from the gateway, kept in the same local SQLite index; a search ranks passages by meaning as well as by keywords and merges the two, so it finds passages that say the same thing in other words. Only new and changed files are sent again. Each run's token count is in the log. Off by default: it sends your docs' text to the gateway once.
- **Scripts are cut into better passages.** A `#` line starts a new passage only in Markdown and Office files; in a script it's a comment, so commented scripts are no longer split into fragments. Passages also end at a blank line once they're reasonably full, so code tends to break between functions. The docs index is rebuilt once to re-cut existing files.
- **Docs search returns the best 5 passages,** not 10: less to resend with every step.

## 0.1.5 (2026-11-05)

- **Fix: find_files missed files whose name differed in case.** VS Code's file search matches case exactly, even on Windows, so looking for newdomainnetbioscheck.ps1 found nothing when the file was NewDomainNetbiosCheck.ps1. Names now match regardless of case, and when VS Code's file search finds nothing, Solder walks the folder itself before saying there are none. Content search's fallback uses the same.

## 0.1.4 (2026-11-05)

- **Multi-folder workspaces.** Every folder in the window counts as the workspace: searches and file lists cover them all, edits in any of them don't ask, and each folder's AGENTS.md is followed. The working folder can be in any of them; choosing one outside the window offers to add it to the workspace.
- **Chats follow their folder.** They're kept in Solder's global storage, marked with the folder they were started in, so adding a folder to the window (which makes it a new workspace to VS Code) no longer hides them. Existing chats are copied over the first time; the old files are left as they were.

## 0.1.3 (2026-11-05)

- **The chats list is grouped and has a right-click menu.** Pinned chats come first, then today, the last 7 days, the last 30 days and older; archived chats are folded away at the end. Right-click a chat (or Shift+F10) to pin, rename, fork, archive or delete it.
- **Fix: edits refused as "changed on disk" when nothing had changed.** A file with mixed line endings (such as a script saved with LF, then signed, which adds CRLF lines), a BOM or UTF-16 never matched VS Code's copy, so every edit to it was refused. The check now compares the text, as Undo's does.
- **Signed scripts cost far fewer tokens.** A digital signature block (PowerShell, VBScript, JScript) is one line in what the model reads, in git diffs and in the docs index, instead of about 3,000 tokens of base64. After an edit to a signed file, the model is told the signature is now invalid, so it reminds you to sign it again.
- **A reply that goes quiet says so.** After its words stop (while it writes a tool call, such as a long file), the panel shows Thinking…, then Still working… with a clock. Gateways that stream tool calls show what is being written and how much: Writing scripts/app.ps1 · 14.2 KB so far.

## 0.1.2 (2026-11-05)

- **Slash commands:** type **/** in the box for a list. **/new**, **/fork** (carry on in a copy of this chat), **/compact** (summarise now, optionally saying what to keep), **/rename**, **/model**, **/effort**, **/review**, **/settings** and **/help** (opens the guide).

## 0.1.1 (2026-11-04)

- Out of preview.

## 0.1.0 (2026-11-04): the first release

Solder is a lean coding agent in VS Code's side bar. It works with any OpenAI-compatible Chat Completions endpoint that supports tool calling.

- **Ten tools, and no shell:**
  - `read_file`: also reads Word, Excel and PowerPoint files;
  - `symbols`: an outline, a definition, and the places a name is used;
  - `search`: the workspace, or your own docs folders;
  - `find_files`;
  - `changes`: what's changed in git;
  - `edit_file` and `write_file`;
  - `move_item`: move, rename or copy;
  - `remove_item`;
  - `problems`.
- **Every edit can be reviewed and undone.** Solder asks before it:
  - deletes anything;
  - changes a file outside the workspace, or one with unsaved changes;
  - changes git's or VS Code's own files;
  - reads a file outside the workspace and your docs folders.
- **Your docs:** a local full-text index of your own reference folders, covering plain text and Office files, kept on your PC.
- **Made for a metered gateway:**
  - old tool output is cut down to short stand-ins;
  - the older part of a long chat is summarised;
  - busy answers are retried, and nothing that may have been billed is sent again;
  - when the daily allowance runs out, Resume carries on once it resets.
- **The panel:**
  - colours from your VS Code theme;
  - streaming answers;
  - step lines with times;
  - queued messages;
  - starter cards;
  - guided setup;
  - settings inside the panel;
  - saved chats that are named for you.
- **From the editor:** right-click a selection and choose **Solder → Explain this**, **Fix this** or **Add to chat**.
- **Privacy:**
  - Solder contacts only your endpoint: no telemetry;
  - the key is kept in VS Code's secret storage;
  - Undo's backups are capped by **Storage limit** (5 GB by default);
  - **⋯ → Copy diagnostics** copies a log with no file contents or keys, for support.
