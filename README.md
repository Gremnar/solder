# Solder

**Trace a bug across files, fix it and review the diff in VS Code.** Solder is a coding agent in the side bar. Connect your OpenAI-compatible Chat Completions endpoint and start with a read-only question.

> Where do we round invoice amounts? The exported total is a cent higher than the total on screen.

[Get started](#getting-started) · [Choose a model](#tool-models-and-assist-models) · [Settings](#settings) · [Privacy](#privacy) · [For admins](#built-for-organizations)

<p><img src="media/screenshots/finished-chat.png" width="380" alt="A completed chat with the steps Solder took, Review and Undo controls, and the answer"></p>

- **[Steer a running chat](#steer-a-running-chat).** Send “Check the export first. Leave the display alone.” Start a [parallel chat](#parallel-chats) to investigate a different issue.
- **[Review and undo edits](#review-and-undo).** See what changed in each file. [Command approvals](#run-project-commands) show the exact command, working folder and any explanation from the model.
- **[Choose what Solder remembers](#project-knowledge).** Automatic memory is off by default. Approve project memory and cross-project preferences separately. Private notes stay out of chat until you attach and send them.
- **[Work on Windows network drives](#windows-network-drives).** Use a mapped drive or UNC share, including over VPN. Keep chatting while project details and skills load in the background.

## Getting started

1. **Open a trusted folder** in desktop VS Code 1.100 or later. Solder doesn’t run in Restricted Mode or virtual workspaces.
2. **Install Solder** from the Extensions view. For offline installation, choose **⋯ → Install from VSIX…** or run `code --install-extension gremnar.solder-<version>.vsix`.
3. **Open Solder in the Activity Bar** and follow the setup prompts. To run them again, choose **⋯ → Guided setup…**.
   - Enter the full gateway URL ending in `/chat/completions`. Supply your API key if required. You can leave it blank for a local server that needs none. Solder uses VS Code’s secret storage and checks the connection by listing models.
   - Choose a default model. Use **Tool** for native tool calling or **Assist** for chat-only models. Setup can [check a listed Tool model](#tool-models-and-assist-models) for you.
   - Skip the optional [docs folders](#your-docs) and [rules](#instructions-it-follows) for now, or add your own. Leave changes off to explore first.
4. **Ask about your code.** Pick a starter card, or select a function in the editor and ask “Where is this called?” Press **Enter** to send or **Shift+Enter** for a new line.

<p><img src="media/screenshots/new-chat.png" width="380" alt="A new chat: starter cards for common tasks"> <img src="media/screenshots/guided-setup.png" width="380" alt="Guided setup: choosing the default model"></p>

## Read-only mode

By default, Solder can read, search and explain your code. It can suggest a patch, but it can’t change files or run commands or tests. Your [gateway still receives relevant code](#privacy).

Choose **Enable tools** at the top of the panel when you want Solder to edit. You can also choose during setup or switch back under **Settings → Connection → Changes**. With changes on, ordinary workspace edits can go straight to disk. Solder asks before [deleting files](#file-approvals) or [running a new command](#run-project-commands).

## Using Solder

### Steer a running chat

Press **Send** or **Enter** to change direction in a Tool or Assist chat. Typing alone leaves a draft. Solder skips calls that haven’t started in the current batch and withdraws pending file approvals. Work already underway can finish. Completed edits remain available for [Review and Undo](#review-and-undo).

- A **queued** message normally goes with the next tool result. If the answer finishes successfully first, Solder can send it as a follow-up in the same chat with its working folder and eligible attachments. Images wait for you to send them when the chat is idle.
- Choose **×** to take back an unsent message. If you stop the reply or it fails before delivery, check the original chat’s draft. You get back the text and recoverable attachments, including a selection as pasted text.
- Solder also returns the draft if the model, endpoint, Tool or Assist mode, project, folder or read-only setting has changed by the time the follow-up would start, or if an attached path is missing. Check the chips and send again when ready.

Use **Stop** or **Esc** to end a reply. After a stop or connection problem, **Resume** can continue from the last finished step.

### Parallel chats

Start another chat with **+** or switch from the title menu. Up to four Tool chats can run at once per VS Code window. Assist chats don’t count toward that limit. Each chat has its own **Stop**, approvals and results. Return to a chat to answer its approval card.

### Review and Undo

Expand a step to see its output and elapsed time. After the reply, expand the folded row to inspect individual steps. **Review** or **Review all** on that row compares each file before the turn with its current contents, including any later edits.

- Use **Review** on an edit to open its diff. Choose **Undo** on a step, or **Undo all** when two or more changes can be undone. Solder tells the model about completed undos with your next message.
- If a file changed since the edit, review the warning. **Undo anyway** and **Undo all anyway** can overwrite later edits or signatures. Choose **Undo unchanged only** when offered to skip changed files.
- A batch can stop partway. Files already restored stay restored. Check the reported count and remaining changes before retrying.
- If Undo can’t move a new file or copy to the Recycle Bin, as can happen on a share, choose **Retry Recycle Bin** or cancel and try later. **Delete permanently** is offered only when Solder can verify that item. It bypasses the Recycle Bin for that item alone and cannot be undone.

If an edit stops with **Check unsaved edit**, compare the editor with the saved file before merging. **Check file** means a save may already have reached disk. Inspect both copies and the **Review** diff before retrying or undoing. Undo covers Solder’s file changes only. It can’t reverse the effects of programs you run.

### File approvals

With changes enabled, Solder can normally edit files in any open workspace folder and in the chat’s scratch folder. The following actions need approval.

- deleting a file or folder, even in scratch
- editing a file with unsaved changes, or writing, moving or copying outside the workspace and this chat’s scratch folder
- changing instruction files such as `AGENTS.md`, a project’s `.solder` folder, `.git`, `.vscode`, `.gitattributes`, `.gitmodules`, `.gitconfig` or a `.code-workspace` file
- running the Git changes tool outside the workspace

Reads and searches outside the workspace, scratch, docs and skills folders normally need approval. Solder can read and search files you attached by path without asking again. Its built-in `solder:help` reference is also available without approval. External network paths can be refused outright.

For a proposed text edit, check the removed and added lines. Use **Show diff** when available to compare the whole file. You can leave a note for the model with **Allow** or **Decline**.

<p><img src="media/screenshots/approval.png" width="380" alt="Solder asks before changing AGENTS.md: the lines it would remove and add, a note for the model, Allow, Decline and Show diff"></p>

### Working folders

- Select the folder chip above the box or right-click a folder in Explorer and choose **Solder: Work in this folder**. The choice applies to your next turn. Relative paths start there, and searches default to that folder.
- Without a selection, relative paths start in the main folder and searches span all open workspace folders. Use **File → Add Folder to Workspace…** to add another. If you pick a working folder outside the window, Solder offers to add it.
- Git changes uses the selected folder. With none selected, Solder finds the only workspace folder using Git or asks for a path when several qualify. Check the [launch folder for commands](#run-project-commands) separately.

### Windows network drives

Open a mapped drive or UNC share directly in a trusted Windows desktop workspace. Commands can start on the share and keep a mapped drive letter. File edits and ordinary Undo can proceed after a timestamp-only change when Solder verifies that the file and its contents are the same.

On a slow VPN, project details and skills load in the background. If VS Code returns no file matches, Solder checks plain names against files and folders in one pass. **Stop** cancels the search. If [project knowledge](#project-knowledge) is unavailable, reconnect the VPN and check every open folder. Use the same share path consistently. Different names for a share can have separate notes and approvals.

### Attachments and editor actions

- **Open file or selection.** Click its chip above the box to include it or click again to leave it out.
- **From the editor:** select some code, right-click, and choose **Solder → Explain this**, **Fix this** (it sends the problems VS Code shows in the selection too) or **Add to chat** (the selection goes with your next message).
- **Text files and pastes.** Use the paperclip for logs, scripts and configuration files. Solder extracts text from Word, Excel and PowerPoint files. A paste longer than 40 lines or 4,000 characters becomes an attachment. Click a chip to inspect it or **×** to remove it.
- **Attachment size.** Chips show estimated tokens or **by path**. Up to about 40,000 characters of text attachments per message go in full and can count again at every step. Larger files and overflow attachments go by path so Solder can read parts as needed. It saves long pastes in its own storage first.
- **Images.** In a chat with an image-capable Tool model, paste a screenshot or attach a PNG or JPEG. Click the chip to view it. Assist models accept text only. If an Office selection includes text and an image, Solder pastes the text.
- **Image cost and storage.** Solder can resize large images and resend them on later requests. It estimates about 1,100 tokens at full detail and 300 at low detail. Cost depends on your model and [prompt caching](#tokens-and-cost). Solder stores attachments locally and removes images 90 days after their last attachment.
- **File names in an answer** are links: click one to open the file. Right-click it (or press **Shift+F10**) to copy the name, copy its full path, open it, or show it in the file explorer.
- **Paste in terminal.** On shell code blocks, this button sends text to VS Code’s terminal without pressing Enter. Check the code before pasting. Some shells can run each line of a multiline paste immediately. The [project command tool](#run-project-commands) has its own approval card.
  - In a recognized PowerShell terminal, Solder normally wraps multiple lines in `Invoke-Expression @'…'@`. The script waits for Enter, handles an `else` or `catch` on its own line and leaves variables in your session.
  - For other terminals or code that can’t be wrapped, such as a `using` statement or a line starting with `'@`, expect a multiline warning. **Paste, and don't ask again in this chat** turns off Solder’s warning for this chat only. VS Code can also show its own warning.

### Slash commands and shortcuts

Type **/** to see the list. Use the arrow keys to move, **Enter** or **Tab** to choose and **Esc** to close it.

- **/new** starts a new chat (in no project), and **/fork** carries on in a copy of this one (the original stays as it was).
- **/compact** summarises the chat to save tokens. Add what matters most, as in `/compact the API names`.
- **/rename**, **/model** and **/effort** change this chat's name, model or effort, as in `/effort high`.
- **/assist** and **/tool** switch between [model types](#tool-models-and-assist-models) when available.
- **/plan** followed by a task asks for a read-only plan.
- **/review** reviews uncommitted changes read-only. Use `/review main` to compare against a Git base or `/review fork main` to review in a copy of the chat.
- **/direct** keeps a task and any Resume with the main model. Try `/direct Rename total to cents in the four examples`. Normal tools and approvals still apply. The next task can [use workers again](#following-up-across-files). Switching tools can reduce prompt cache savings.
- **/coordinate** gives 2–3 Tool editors a shared plan for independent edits across 4–12 files. Use a writable Tool chat with delegation enabled and no images. Include all requirements in the command. Keep the task and context, including selections and attachments, within 6,000 characters after JSON encoding. Solder restores longer requests before sending. Editors can cost extra.
  - `/coordinate --review <task>` allows **one additional billed Tool request** to review excerpts of the combined saved edits without tools. Expand the last editor step for findings. The chat keeps the response, including quoted code. Check later fixes separately. Resume never starts another group or review for this command.
- **/skill** turns the current task into a reusable [skill](#skills). In a new chat it opens the skill form. Add a topic to describe what to write, as in `/skill how we name branches`.
- **/settings** opens [Settings](#settings). Add a tab name, as in `/settings memory`. **/help** opens this guide.
- **/pet** toggles a small companion that reacts to the chat, off by default. Pick a robot (`/pet bit`), cat (`/pet flux`), ghost (`/pet wisp`), axolotl (`/pet bloop`), dragon (`/pet spark`) or duck (`/pet pip`). Use `/pet corner` to toggle its corner. The panel draws it locally and sends nothing about it to the model.

### Chat controls

- **Command Palette.** Press **Ctrl+Shift+P** and type *Solder* to start, rename, fork or summarise a chat, review changes, attach files, switch models, set effort, open Settings or Projects, or choose a pet.
- **Edit or delete a message.** Point at one of your messages for the pencil and the bin at its bottom-right. **Delete** takes that message and its reply out of the chat, after asking. **Edit** takes it and everything after it, and puts your words back in the box to fix and send again. Files Solder changed stay as they are: only the conversation forgets. A message that's been summarised can't be changed.
- **Models and effort.** Use the picker beside Send to switch models. Right-click a model or press **Shift+F10** to **Set as default** for new chats. In a Tool chat, click the effort level to open the menu above the input. Choose **Low**, **Medium**, **High** or **XHigh**. Higher effort can take more time and tokens. Some endpoints map XHigh to High.
- **Chats** are saved per workspace. The title menu lists them: pinned ones first, then by age (today, the last 7 days, the last 30 days, older), with archived ones folded away at the end. With [projects](#projects), the list is grouped: the project you're in, your other projects (folded until you click one), then **Other chats**. **Right-click** a chat there (or press **Shift+F10**) to pin, rename, fork, archive or delete it. Solder names each chat after its first answer, and again after the third; a name you give it is kept.
- **New chat.** **+** in the bar starts a chat in no project; the arrow beside it starts one in a project of yours, or makes a new project.

<p><img src="media/screenshots/slash-commands.png" width="380" alt="Typing / in the box: the list of slash commands"> <img src="media/screenshots/chats-menu.png" width="380" alt="The chats list, grouped by project and then by age with pinned chats first, and the right-click menu on a chat"></p>

## Following up across files

When delegation is enabled, the Tool model can start workers immediately for independent jobs. Keep iterating in the same chat. For example, ask Solder to trace and fix a pricing rule and a separate notification bug. On the next pass, changing two known prices can be quicker for the main model to handle directly. If the follow-up needs the pricing investigation again, the main model can bring back just that worker. You never need to copy a worker ID.

Solder asks the model to reconsider each follow-up. It should do routine work itself when the chat or one batch of reads and edits is enough. It should resume a worker when recovering that worker’s context would take several steps. A request to use parallel workers on the first pass applies to that pass. Ask for them on every pass if you want continued parallel work. These choices are up to the model. The files, permission and scope checks still apply.

The main model gets a short list of eligible workers with their assignments, files and edit boundaries. A returning worker keeps its own conversation. It must have a fresh grant for the paths it will edit, within its original scope. Regular approvals, Review and Undo still apply. Use `/direct` to keep a task with the main model.

- Same chat and VS Code window only. Solder keeps up to six recent Tool workers per chat and 24 per window in memory. They expire after two hours of inactivity or when the extension reloads. A fork starts without them.
- Solder retires a worker if you remove one of its earlier assignments or undo its changes. Unsaved edits, changes to its files, compaction, a different connection or model, or new instructions can also prevent reuse. A search alone cannot establish current file contents. Assist workers and `/coordinate` editors start fresh. Turns sharing project notes or inspection frames keep worker histories separate.
- The provider may discount repeated input. A long worker history can also cost more to resend. **Copy diagnostics** shows recorded Tool worker runs, resumptions, input tokens and reported cache hits. Those tokens already count toward the chat total.

## Inspecting a saved page

For text alone, select a passage in Live Preview of an HTML file in a trusted workspace and choose **Add preview selection to Solder draft**. The button doesn't show on SVG, Markdown or other static previews. In Static Preview, use **Add selection to draft** for a marked area, a passage from **Page text** or both. The status says when text is included. Close **Page text** to leave the passage out. Review the chip before sending.

1. Save a self-contained HTML or SVG file and choose **Open Static Preview for visual inspection** from its editor or the camera on Live Preview. Check the 1024 × 768 canvas. It can differ from the running page.
2. Choose **Inspect with Solder** and confirm the image-capable Tool model. Describe what to check, then press **Send**. This shares the entire image even if you marked an area. Use `/plan` or `/review` for a read-only inspection. Remove images before `/coordinate`.
3. Solder can send up to three new views after batches of saved changes to that file during this turn. Each request can bill for earlier views again. Check the latest edit yourself if the limit is reached. Stop or close Static Preview to end inspection. To recheck later, inspect the saved file again and send a new request.

Use UTF-8 files up to 512 KB under a trusted local workspace or this chat's scratch folder. Open the file by its full path without links or Windows short names. Each PNG must fit in 1 MB. Scripts, linked resources, embedded images, live servers and interactive states are unsupported. Preview pixels stay in memory for the inspection. Chat history retains labels and any sent text or coordinates. Resume and Edit cannot replay those pixels. Ordinary image attachments remain in local storage.

## What it can do

Solder reads and edits files with built-in tools. For checks that need a program, use a Tool chat with changes enabled in a trusted local workspace. [Project commands](#run-project-commands) need no extra setup. The separate [Node.js test runner](#run-selected-tests) is opt-in. Both require approval for new commands.

Only the main chat can run programs. Workers, Assist chats, read-only tasks, `/coordinate`, turns with a manual note and visual inspections can’t run them. Your organization can [restrict execution](#built-for-organizations).

| Tool | What it does |
|---|---|
| `read_file` | Reads a file, or a range of lines. It sees unsaved changes, and reads Word, Excel and PowerPoint files as text. |
| `symbols` | A file's outline (classes, functions, methods), or where a name is defined and every place it's used, from VS Code's language support. |
| `search` | Searches the workspace, or your docs folders. |
| `find_files` | Lists files matching a pattern. |
| `changes` | Shows Git changes since the last commit or against a base, recent commits or line-by-line blame. |
| `edit_file`, `write_file` | Changes or writes a file (creating any folders it needs), then reports any new errors VS Code finds in it. |
| `move_item` | Moves, renames or copies a file or folder, creating any folders it needs. It never overwrites, and lists the lines that still use the old path so they get fixed. It can be undone. |
| `remove_item` | Deletes a file or folder, after asking. It can be undone. |
| `problems` | Lists the errors and warnings VS Code shows. |
| `run_tests` | Runs named Node.js tests in the working folder or the chat scratch folder. Off by default. |
| `run` | Starts a project command, such as a test, build, linter, script or app that exits. Available in a Tool chat with changes on. Asks before each new command. |

### Run project commands

In a Tool chat with changes enabled, ask Solder to run a project check. For example, “Reproduce the invoice bug with `python verify.py`, fix the calculation and run the check again.”

When the model supplies an explanation, it appears under **The model says:** on the approval card. Check the exact **Command** and **Working folder** before choosing **Run**. The command starts in the selected folder or a subfolder. With no selection, it defaults to the main folder and can use a full path in another open workspace folder.

<p><img src="media/screenshots/command-approval.png" width="380" alt="Command approval showing the model’s explanation, working folder, exact command and Run, Decline and Copy buttons"></p>

- **Run** approves this execution. **Copy** leaves the decision pending and copies the command for manual use. **Decline** skips this command and remaining calls in that reply. An optional reason goes back to the model so it can adjust.
- **Remember this command in this chat** allows the same command in the same folder to run again without asking. Files and scripts it uses can change between runs. Reloading the window, choosing **Forget** or changing trust, mode or policy can clear the permission.
- You can switch chats after approval. Output returns to the original chat. Commands in separate folders can run concurrently. Overlapping edits and commands wait for one another in the same window.

A step shows the explanation when available, status and execution time, excluding approval and folder waits. Expand it for the command, folder, exit status and output. Solder captures up to 2 MiB and returns up to 24,000 characters per command, keeping the start, first recognizable failure and tail of long logs. The default timeout is 120 seconds. A command can request 5–600 seconds. Use a terminal for interactive or long-running programs.

On Windows, Solder runs commands via PowerShell (preferring `pwsh.exe` if on `PATH`, else `powershell.exe`), preserving your real environment variables (`PATH`, `HTTP_PROXY`, `VIRTUAL_ENV`, etc.) and supporting pipelines, redirects, `.cmd`/`.bat` shims, and CLI tools. See the [command reference](docs/REFERENCE.md#project-commands) for details.

**Only approve code you trust.** Commands run with your account's permissions. They can change files outside the working folder, contact other systems, and print private information that reaches the model. **Stop** or timeout requests termination of the command's process tree, though detached background processes may outlive the shell. Review and Undo cover Solder’s own edits. They cannot undo a command’s side effects. See [Security](SECURITY.md) and [organization policy](https://github.com/Gremnar/solder/blob/HEAD/docs/POLICY.md).

### Run selected tests

In a trusted local workspace, set **Solder › Node Test Runner** (`solder.nodeTestRunner`) in your user settings to the full path of a trusted Node.js 24 or newer executable outside your projects. Use a Tool chat with changes enabled. Clear the setting to turn the runner off. Solder runs tests directly with Node, without a shell or package scripts. Your organization can disable it with [AllowTestRuns](https://github.com/Gremnar/solder/blob/HEAD/docs/POLICY.md).

Try asking **“Run `calc/add.test.cjs`, fix the addition bug if the test fails, then run the same file again.”**

1. Check the working folder and command on the approval card. Review the named tests and their imports, including any code Solder wrote. **Run tests** approves one run. **Copy command** copies the command for manual use in that folder. On Windows, paste it into PowerShell. **Decline** leaves the tests unrun and blocks further Node test requests for this task, including on Resume.
2. To allow repeats, tick the box before approving. The exception applies to this command in this chat and window until reload. A different test list, changed test contents or a different folder needs approval. Imported code can change between runs, which lets Solder fix the implementation and check it again. Use **Forget** to clear the chat's exceptions. If you select another chat, a new request waits for you to return and approve it. Hiding the sidebar with the same chat selected leaves repeat permission active.
3. Expand the step to see the command, folder and counts. Solder can use a failure to revise the code and request a rerun. **Stop** interrupts a running check. Review and Undo cover Solder's edits. They cannot reverse effects of running code.

Choose one to eight saved test files in the working folder (the main folder if none is selected) or the chat’s scratch folder. Use paths relative to that folder. Both `unit/price.test.js` and `.\unit\price.test.js` identify the same file. List it once. Absolute paths, UNC paths and `..` aren’t accepted. Names like `sum.spec.mjs` also work.

Each run uses one folder and one process. Keep scratch tests self-contained. Node has permission to read the folder, with no grants for writes or child processes. These restrictions and the scratch folder provide no security isolation. Run only trusted code. Successful runs return counts. Failed or incomplete runs can send up to 4,800 characters of output to the model. See [Security](SECURITY.md).

When execution is unavailable, ask Solder to write or show the test, give you a command to copy and mark the result **unrun**. You can attach the terminal output to continue.

## Your docs

Solder can search local and shared folders of reference material, such as in-house APIs, schematics and specifications. Docs search requires SQLite with FTS5 in VS Code’s runtime. Settings tells you if it’s unavailable.

- **Add a folder:** in the guided setup; with **Use as Solder docs** on a folder in the Explorer; or in the **Docs folders** setting. Each folder can have a short note on what's in it, which tells the model when to look there.
- **What's searched:**
  - any plain text: `.txt`, `.md`, `.rst`, `.html`, `.xml`, `.json`, `.yaml`, `.csv`, `.log`, and code and headers such as `.c`, `.h`, `.py`, `.cs` and `.ps1`, in UTF-8 or UTF-16;
  - Word, Excel and PowerPoint files: `.docx`, `.xlsx`, `.pptx`, and their macro versions.
- **What isn't:**
  - PDFs, images and scans;
  - the old `.doc`, `.xls` and `.ppt` formats;
  - files over 5 MB (40 MB for Office files);
  - anything beyond 20,000 files in one folder. `.git` and `node_modules` are skipped.
- **Privacy.** The index stays on your PC and refreshes in the background. With keyword search, Solder sends matching passages to the model as tool results. Search by meaning also sends text for embedding.
- **Search by meaning (optional):** in **Settings → Docs / RAG**, choose **Keywords + meaning** and your gateway's embeddings model (**Test** checks it). Searches then also find passages that say the same thing in other words, merged with the keyword results. It sends every passage of your docs folders to the gateway once, to be turned into numbers, then only changed files, plus each search's words. The log (**⋯ → Copy diagnostics**) shows the tokens each run used.
- **Start and Stop:** a big embedding run (300 passages or more) waits for you to press **Start embedding** in **Settings → Docs / RAG**, which shows how many passages and about how many tokens it is. It then carries on in the background, over several days if the daily budget makes it. **Stop embedding** holds it until you start it again; what's already embedded is kept and used.
- **Pace:** embedding sends at most 250,000 tokens a minute, so a big folder goes at a steady pace under what a gateway allows each minute. Change it with **Pace** in **Settings → Docs / RAG** (0 for no limit).
- **Near enough in meaning:** a passage counts only when it's at least so similar to your question, so a question about nothing in the docs brings back nothing by meaning (keywords still answer). The floor is a similarity of 0.58. Embeddings models score on their own scales, so the log (**⋯ → Copy diagnostics**) shows each search's best similarity; set **Meaning floor** to tune it for your model.
- **Sharing embeddings (optional):** embedding the same docs on every PC costs the same tokens every time. Set **Shared embeddings folder** (in **Settings → Docs / RAG**, under the embeddings model) to a folder your team shares, such as a network share. What one PC has embedded is put there, and the others take it from there: no tokens, nothing against the daily budget, and no waiting for it. A file's embeddings are used only where the file's text is exactly the same, with the same embeddings model; a file that changed is embedded again by whoever has it first. The folder holds numbers only, no text and no file names, but they're derived from your docs, so share it only with people who may read them. If the folder can't be reached, Solder embeds through the gateway as before. Admins can set it for everyone with the `EmbeddingsCache` policy.
- **A daily budget for it:** embedding counts against the same daily allowance as the models, so it's held to a budget of its own, 250,000 tokens a day by default (the gateway's day, from midnight UTC). Past it, embedding waits for the next day, and keyword search, and meaning over what's already embedded, go on. Change it under **Daily budget**, or choose **Raise for today** for a temporary increase. A local gateway normally bypasses the budget. The `EmbedDailyBudget` policy also limits memory search and model tests on local gateways.

<img src="media/screenshots/docs-settings.png" width="380" alt="Settings, Docs / RAG: the docs folders with notes, the index's status, search by keywords and meaning, the daily budget and the shared embeddings folder">

## Skills

A skill is your instructions for a kind of task: how you write PowerShell scripts, review a change, or add an API endpoint. The model is told what skills you have, and reads one whole before starting a task it covers.

- **What one looks like:** a Markdown file, named after the skill (`ps_scripts.md`). Its first line says when to use it; the instructions follow:

  ```markdown
  When to use: Writing or changing a PowerShell script.

  - Target Windows PowerShell 5.1: no ternaries, no ?? or ?. operators.
  - Use approved verbs (Get-, Set-, New-...) and full cmdlet names, not aliases.
  - Every script starts with a comment block saying what it does and how to run it.
  ```

  A file that starts with a front-matter block instead (`---`, then `description: ...`, then `---`), as Claude's and Codex's `SKILL.md` files do, works too: its description says when to use it.
- **Making one:** in **Settings → Skills**, **New skill…** opens a short form there: its name, and when the model should use it. **Create** makes it and opens it in the editor for you to write the instructions (**Solder: New skill** in the command palette opens the same form). Click a skill to edit it, or ✕ to delete it. If recycling fails, check whether the file is still there before trying again. Changes count from your next message.
- **Switching one off:** each of your skills has a switch in **Settings → Skills**. Off, the model isn't told about the skill; the file stays where it is. A project's page has its own switches, to have a skill on or off in that project alone (see [Projects](#projects)). Your organization's skills are always on.
- **Not sure how to write it?** Choose **I have an idea for a skill, but I don't know how to write it** in **Settings → Skills**. Solder asks you a few questions at a time, shows you a draft, and saves it once you say it's right.
- **Where they're kept:** in `Solder\skills` in your AppData folder (`%APPDATA%`), which the guided setup makes. To use a folder you already have, choose **Use a folder of skills…** in Settings, or right-click it in the Explorer and choose **Use as Solder skills**. New skills go in the first folder.
- **Saving one from a chat:** after a task you'll do again, type **/skill**. Solder writes up the task as a skill. Saving it outside the workspace or under `.solder` needs approval. `/skill` followed by what it's for (`/skill how we name branches: feature/<ticket>-<slug>`) writes one from that instead. You can also just ask in your own words.
- **The rules:**
  - one `.md` file per skill, directly in a skills folder (subfolders aren't read);
  - skills contain instructions only. Loading a skill never starts a command or grants permission to run one.
  - keep each to a page or two: the model reads up to 20,000 characters of one, and at most 50 skills are offered.
- **How the model uses them.** The model sees each skill’s name, file and purpose. When a skill applies, the model can read the full file without approval. Solder keeps it in context for the task. Changes follow the usual [file approval rules](#file-approvals). Settings flags files missing a “When to use” line or front-matter description.
- **For organizations:** the `SkillsFolders` policy gives everyone the same skills, from a share if you like; `AllowUserSkills` lets users add folders of their own beside them. See the [admin guide](https://github.com/Gremnar/solder/blob/HEAD/docs/POLICY.md).

<img src="media/screenshots/skills-settings.png" width="380" alt="Settings, Skills: each skill with when to use it and a switch, and the skills folders">

## Projects

A project is a folder with its own rules, skills and group of chats. The rules and project settings travel with the folder. Chats and private notes stay in your local VS Code storage.

- **Making one:** the **Projects** button at the top of the panel (or **Projects…** at the end of the chats list) opens the Projects screen. **New project…** asks for the folder. Solder adds a small `.solder` folder to it, holding the project's name and its skills.
- **Its chats:** the arrow beside **+** at the top of the panel starts a new chat in a project of yours (**+** itself starts one in no project); so does **+** beside a project on the Projects screen. A project's chat works in the project's folder, follows its rules and is offered its skills.
- **Finding them:** the chats list at the top of the panel is grouped by project: the project you're in comes first, your other projects are folded under it (click one to open it), and chats in no project are under **Other chats**. Each group is sorted as before: pinned first, then by age. The Projects screen lists every project with its chats too.
- **Where you are:** in a project's chat, the project's name shows before the chat's title at the top of the panel (`Work › Fix the build`). A chat with no name there is in no project.
- **Its page:** the arrow beside a project (or the project's name at the top of the panel) opens its page, where you can read all of it:
  - **Rules:** the project's `AGENTS.md`, shown in full. **Edit** opens it in the editor; **Create AGENTS.md** makes one if it has none.
  - **Skills:** the project's own skills, in `.solder\skills`. Click one to read it; **Edit**, **Delete** and **New skill…** work as in Settings. Only this project's chats are offered them, beside your own skills.
  - **Your skills in this project:** your own skills, each with a switch for this project alone: switch off one that doesn't fit here, or switch on one you keep off everywhere else. The project's own skills have switches too. The switches are kept in the project's folder, so they travel with it.
  - **Name:** change it there. The folder isn't renamed.
- **The folder is the project:** the code, its `AGENTS.md` and the small `.solder` folder together. Nothing needs moving into `.solder`: that folder only holds the project's name, skills and switches.
- **Sharing a project** with **Export…** writes one ZIP containing either the project's own files or the whole folder, code included. Both choices skip links and Solder's private storage, including chats, backups and attachments. The whole-folder export also skips Git history and `node_modules`. Review the remaining files for sensitive data before sharing. The project's rules, skills and skill switches come along. The recipient unzips the folder, opens it in VS Code and chooses **Use it…** on the Projects screen.
- **A project from someone else:** its rules and skills are instructions the model follows, so Solder asks before using a folder that's already set up as a project. **Read it first** (beside **Use it…** on the Projects screen, and in that question) shows its rules and skills, read-only, before you decide. Until you say yes, its skills and skill switches aren't used. Its rules file is the exception when the project's folder is itself open as your workspace: a rules file at the top of a workspace folder applies to every chat there, as any workspace's does, so read it first. A project can't change your settings, what needs approval, or read-only mode; its skill switches only decide which skills its own chats are offered, and your organization's skills stay on.
- **Removing one:** **Remove from my projects** on its page takes it off your list. The folder, its rules and its skills stay as they are, and its chats move to **Other chats**.
- **For organizations:** when the `SkillsFolders` policy sets the skills and users can't add their own, a project's skills aren't used either.

<p><img src="media/screenshots/projects.png" width="380" alt="The Projects screen: each project with its chats, and the chats in no project"> <img src="media/screenshots/project-page.png" width="380" alt="A project's page: its name and folder, its AGENTS.md shown in full, and its skills"></p>

<p><img src="media/screenshots/new-chat-menu.png" width="380" alt="The arrow beside New chat: a chat in no project, a chat in one of your projects, or a new project"> <img src="media/screenshots/project-skills.png" width="380" alt="A project's page, further down: switches for the project's own skills and for your skills in this project"></p>

### Project knowledge

Open **⋯ → Project knowledge…** in a trusted desktop workspace. Pick a working folder if several roots apply. [Mapped drives and UNC shares](#windows-network-drives) work when Solder can verify the folder. Notes, memories and memory vectors stay in your local VS Code profile, outside the shared project.

For a decision you want to share only when you choose, use [personal notes](#personal-notes). For automatic recall, you can approve project and personal memory independently. Both start off. Matching text can go to your approved gateway.

#### Try automatic memory

In a chat with changes enabled, select the brain in the chat header or open **Settings → Memory**. Turn on **Automatic memory**. It defaults to off and a workspace can’t enable it. Turning it on resumes previous approvals. Turning it off pauses both levels, including meaning search and Assist review. You can still inspect or forget entries and revoke approvals. Your organization can [manage the switch](https://github.com/Gremnar/solder/blob/HEAD/docs/POLICY.md) without granting access to either level.

<p><img src="media/screenshots/memory-settings.png" width="380" alt="Memory settings with the Automatic memory switch and separate Project and Personal controls"></p>

1. Choose **Project → Enable project…** to remember decisions and file discoveries in this project. Outside a listed project, this follows the working folder or sole workspace root. Leave personal memory off to limit automatic recall to this project or folder.
2. To carry preferences across projects, choose **Personal → Enable personal…**. Check the gateway. This applies to trusted local projects and folders in this VS Code profile, including new ones. Try “Across my work I use Windows PowerShell 5.1. Can you check this script?” in a regular Tool or Assist chat.
3. Open **Personal** to see whether the model saved the preference. In a new project, ask “Which PowerShell version should I target?” Solder can include up to three matches across both levels automatically. Select the **Memory** chip under your question to inspect each match, its scope and why it matched.
4. Back in the first project, try “This utility uses PowerShell 7.4.” A project decision takes precedence there. Written instructions always come first. Put About Me preferences you want in every chat in **Settings → Rules → Your rules**.
5. Search **Recently modified** by topic or text. Choose a topic to inspect it, **Correct** to protect an edit, or **Forget…** to confirm removal. **Personal → Pause here** excludes this project or working folder. Turning either level off keeps the entries and any folder pause. A changed, missing or unsaved source hides its finding until reviewed.

Hover over the brain for readiness or setup guidance. **Read** flashes when a request uses saved entries. **Saved**, **Corrected** and **Removed** appear after a local change succeeds. Check the Memory chip for skipped or failed changes. Private notes still require Attach and Send in **⋯ → Project knowledge…**.

Both Tool and Assist can look up an earlier decision even when the current question uses different words. Try “Use tabs for ledger exports,” then “Switch to commas instead.” The model can search for the earlier topic, read its current version, and replace it. “Drop the ledger export rule” can retire it. Removing a local exception lets a personal default apply again.

In an ordinary Tool or Assist chat with changes on the model can also request more entries from enabled levels with `memory_search` and `memory_read`. Lookups are local. Returning results to the model takes another chat step, which can cost tokens. `memory_commit` proposes one change per answer and can travel with the final reply. A staged change saves only after a successful answer. Check **Memory** under your question for the outcome. Stop discards pending changes. “Don’t save this” still allows recall. “Don’t use memory” skips both on that message.

A project decision can come later in your message, for example “Tabs broke the importer. Use commas for ledger exports.” If you steer a running turn, Solder drops pending memory changes and keeps authorized lookups available. Send a new decision as a separate message after the turn finishes to let the model save it.

Personal saves use your first sentence verbatim. Solder screens for clear, reusable preferences and environment constraints. Ambiguous choices can stay local or be skipped. No existing note, project fact or chat archive becomes personal memory.

**Optional search by meaning.** Local keywords work by default. For paraphrases, set **Settings → Docs / RAG → Embeddings model** on the same gateway origin as chat. Docs can stay on **Keywords** with no folders. **Test** sends a short sample sentence and can cost tokens. Check daily usage and any available temporary increase on that screen. In **Settings → Memory**, expand **Meaning search & Assist review** for either level and set up meaning search separately. Review the model and gateway before enabling. Each eligible question can send up to 2,000 characters of the question and up to 32 missing or changed memory texts total across approved levels. A large list builds over multiple questions. Each batch can cost tokens against the shared daily budget. Keywords keep working across the list while the index grows. Vectors stay in local profile storage.

Try a fresh chat after saving “Use LDAP queries over slow connections.” Ask “How can we fetch domain accounts on a sluggish VPN?” The **Memory** chip shows whether meaning helped or Solder used keywords alone. Match quality depends on the embeddings model. Turn meaning off to clear that level’s vectors. Turn it back on to rebuild them.

**Optional review.** At either level set up **Assist review** only if you know the listed model is unbilled. Every five eligible turns in a folder, one review can send up to five screened statements from recent messages and six memories to recover, correct or consolidate. Enable it separately at each level. The same model can review both together. Different choices run project review only. There is no paid fallback. Learning and recall work without review.

**Limits and sharing.** Matching and privacy filters can miss things. Keep sensitive details out. Solder stores entries locally as plain text, without a fixed count limit. Moving a folder or registering it as a project can start a separate list. Check the original list before making that change. Relevant topics and text go to the enabled gateway and count toward context. Changing gateways or using read-only mode pauses sharing. Forget cannot retract earlier requests, match indicators or quoted replies, or prevent learning the same fact again. Attachments, selections, slash commands, Resume and chats containing a sent manual note skip automatic memory.

#### Personal notes

Save a decision or finding in your own words, up to 2,000 characters on one line. The picker searches up to 100 notes by text or source. Select a note to view it in full, edit it, open its source or forget it.

- **Scope.** Chats in a listed project share its notes when that project is in the workspace. Other chats use notes for the containing workspace root, even when the working folder is a subfolder. Choose one folder when the chat spans several roots.
- **Source.** To add a link, place the cursor in a saved text file in that folder before saving the note. Solder keeps a relative path, line and file fingerprint. A change anywhere in the file, unsaved edits in this window or a missing file block attachment and Send. Review the note and use **Edit note or source…** to link the current file again or remove the link. Links exclude files over 2 MiB, linked files and common credential paths.
- **Reuse.** Choose **Attach to this chat…** to preview one note and the selected model. Click its chip to inspect it or **×** to remove it. Only **Send** in an idle chat includes its text as a paste. Check the other chips too, especially the editor selection. Commands and steering leave the note pending.
- **If a Send stops before dispatch**, review the restored draft and other attachments. A changed note, source, chat scope or recipient cancels that Send and clears the old chip. Reattach a current note if needed and press **Send** again. If another window deleted the chat, check the draft in the new chat.
- **Privacy.** Notes are unencrypted in Solder's local VS Code profile storage, outside project files and exports. Keep secrets out. No background generation, indexing or automatic recall. Notes survive chat deletion and removing a project from your list. Forget notes before removing the folder if you want them gone. **Sent text becomes chat history** and may be sent again or included in summaries and forks. Forgetting a note leaves those copies intact. Use the chat's message or chat deletion controls separately.

## Tool models and Assist models

Use **Tool** when your endpoint supports native function calls. Choose **Assist** when it serves a model for chat only. Both can search and edit files, use docs and skills, and follow the same file approvals, read-only mode, Review and Undo.

- **Tool** sends a system prompt and a `tools` array. The model replies with `tool_calls`. This mode supports effort levels, images on capable models, [workers](#following-up-across-files), [visual inspection](#inspecting-a-saved-page), commands and optional Node.js tests.
- **Assist** describes the tools in the message and reads requests written as text in the reply. It sends no system prompt or `tools` array. Use it for text tasks without an effort level. Billing depends on your gateway.

Solder treats models as Tool by default. Guided setup can test a listed Tool model when policy allows you to change its type. It skips the test for an unlisted ID you type or a model already marked Assist.

If a model guesses what’s in a file or says it can’t open one, check how it’s configured.

1. Run **Solder: Check connection** from the Command Palette (**Ctrl+Shift+P**). It lists models and tests a Tool model with a sample tool call. An Assist model skips that test.
2. “Works, tool calls included” confirms the round trip. If the model answered without a tool call and your endpoint serves it for chat only, choose **Mark as an Assist model**.
3. To change the type yourself, open **Settings → Advanced → Kinds of model**. Use **Refresh models** if needed. Move a model left for Assist or right for Tool. The picker tags Assist models. An organization can [set the types by policy](#built-for-organizations).

<p><img src="media/screenshots/setup-assist.png" width="380" alt="Guided setup: the chosen model answered without calling a tool, and Solder offers to mark it as an Assist model"></p>

## Assist models in detail

- **Steps.** An Assist model can request several tools in one reply. Solder allows 60 replies with tool requests per message by default (**Assist max rounds**). Assist chats don’t compact automatically. Use `/compact` to summarise a long conversation.
- **A reply that's cut off carries on by itself:** when an Assist model's reply stops partway (the stream ends early, the connection drops), Solder keeps what arrived and asks it to carry on, once, as **Resume** would. If that's cut off too, the error is shown with **Resume**, as before.
- **Carry-over:** when a whole conversation has to go to an Assist model in one request (a chat switched to one, a session that ended, or a gateway that keeps none), Solder sends as much of it as **Assist carry-over tokens** allows (200,000), newest first. Set it well inside what your Assist models can hold.
- **Sessions:** if your gateway keeps Assist conversations in a session, set **Assist session block** to the name of the object its responses carry it in. Solder then sends only each new message.
- **Switching.** If a Tool allowance runs out, Solder can offer to continue with a matching Assist model. A long chat can prompt you to summarise before switching in either direction. When the history exceeds the Assist carry-over limit, **Switch anyway** sends the newest part only. **Summarise, then switch** keeps a summary and recent turns.
- **Token estimates.** An Assist session can hold more history than the gateway reports on each request. Solder uses its own estimate when that is higher.

## Instructions it follows

- **`AGENTS.md`:** a plain text file you write yourself, in a project's top folder, saying what the model should always know about that project. It isn't made for you: **Settings → Rules → Create AGENTS.md** makes one to fill in. If your workspace has one at its root, Solder follows it. One in a subfolder applies once Solder reads files there. The **Instruction files** setting adds others, such as `CLAUDE.md`.
- **Your rules:** a few plain lines in the **Rules** setting, or in the guided setup, added to every chat.
- **Your skills:** instructions for particular kinds of task, read only when a task needs them (see [Skills](#skills)).

## Tokens and cost

Tool models receive the conversation with each request. On gateways without prompt caching, Solder trims older tool output, earlier file writes and repeated reads. With caching active it keeps earlier input stable so the provider can reuse it. The actual discount depends on the gateway.

- **Compact at tokens** controls when Solder summarises older Tool turns. The default is 100,000 tokens, or 225,000 while prompt caching is active. Start a new chat for an unrelated task to leave the old context behind.
- Attachments sent whole count again on later requests. Text beyond about 40,000 characters per message goes by path.
- When available, an Assist twin can write summaries and titles for a Tool chat. Check your gateway’s pricing before assuming these requests are free.

Under the box, **spent** adds up Tool tokens and **assist** counts Assist tokens. **In context** shows how much the active model currently holds. The status bar shows remaining allowance when the gateway reports one.

**Where a chat's tokens went:** **⋯ → Copy diagnostics** breaks them down, in numbers only: how many requests, tokens in and out, and what the tokens in carried over every request (tool results, the system prompt, the tool definitions, thought signatures and so on). It also shows what the next request holds, and how often a file was read again while its first read was still in the chat.

## Settings

Click the sliders button or type `/settings`. The six tabs are **Connection**, **Docs / RAG**, **Skills**, **Rules**, **Memory** and **Advanced**. A dot flags a tab that needs attention. If a save failed on another tab, **Done** shows the field and keeps your entry. Correct it or choose **Done** again to discard unsaved changes.

Set the API key in guided setup, with **Solder: Set API key** or under **Connection → API key → Save**. Use **Remove it** to clear a saved key. Keys stay out of settings.

The table covers Solder’s panel and VS Code’s user settings.

| Setting | What it's for |
|---|---|
| **Endpoint** | your gateway's `/chat/completions` address |
| **Model**, **Model filter**, **Model names** | default model, which models appear and short names for the picker |
| **Assist models**, **Tool models** | list of chat-only models or a pattern for Tool models. A nonempty list takes precedence. See [model types](#tool-models-and-assist-models). |
| **Assist session block** | gateway response field that holds an [Assist session](#assist-models-in-detail) |
| **Read only** | on by default. See [Read-only mode](#read-only-mode). |
| **Automatic memory** (`solder.automaticMemory`) | off by default. Resumes separately approved [project and personal memory](#try-automatic-memory) when enabled. |
| **Notify when away** | alerts for approvals, completed replies and failures when the panel is hidden or VS Code loses focus |
| **Auto-open Live Preview** | open supported HTML, SVG and Markdown after edits |
| **Effort** | default thinking level for Tool chats |
| **Prompt caching**, **Compact at tokens** | cache behavior and when to summarise [older Tool turns](#tokens-and-cost) |
| **Max rounds** | optional limit on Tool-lane replies with tool calls per message (`0` = unlimited, the default) |
| **Assist max rounds**, **Assist carry-over tokens** | the same limit for chats on an Assist model, and how much of a conversation is carried over to one in a single request (see [Assist models in detail](#assist-models-in-detail)) |
| **Rules**, **Instruction files** | what the model always follows |
| **Docs folders** | your own reference docs |
| **Docs search**, **Embeddings model** | keyword or hybrid [docs search](#your-docs) and the model for optional meaning searches |
| **Daily budget**, **Embed tokens per minute** | daily and per-minute embedding limits, each 250,000 tokens by default. A zero daily budget blocks embedding where enforced. Zero pace removes the minute limit. |
| **Meaning floor** | similarity threshold for docs and memory. `0` uses Solder’s default of 0.58. |
| **Shared embeddings folder** | a folder where PCs share docs embeddings, so the same docs aren't embedded by everyone (see [Your docs](#your-docs)) |
| **Skills off** | the skills you've switched off (the switches in **Settings → Skills**) |
| **Skills folders** | your skills (see [Skills](#skills)); a new one is saved in the first |
| **Node Test Runner** | full path to a trusted Node.js 24+ executable for [selected tests](#run-selected-tests), off by default |
| **Scratch folder** | optional local parent for per-chat scratch folders. Deleting a chat removes its scratch folder. |
| **Storage limit GB** | Undo backup limit, 5 GB by default. Solder removes the oldest backups first. |

## Built for organizations

Use Windows Group Policy or Intune to lock the gateway, restrict model choice, set rules and share docs, embeddings and skills. You can route **Send feedback** to an internal address. If Solder can’t read policy, it stays read-only and won’t connect.

- **ReadOnly** can enforce read-only mode or enable changes for everyone.
- **AllowRun=0** blocks general commands. **AllowTestRuns=0** blocks both general commands and the Node.js runner. Allowing execution grants no command approval. Each user chooses the test executable. The retired `solder.enableRun` setting has no effect.
- **AutomaticMemory** can lock the switch on or off. Turning it on resumes existing approvals. Users still approve each scope and gateway.
- **AssistModels** lists chat-only models. **ToolModels** identifies Tool models by pattern when no list takes precedence.

The [Group Policy and Intune guide](https://github.com/Gremnar/solder/blob/HEAD/docs/POLICY.md) lists supported values and explains how to deploy the ADMX and ADML templates shipped with each release. The Node.js executable, meaning threshold and individual disabled skills have no direct policy setting.

## Privacy

- **Network.** Solder sends model requests only to your configured gateway. Depending on the task and your settings, those requests can include code, attachments, retrieved docs, memories and command output. Approved programs and their imports can make their own network requests.
- **API key.** VS Code’s secret storage holds one key for a gateway origin (scheme, host and port). If you choose a different origin, Solder won’t send it the old key. An endpoint enforced by your organization can take the saved key with it.
- **Local storage.** Chats, Undo backups, private notes, memory and the docs index live in VS Code’s storage for Solder. Review [what happens to sent notes](#personal-notes) before sharing them.
- **A project's rules, skills and skill switches:** are in the project's own folder, so they go wherever you copy it. Its chats don't.
- **The shared embeddings folder (off unless you set one):** holds numbers derived from your docs, with no text and no file names. Share it only with people who may read those docs.
- **Feedback.** Solder has no telemetry or update check. The panel loads local assets. **⋯ → Send feedback…** opens your email app addressed to support or your organization, with the Solder and VS Code versions filled in.

## Troubleshooting

- **Can’t reach the endpoint?** Run **Solder: Check connection**. Check the Solder output for the model listing and, for Tool models, the sample tool call.
- **Memory setting missing after an upgrade?** Run **Developer: Reload Window** from the Command Palette.
- **"The allowance is used up":** your gateway's daily limit was reached. Everything so far is saved, so choose **Resume** once it resets.
- **A project's chat doesn't follow its rules or skills:** the project must be on your list (the Projects screen shows it; **Use it…** takes on one that's found in the window), and a skill must be switched on, in **Settings → Skills** or on the project's page.
- **The shared embeddings folder isn't used:** **Settings → Docs / RAG** says why under the field. It needs a full path you can read and write; when it can't be reached, Solder embeds through the gateway as before.
- **The outline or symbols come back empty:** VS Code has no language support for that kind of file, or it's still starting. Solder falls back to text search.

## Contributing

Read the [contributing guide](https://github.com/Gremnar/solder/blob/HEAD/CONTRIBUTING.md) or [report a security problem](SECURITY.md). Solder is MIT licensed. See the [changelog](CHANGELOG.md) for release notes.
