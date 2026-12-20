# Solder

**A lean coding agent beside your editor.** Solder sits in VS Code's side bar and reads, searches and edits the code in your workspace. It sends model requests only to the OpenAI-compatible Chat Completions endpoint you configure, such as your company's gateway or a server on your own PC. Models with tool calling and models without it both work; Solder only needs to know which is which (see [Tool models and Assist models](#tool-models-and-assist-models)).

<p><img src="media/screenshots/finished-chat.png" width="380" alt="A finished chat: the steps Solder ran, Review and Undo on its edit, and its answer"></p>

## Tool models and Assist models

**Solder works with two kinds of model, and needs to be told which kind each one is.** Both can read, search and edit your code through Solder's tools. What differs is how they ask for a tool. If Solder has a model down as the wrong kind, the model may answer without ever looking at your files, or say it can't open them: Solder isn't broken, it's one setting.

| | **Tool model** | **Assist model** |
|---|---|---|
| **What it is** | A model the endpoint serves with tool calling (OpenAI-style function calling) | A model the endpoint serves for chat only, without tool calling |
| **What Solder sends** | A system prompt, your messages, and its tools in the request's `tools` array | Your messages only: no `tools` array and no system prompt. Solder's tools and instructions are described in plain words inside your message |
| **How it asks for a tool** | A native tool call in its reply (`tool_calls`) | A short request it writes as text in its reply, which Solder reads and runs |
| **Which tools can it use?** | Workspace tools, plus approved project commands, and optional worker delegation, visual inspection and approved Node.js tests | Workspace tools, including search and edits. Approvals, Review, Undo, read-only mode, skills and docs also work. |
| **Each step** | Faster; takes a thinking level | A few seconds slower; no thinking level |
| **Typical** | Most OpenAI-compatible APIs, and local servers with function calling turned on | Models a gateway offers for chat without tool calling; some gateways don't count them against a daily allowance |

**Every model starts as a Tool model.** That's right for most endpoints. Change it only for a model your endpoint serves without tool calling. You don't have to know which those are: the guided setup and **Check connection** ask your model to call a tool, and if it answers without one, they offer to mark it as an Assist model.

**Signs a model is set as the wrong kind:**

- **A model without tool calling, left as a Tool model:** it answers in plain prose, says it can't open your files, guesses what a file says, or describes a step without taking it. Mark it as an Assist model.
- **A model with tool calling, set as an Assist model:** it still works, only more slowly and without a thinking level. Mark it as a Tool model.

**How to check and set it:**

- **Check a model:** run **Solder: Check connection** from the Command Palette (**Ctrl+Shift+P**). It asks the model to read a file with a native tool call. *"works, tool calls included"* means a Tool model. *"answered without calling the tool"* means tool calling isn't on for that model, and **Mark as an Assist model** on that message makes it one.
- **Set it:** **Settings → Advanced → Kinds of model**. Every model starts on the right, as a Tool model; move an Assist model to the left with its arrow. Assist models are tagged **Assist** in the model picker.
- **For organizations:** the `AssistModels` policy lists the Assist models for everyone, or the `ToolModels` policy marks the Tool models by a pattern in their names (see [docs/POLICY.md](docs/POLICY.md)).

<p><img src="media/screenshots/setup-assist.png" width="380" alt="Guided setup: the chosen model answered without calling a tool, and Solder offers to mark it as an Assist model"></p>

More on how Solder runs Assist models: [Assist models in detail](#assist-models-in-detail).

## Built for organizations

**Every setting can be enforced and locked through Group Policy or Intune.**

- **Read-only by default:** Solder starts unable to change files or run commands, for policies that want agentic AI read-only unless a user opts in. Enforce it, or turn changes on for everyone.
- **Lock the gateway:** set the address once for every user, and they can't point Solder anywhere else. If the policy can't be read, Solder doesn't connect, and stays read-only until it can.
- **Rules for everyone:** add your organization's rules to every user's chats, after their own.
- **Shared docs:** give everyone the same reference folders, with or without folders of their own.
- **Shared skills:** give everyone the same skills, your organization's way of doing a kind of task, from a share.
- **Shared embeddings:** point everyone at one folder, and docs are embedded for search by meaning once, not once per PC.
- **Feedback stays inside:** send **Send feedback** to your own address instead of Solder's support, so nothing about your code leaves by mistake.
- **Ready-made templates:** ADMX and ADML files come with every release. API keys stay with each user, never in policy.

See the [admin guide](docs/POLICY.md) for every setting and how to deploy it.

## Getting started

1. **Install it:**
   - **from the Marketplace:** search for **Solder** in VS Code's Extensions view;
   - **or from a `.vsix` file**, for a PC that can't reach the Marketplace: in the Extensions view, choose **⋯ → Install from VSIX…**, or run `code --install-extension gremnar.solder-<version>.vsix`.

   Solder needs VS Code 1.100 or later. Docs search also needs SQLite in VS Code's runtime, which recent versions have. If yours doesn't, Settings says so.
2. **Run the guided setup.** Solder offers it the first time it starts. You can also run it any time from the panel's **⋯ menu → Guided setup…**. It asks for:
   - **your gateway's address:** the full Chat Completions URL, ending in `/chat/completions`;
   - **your API key:** kept in VS Code's secret storage, never in settings. Solder checks it by listing the models;
   - **your default model:** Solder asks it to call a tool. If it answers without one, your endpoint serves it without tool calling, and Solder offers to mark it as an Assist model (see [Tool models and Assist models](#tool-models-and-assist-models));
   - **your own docs folders:** optional, see [Your docs](#your-docs);
   - **a few rules about you and your code:** optional, for example "We target Python 3.10" or "Never edit files under `generated/`";
   - **whether Solder may change files:** see [Read-only mode](#read-only-mode).
3. **Ask.** Type in the box at the bottom and press **Enter**; **Shift+Enter** adds a new line. Or pick one of the cards on a new chat: summarise the codebase, explain or fix a script, clean up, learn something, review your changes, or ask what Solder can do.

<p><img src="media/screenshots/new-chat.png" width="380" alt="A new chat: starter cards for common tasks"> <img src="media/screenshots/guided-setup.png" width="380" alt="Guided setup: choosing the default model"></p>

## Read-only mode

**Solder starts in read-only mode.** It reads, searches and explains your code, but it can't create, edit, move or delete files: the tools that change files aren't offered to the model, and aren't run if it asks for one anyway. When a task needs a change, it shows you what to change instead.

- **Turn changes on** with **Enable tools** in the strip at the top of the panel, in the guided setup, or in **Settings → Connection → Changes**. It's a one-time choice: Solder never goes back to read-only mode by itself, except while your organization's settings can't be read. You can turn it back on in Settings.
- **With changes on, a Tool chat can also ask to run project commands.** Nothing runs until you approve it (see [Run project commands](#run-project-commands)). Read-only mode keeps commands off too.
- **For organizations:** the `ReadOnly` policy keeps every user in read-only mode, or turns changes on for everyone, which also lets Tool chats ask to run commands unless `AllowRun` is `0` (see [docs/POLICY.md](docs/POLICY.md)).
- **Already using Solder?** If you had set it up before read-only mode came in, changes stay on.

## Using Solder

- **What it looks at.** Chips above the box tell Solder where you are:
  - **The working folder:** relative paths and searches start there. Click the chip to change it, or right-click a folder in the Explorer and choose **Solder: Work in this folder**.
  - **Several folders:** every folder in the window counts as the workspace (add one with **File → Add Folder to Workspace…**): Solder searches them all and edits in any of them without asking. Pick a folder that isn't in the window as the working folder and Solder offers to add it. Your chats follow their folder, so they're there whichever window you open it in.
  - **The open file, or your selection:** click a chip to include it, or click it again to leave it out.
- **While it works,** each step shows as a line with how long it took. Click a line to see its output. If you type something meanwhile, the message is **queued** and goes with the next step. Its ✕ takes it back. A queued message that never goes, because you took it back or the reply stopped or failed, returns to that chat's box with what it had attached. Your selection comes back as an attachment. Solder never sends it again by itself.
- **From the editor:** select some code, right-click, and choose **Solder → Explain this**, **Fix this** (it sends the problems VS Code shows in the selection too) or **Add to chat** (the selection goes with your next message).
- **Attach text files, and long pastes.** The paperclip beside **Send** attaches text files (logs, scripts, config; Word, Excel and PowerPoint as their text). Each shows as a chip above the box and goes with your next message; ✕ takes it off, and a click shows what's in it. A file up to about 40,000 characters is sent whole; a longer one goes by its path, and Solder reads just the parts it needs. All that's attached to one message goes whole only up to about 40,000 characters together: past that, the rest goes by path too (a paste is saved in Solder's own storage first). Each chip shows what it will cost, as about how many tokens or **by path**: text sent whole is sent again with every step of the task. Text you paste that's over 40 lines becomes a chip the same way, so a long log stays out of the box and out of the chat's scroll.
- **Images, for Tool models.** Paste a screenshot into the box, or attach a PNG or JPEG with the paperclip, and it goes with your next message for the model to look at: an error dialog, a chart, a screen that's wrong. It shows as a chip with its size; a click opens it. An image costs about 1,100 tokens, whatever its size, and like everything in the chat it's sent again with each step: Solder sends it at full detail during the task it came with, and at low detail (about 300 tokens) after that. A big screenshot is made smaller before it goes, which only makes it quicker to send. Assist models read text only, so an image can't go to one: switch the chat to a Tool model first. Images are kept in Solder's own storage (a chat holds only their names) and removed 90 days after they were last attached. Copying from an Office file brings text as well as a picture: the text is what's pasted.
- **File names in an answer** are links: click one to open the file. Right-click it (or press **Shift+F10**) to copy the name, copy its full path, open it, or show it in the file explorer.
- **Paste in terminal.** A command in an answer, in a PowerShell, bash or cmd code block, has **Paste in terminal** beside **Copy**: it goes into VS Code's terminal for you to check and run with **Enter**. Paste never presses Enter. The [project command tool](#run-project-commands) has its own approval card. In PowerShell, a block of several lines goes in as one command, `Invoke-Expression @'…'@` with the code unchanged between the quotes: nothing in it runs until you press **Enter**, then it runs as a script would, so an `else` or `catch` on its own line works, and its variables stay in your terminal afterwards. A block with a line starting with `'@` (a here-string of its own) would end that early, so it asks first, as other terminals do. In other terminals, a block of several lines asks first: some terminals (Windows PowerShell among them) run each pasted line as it arrives, without waiting for Enter. The question has a second button, **Paste, and don't ask again in this chat**, which stops it for that chat alone.
- **Every edit can be reviewed and undone.** **Review** opens VS Code's diff of that step. **Undo** puts the file back as it was, and Solder is told with your next message. Once a turn is done, its steps fold into one row: click it to see them. When a turn changed two or more things, **Undo all** on that row puts every one back, after asking; a file you've changed since is left alone. VS Code's own **Ctrl+Z** works too.
- **It asks first** before:
  - deleting anything;
  - changing a file outside the workspace, or one with unsaved changes;
  - changing git's or VS Code's own files (`.git`, `.vscode`, `.gitattributes`, a `.code-workspace` file), or the settings of tools that start programs (`.cargo`, `.devcontainer`, `.devcontainer.json`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.envrc`, `Directory.Build.props`, `Directory.Build.targets`), or anything in npm's `node_modules\.bin` (also moving or copying a folder that holds a `.bin` so that it becomes `node_modules`) or Python's start-up files (any `.pth` or `._pth` file, a folder named `sitecustomize` or `usercustomize`, or a file of that name with an ending Python imports it by: `.py`, `.pyw`, `.pyc`, `.pyd` or `.so`, tagged or not, in any letter case), or the tool settings a remembered command watches that aren't everyday project files (`rust-toolchain` and `rust-toolchain.toml`, `global.json`, `nuget.config`, `MSBuild.rsp`, `Directory.Build.rsp`, `Directory.Packages.props`, `Directory.Solution.props` and `.targets`, a solution's `before.` and `after.` targets, a project's `.user` file, a `.slnf` solution filter, `go.work`, `pytest.ini`, `pytest.toml` and their dotted forms, `tox.ini`, and the `.props` and `.targets` files directly in a folder named `obj`, or named after a project file anywhere, such as `App.csproj.x.targets`, which is more than MSBuild imports, also moving or copying a folder that holds one so that it becomes `obj`), where a change can make programs run (a folder moved or copied so that it becomes `node_modules` or `obj` asks too when Solder can't look in it);
  - changing a rules file (`AGENTS.md`) or anything in a project's `.solder` folder, which later chats follow;
  - reading a file outside the workspace and your docs and skills folders.

  The question shows what would change: the lines removed and added, and **Show diff** for VS Code's diff of the whole file. You can add a note for the model when you answer.

  <p><img src="media/screenshots/approval.png" width="380" alt="Solder asks before changing AGENTS.md: the lines it would remove and add, a note for the model, Allow, Decline and Show diff"></p>
- **Slash commands.** Type **/** in the box for the list; the arrow keys move, **Enter** or **Tab** picks one, **Esc** closes it:
  - **/new** starts a new chat (in no project), and **/fork** carries on in a copy of this one (the original stays as it was);
  - **/compact** summarises the chat now to save tokens; add what matters most, as in `/compact the API names`;
  - **/rename**, **/model** and **/effort** change this chat's name, model or effort, as in `/effort high`;
  - **/review** reviews what's changed since the last commit;
  - **/direct** keeps one task and any Resume with the main model. Try `/direct Rename total to cents in the four examples`. Regular tools and approvals still apply. The next new task can use workers again. Solder favors direct work for routine edits and repeated checks across files. Separate investigations can use parallel workers to keep detailed findings out of the main chat. Workers can cost more, especially when the main chat can reuse cached input. Switching the available tools can reduce prompt cache savings in a long chat.
  - **/coordinate** shares your task, a contract and the assignments with 2–3 Tool editors for substantial independent work across 4–12 files. Give the requirements in the command. Use a writable Tool chat with delegation enabled and no images. The request and shared context, including selections and attachments, must fit in 6,000 characters after JSON encoding. Small changes can stay direct. Editors can cost extra. Use `/coordinate --review <task>` to allow **one additional billed Tool request** to check their combined saved edits without tools. Expand the last editor step for gaps and findings. The check covers that batch at save time. Check later fixes separately. Resume never starts another group or review for this command.
    - Keep the request and attached context short. Above 6,000 encoded characters Solder restores the command before sending. The review uses excerpts from saved changes. Solder saves the reviewer's reply in the chat, including any code it quotes.
  - **/skill** saves how this chat's task was done as a skill, for next time; add what it's for to have one written from that, as in `/skill how we name branches` (see [Skills](#skills));
  - **/settings** opens the settings (`/settings skills` opens them at that tab); **/help** opens this guide;
  - **/pet** shows or hides a small animated companion over the chat's top right corner (off until you ask for it). `/pet bit`, `/pet flux`, `/pet wisp`, `/pet bloop`, `/pet spark` or `/pet pip` picks one: a robot at a workbench, a cat on a shelf, a ghost in a night sky, an axolotl in a little reef, a tiny dragon by a hearth, or a rubber ducky on a desk. `/pet corner` takes its corner away or gives it back. It acts out what Solder is doing (thinking, reading, searching, writing, asking you, done), messages pass under it, and it costs nothing: it's drawn in the panel, and nothing about it reaches the model.
- **From the Command Palette** (**Ctrl+Shift+P**, then type *Solder*): the same things the slash commands and the bar do, for when the box isn't where you are: **New chat**, **Rename**, **Fork** or **Summarise this chat**, **Review changes since the last commit**, **Attach files to the next message**, **Switch this chat's model**, **Set this chat's effort**, **Open settings**, **Projects**, and the pet's **Show or hide the pet** and **Choose a pet** (each pet, its corner, or hiding it). Each brings the panel up first.
- **Edit or delete a message.** Point at one of your messages for the pencil and the bin at its bottom-right. **Delete** takes that message and its reply out of the chat, after asking. **Edit** takes it and everything after it, and puts your words back in the box to fix and send again. Files Solder changed stay as they are: only the conversation forgets. A message that's been summarised can't be changed.
- **Stop and Resume.** **Stop** (or **Esc**) ends the reply. After a stop, or a connection problem, **Resume** carries on from the last finished step, so nothing that's done is lost.
- **Models and effort.** The model picker beside Send switches models for this chat. Right-click a model there (or press **Shift+F10** on it) to **Set as default** for new chats; the default is marked in the list. **Low / Medium / High / XHigh** sets how hard the model thinks: High and XHigh are slower and use many more tokens (some endpoints map XHigh to High).
- **Settings** (the sliders button in the bar, or **/settings**) open right in the panel, in five tabs: **Connection** (the gateway, your key, the default model and effort), **Docs / RAG** (your docs folders, and how far indexing has got), **Skills**, **Rules** (your rules and instruction files) and **Advanced** (cost, which models are offered and which kind each is, and Undo's storage). Each field saves as you leave it, and **Done** stays in the bar at the top. A dot on a tab means something there wants a look. Solder's version is at the top right of every tab.
- **While Solder works,** you can open other chats from the title menu to read them. A banner says where it's working, or that it needs your approval or has finished, with a button back to it. New messages wait until it's done.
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

Solder uses its built-in tools for reading, searching and editing files. Two more tools let it check its work, each with your approval. Project commands need no setup in a Tool chat with changes on. The Node.js test runner is off until you set it up. Your organization can turn off either.

| Tool | What it does |
|---|---|
| `read_file` | Reads a file, or a range of lines. It sees unsaved changes, and reads Word, Excel and PowerPoint files as text. |
| `symbols` | A file's outline (classes, functions, methods), or where a name is defined and every place it's used, from VS Code's language support. |
| `search` | Searches the workspace, or your docs folders. |
| `find_files` | Lists files matching a pattern. |
| `changes` | Shows what's changed in git since the last commit. |
| `edit_file`, `write_file` | Changes or writes a file (creating any folders it needs), then reports any new errors VS Code finds in it. |
| `move_item` | Moves, renames or copies a file or folder, creating any folders it needs. It never overwrites, and lists the lines that still use the old path so they get fixed. It can be undone. |
| `remove_item` | Deletes a file or folder, after asking. It can be undone. |
| `problems` | Lists the errors and warnings VS Code shows. |
| `run_tests` | Runs named Node.js tests in the working folder or the chat scratch folder. Off by default. |
| `run` | Starts a project command, such as a test, build, linter, script or app that exits. Available in a Tool chat with changes on. Asks before each new command. |

### Run project commands

In a trusted local workspace, use a Tool chat with changes enabled. There's nothing to turn on. Solder can read the project's instructions to find out how to test it with programs installed on your machine. It asks before each new command.

Try asking **“Reproduce the invoice bug with `python verify.py`, fix the calculation, run the check again and document the result.”**

1. Review the program, arguments and working folder on the card. Check any scripts and tests it loads, including code Solder just wrote. **Run command** approves this invocation. **Copy** copies the command for manual use in that folder, in PowerShell on Windows or a POSIX shell elsewhere. **Decline** closes both execution tools for the task, including Resume.
2. For an eligible command, you can allow exact repeats in this chat. For example, approving `python verify.py` this way lets Solder fix the imported code and repeat the check. Changing `verify.py` itself requires approval again. A pytest command can be remembered only when it names its test files by path, as in `python -m pytest tests/test_invoice.py`, and its only options are flags such as `-q` or `-x`: with no target, a folder, anything else that isn't a saved test file, or any other option, it asks each time, as `python -m unittest` without a test file does. A `cargo`, `go`, `dotnet` or `npm` check can be remembered only when each word after the command is one of its listed options, a saved file it reads, a test name for `cargo test` (one before `--`, any number after it) or, for go, a package inside the working folder. An option's value must be plain: an ASCII letter, digit or `_` at each end and only those, `.`, `-` and `+` between, as in `Release` or `net8.0`. A few options take more: cargo's `--features` and go's `-tags` commas, clippy's lint names and libtest's test names `::` (`tests::slow`), cargo's `-p` a `name@version`, go test's `-run`, `-skip` and `-bench` a regular expression such as `^TestX$` or `TestA|TestB`, its `-cpu` a list such as `1,2,4`, and dotnet test's `--filter` its operators, spaces and parentheses. One with an option that can name a configuration, project, folder or program, such as `--config` or `--prefix`, or with a response file such as `@x.rsp`, asks each time too, and so does `go test ./...` on a very large tree (more than 500 folders) or one with a link in it. A script's own arguments must be `--name` or `-x` flags (a PowerShell script started with `-File` keeps its named parameters, such as `-Configuration Release`), plain values or saved files in the working folder. Comma lists such as `--tags=a,b` and short flags run together or with a value attached, such as `-vx` or `-n5`, are checked name by name: each name must be plain and stay in the working folder, and one that is a saved file is checked for changes too; one with unsaved edits makes the command ask. A file named directly, as a whole argument or a flag's value, still stops the command while it has unsaved changes. A path with a folder separator that isn't a saved file, such as `out/new.json`, or a value with a colon, such as `localhost:3000`, asks each time. So does a PowerShell command with a word that holds `[` or a backtick (`` ` ``) or starts with `~`, or a flag whose value starts with `~` (`--path=~/d.txt`), which PowerShell can read as a pattern, an escape or your home folder, and a bash or sh command with a word that holds `[`, `*`, `?`, `{` or `'`, starts with `~` or `@`, holds a backslash and a parenthesis or `}`, or goes up a `..` after a link or junction (`link/../run.sh`), which Git Bash reads after following the link, after a name that isn't there or is a file, or after a folder written in a spelling other than its real one, such as an 8.3 short name. A `..` after an ordinary folder, as in `sub/../check.sh`, is fine, also in another letter case, and so is one at the start of a flag's value (`--input=../data.txt`). A flag word is checked whole too, as a script may read it as a path: one that goes up a `..` after a junction named like its first part (`--x=sub/../data.txt`, with a junction `--x=sub`) asks. A bash or sh word with a space, a tab or `"` reaches Git Bash quoted and is read as written, so the characters above don't make it ask. A remembered command asks again when a `.bat`, `.cmd`, `.com` or `.exe` file is added to or removed from its run folder or a named dotnet project's folder, where cmd.exe looks for a program first, or, for npm, a `node_modules\.bin` from the run folder up to the workspace folder that holds the working folder; when the `.props` or `.targets` files directly in a checked `obj` folder change, which a restore can do; or when a Python module or package is added or removed where Python looks first: the run folder for `python -m`, the script's own folder, or for pytest a test file's folder and those above it up to the working folder. Editing an ordinary imported module, or rebuilding a program in place, doesn't make it ask. It asks each time, even unchanged, and is never remembered, when those folders hold more than 16,384 entries together or take more than 1,024 lookups to tell which of their folders are Python packages (about 256 folders with names Python can import and no `__init__` file), or when Solder can't read one of them or an `obj` file, or find a folder's real path. **Run command** on its card still starts it once, also when the read failed only as the card was made or only just before the start, unless anything else changed in between, such as the command, its folder or a folder it names, a checked file, or a name read in full both times under the same real path; then it stops with **Command not run**, as before. Unsaved edits found only just before the start, such as in an `obj` import, stop it too. A remembered repeat that meets such a failure just before it starts doesn't start, and asks while the failure lasts. The older check of the files that decide what a node, npm, cargo, go, dotnet or pytest command runs is separate: a file or folder there that can't be read stops the command, even after you click **Run command**, and the command asks each time when the folders from its run folder up hold more than 4,096 entries. A remembered command is the same command with the same checked files, not the same code: [Security](SECURITY.md) says what the check leaves out, such as a program a script starts from another folder, a module imported from elsewhere, or the code of installed packages. Reloading the window clears permission. **Forget** clears repeat permissions, including any waiting for a folder. An explicit approval still covers its single run. New commands need separate approval.
3. Once you approve a command, you can switch chats even while it waits for its folder. Its output goes back to the original chat. A new request from a background chat waits for approval there, even if you previously allowed repeats. Sending a new instruction while a card is open withdraws it. Commands in separate working folders can run concurrently. Solder queues overlapping edits and commands within one window.
4. Expand a step for the command, working folder, exit status and captured output. Solder gets up to 6,000 characters of output per command. Runs stop after 10 minutes or 2 MiB of output. Use your terminal for interactive sessions and long-running servers.

Solder starts one program directly with separate arguments and no terminal input. For example, ask it to run `python -m unittest tests/test_invoice.py`, `npm test` or `pwsh -NoProfile -File verify.ps1`. Name the test files: a Python test command without them asks each time. The extension uses a limited environment. A program installed only in a terminal session may need an explicit executable path. See the [command reference](docs/REFERENCE.md#project-commands) for details.

**Only approve code you trust.** Programs run with your account's permissions. They can change files outside the working folder, contact other systems and print private information that reaches the model. **Stop** requests cancellation. Review and Undo cover Solder's own edits. They cannot undo a program's effects. See [Security](SECURITY.md) and [organization policy](docs/POLICY.md).

**Upgrading from 0.8.0 or 0.8.1.** The **Solder › Enable Run** setting (`solder.enableRun`) is gone. Solder no longer reads it in user, workspace or folder settings, and never changes or removes it. A leftover `true` changes nothing, and a leftover `false` no longer keeps commands unavailable. Each new command still waits for you on its card, and **Decline** closes command and test execution for the task. To keep commands off, keep Solder in read-only mode, or ask your administrator to set the `AllowRun` policy to `0`. VS Code may mark the leftover entry as an unknown setting. You can delete it yourself.

### Run selected tests

In a trusted local workspace, set **Solder › Node Test Runner** (`solder.nodeTestRunner`) in your user settings to the full path of a trusted Node.js 24 or newer executable outside your projects. Use a Tool chat with changes enabled. Clear the setting to turn the runner off. Solder runs tests directly with Node, without a shell or package scripts. Your organization can disable it with [AllowTestRuns](docs/POLICY.md).

Try asking **“Run `calc/add.test.cjs`, fix the addition bug if the test fails, then run the same file again.”**

1. Check the working folder and command on the approval card. Review the named tests and their imports, including any code Solder wrote. **Run tests** approves one run. **Copy command** copies the command for manual use in that folder. On Windows, paste it into PowerShell. **Decline** leaves the tests unrun and stops further requests for the task.
2. To allow repeats, tick the box before approving. The exception applies to this command in this chat and window until reload. A different test list, changed test contents or a different folder needs approval. Imported code can change between runs, which lets Solder fix the implementation and check it again. Use **Forget** to clear the chat's exceptions. If you select another chat, a new request waits for you to return and approve it. Hiding the sidebar with the same chat selected leaves repeat permission active.
3. Expand the step to see the command, folder and counts. Solder can use a failure to revise the code and request a rerun. **Stop** interrupts a running check. Review and Undo cover Solder's edits. They cannot reverse effects of running code.

Choose up to eight saved files such as `unit/price.test.js` or `sum.spec.mjs` for Node's built-in test runner. Each run uses one folder and one process. Scratch tests should be self-contained. Node gets permission to read that folder, with no grants for writes or child processes. Only run code you trust. These restrictions and the scratch folder provide no security isolation. Successful runs return counts. Failed or incomplete runs can send up to 4,800 characters of output to the model. See [Security](SECURITY.md).

When execution is unavailable, ask Solder to write or show the test, give you a command to copy and mark the result **unrun**. You can attach the terminal output to continue.

### Use MCP servers

In a trusted local workspace with changes on, a Tool chat can use the tools of an MCP server over HTTP. Add the server in **Settings → MCP** with a name, its exact address, and no sign-in, a bearer token or **Sign in with browser**, then **Connect** it.

- A server at an internal address (10/8, 172.16/12, 192.168/16, fc00::/7) connects over HTTPS.
- A server at a public address connects once you allow it: Connect names the address, asks, and adds it to **Allowed public addresses**.
- Plain HTTP works only for a server on this PC, with **Plain HTTP on this PC** turned on.
- A bearer token is asked for at each Connect and kept in memory until you disconnect or close the window. It's never saved.
- **Sign in with browser** (OAuth): enter the exact **Trusted issuer** your administrator gives you, including any tenant path. Leave **Client ID** blank and Connect registers Solder at the issuer as a public desktop app, or enter a public client ID you were given. **Scopes** is optional: blank uses what the server asks for. Connect checks the server's and the issuer's sign-in details, opens your browser to sign in, and connects once you return. The issuer follows the same address rules as the server, and Connect asks before it adds a public address of either. The sign-in lasts until you disconnect or close the window. When the issuer gave a refresh token, it's renewed while connected, at the check before a call; that call isn't sent, and the model has to ask for it again. Solder keeps the registered app's client ID and callback port with the server (they aren't secrets) and uses them at the next Connect; changing the server's address, issuer, client ID or scopes, or forgetting it, drops them locally.

A connected server's tools are offered to the window's Tool chats that can make changes (helper tasks don't get them). If the server rejects the session or its tools change, Settings offers **Reconnect**. The model lists and searches them, then asks to run one. Each call shows a card with the server, the tool and its exact arguments, with how many characters they are: **Run once**, after all of them, runs it, and **Skip** stops MCP calls for the rest of the task. Results reach the model marked as untrusted data, up to 16,000 characters.

To try it, run any MCP server on `http://127.0.0.1:<port>/mcp` without sign-in, turn on **Plain HTTP on this PC**, add and connect it, and ask a Tool chat to list the MCP tools. Your organization can turn MCP off with [AllowMcp](docs/POLICY.md). Where VS Code's own policies turn MCP off or restrict its servers, Solder's MCP is off too.

## Your docs

Point Solder at folders of reference documentation that only exist on your PC: in-house APIs, schematics, specifications. The model then searches them when a task needs them.

- **Add a folder:** in the guided setup; with **Use as Solder docs** on a folder in the Explorer; or in the **Docs folders** setting. Each folder can have a short note on what's in it, which tells the model when to look there.
- **What's searched:**
  - any plain text: `.txt`, `.md`, `.rst`, `.html`, `.xml`, `.json`, `.yaml`, `.csv`, `.log`, and code and headers such as `.c`, `.h`, `.py`, `.cs` and `.ps1`, in UTF-8 or UTF-16;
  - Word, Excel and PowerPoint files: `.docx`, `.xlsx`, `.pptx`, and their macro versions.
- **What isn't:**
  - PDFs, images and scans;
  - the old `.doc`, `.xls` and `.ppt` formats;
  - files over 5 MB (40 MB for Office files);
  - anything beyond 20,000 files in one folder. `.git` and `node_modules` are skipped.
- **Privacy:** the index is built and kept on your PC, and refreshed in the background. Only the passages the model reads are sent to your endpoint.
- **Search by meaning (optional):** in **Settings → Docs / RAG**, choose **Keywords + meaning** and your gateway's embeddings model (**Test** checks it). Searches then also find passages that say the same thing in other words, merged with the keyword results. It sends every passage of your docs folders to the gateway once, to be turned into numbers, then only changed files, plus each search's words. The log (**⋯ → Copy diagnostics**) shows the tokens each run used.
- **Start and Stop:** a big embedding run (300 passages or more) waits for you to press **Start embedding** in **Settings → Docs / RAG**, which shows how many passages and about how many tokens it is. It then carries on in the background, over several days if the daily budget makes it. **Stop embedding** holds it until you start it again; what's already embedded is kept and used.
- **Pace:** embedding sends at most 250,000 tokens a minute, so a big folder goes at a steady pace under what a gateway allows each minute. Change it with **Pace** in **Settings → Docs / RAG** (0 for no limit).
- **Near enough in meaning:** a passage counts only when it's at least so similar to your question, so a question about nothing in the docs brings back nothing by meaning (keywords still answer). The floor is a similarity of 0.58. Embeddings models score on their own scales, so the log (**⋯ → Copy diagnostics**) shows each search's best similarity; set **Meaning floor** to tune it for your model.
- **Sharing embeddings (optional):** embedding the same docs on every PC costs the same tokens every time. Set **Shared embeddings folder** (in **Settings → Docs / RAG**, under the embeddings model) to a folder your team shares, such as a network share. What one PC has embedded is put there, and the others take it from there: no tokens, nothing against the daily budget, and no waiting for it. A file's embeddings are used only where the file's text is exactly the same, with the same embeddings model; a file that changed is embedded again by whoever has it first. The folder holds numbers only, no text and no file names, but they're derived from your docs, so share it only with people who may read them. If the folder can't be reached, Solder embeds through the gateway as before. Admins can set it for everyone with the `EmbeddingsCache` policy.
- **A daily budget for it:** embedding counts against the same daily allowance as the models, so it's held to a budget of its own, 250,000 tokens a day by default (the gateway's day, from midnight UTC). Past it, embedding waits for the next day, and keyword search, and meaning over what's already embedded, go on. Change it under **Daily budget**, or **raise it for today** once it's reached. A gateway on your own PC isn't counted. Organizations can set it with the `EmbedDailyBudget` policy.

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
- **Making one:** in **Settings → Skills**, **New skill…** opens a short form there: its name, and when the model should use it. **Create** makes it and opens it in the editor for you to write the instructions (**Solder: New skill** in the command palette opens the same form). Click a skill to edit it, or ✕ to delete it. Changes count from your next message.
- **Switching one off:** each of your skills has a switch in **Settings → Skills**. Off, the model isn't told about the skill; the file stays where it is. A project's page has its own switches, to have a skill on or off in that project alone (see [Projects](#projects)). Your organization's skills are always on.
- **Not sure how to write it?** Choose **I have an idea for a skill, but I don't know how to write it** in **Settings → Skills**. Solder asks you a few questions at a time, shows you a draft, and saves it once you say it's right.
- **Where they're kept:** in `Solder\skills` in your AppData folder (`%APPDATA%`), which the guided setup makes. To use a folder you already have, choose **Use a folder of skills…** in Settings, or right-click it in the Explorer and choose **Use as Solder skills**. New skills go in the first folder.
- **Saving one from a chat:** after a task you'll do again, type **/skill**. Solder writes up how the task was done as a skill, and asks before it saves the file. `/skill` followed by what it's for (`/skill how we name branches: feature/<ticket>-<slug>`) writes one from that instead. You can also just ask in your own words.
- **The rules:**
  - one `.md` file per skill, directly in a skills folder (subfolders aren't read);
  - skills contain instructions only. Loading a skill never starts a command or grants permission to run one.
  - keep each to a page or two: the model reads up to 20,000 characters of one, and at most 50 skills are offered.
- **How the model uses them:** it sees one line per skill (its name, file and when to use it). Before a task one covers, it reads that skill, and the skill then stays in the chat for the rest of the task, even when older results are cut. Reading your skills folders never needs your approval; changing a skill does. A file with no "When to use" line isn't offered to the model (so a README in the same folder isn't mistaken for a skill), and Settings says so.
- **For organizations:** the `SkillsFolders` policy gives everyone the same skills, from a share if you like; `AllowUserSkills` lets users add folders of their own beside them. See the [admin guide](docs/POLICY.md).

<img src="media/screenshots/skills-settings.png" width="380" alt="Settings, Skills: each skill with when to use it and a switch, and the skills folders">

## Projects

A project is a folder you work in, with its own rules, skills and chats. Everything that makes it a project is kept in the folder itself, so it can be shared by copying the folder.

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

Open **⋯ → Project knowledge…** in a trusted local workspace. Save a decision or finding in your own words, up to 2,000 characters on one line. The picker searches up to 100 notes by text or source. Select a note to view it in full, edit it, open its source or forget it.

- **Scope.** Chats in a listed project share its notes when that project is in the workspace. Other chats have separate notes for the workspace folder they work in. Choose one folder when the chat spans several roots.
- **Source.** To add a link, place the cursor in a saved text file in that folder before saving the note. Solder keeps a relative path, line and file fingerprint. A change anywhere in the file, unsaved edits in this window or a missing file block attachment and Send. Review the note and use **Edit note or source…** to link the current file again or remove the link. Links exclude files over 2 MiB, linked files and common credential paths.
- **Reuse.** Choose **Attach to this chat…** to preview one note and the selected model. Click its chip to inspect it or **×** to remove it. Only **Send** in an idle chat includes its text as a paste. Check the other chips too, especially the editor selection. Commands and steering leave the note pending.
- **If a Send stops before dispatch**, review the restored draft and other attachments. A changed note, source, chat scope or recipient cancels that Send and clears the old chip. Reattach a current note if needed and press **Send** again. If another window deleted the chat, check the draft in the new chat.
- **Privacy.** Notes are unencrypted in Solder's local VS Code profile storage, outside project files and exports. Keep secrets out. No background generation, indexing or automatic recall. Notes survive chat deletion and removing a project from your list. Forget notes before removing the folder if you want them gone. **Sent text becomes chat history** and may be sent again or included in summaries and forks. Forgetting a note leaves those copies intact. Use the chat's message or chat deletion controls separately.

## Assist models in detail

What an Assist model is, and how to tell Solder which models are, is at the top: [Tool models and Assist models](#tool-models-and-assist-models). How Solder runs them:

- **Tell them apart:** in **Settings → Advanced → Kinds of model**, every model starts on the right as a Tool model; move an Assist model to the left with its arrow (**Refresh models** asks the gateway for the list). Assist models are tagged **Assist** in the picker. Admins can set the list by policy (`AssistModels`), or a pattern (**Tool models**, under *For admins*).
- **How Assist models work in Solder:** no `tools` array and no system prompt are sent. Solder tells them about your workspace and its tools in plain words, in your message, and they ask for a tool by writing a short request in their reply, which Solder runs as it runs a native tool call. Several requests can go in one reply. Steps, approvals, Review and Undo work the same. Assist models take no thinking level.
- **They're held back less:** an Assist model's tokens usually aren't billed, so Solder doesn't trim or summarise their chats by itself, and lets a message take more steps (**Assist max rounds**, 60) than on a Tool model (**Max rounds**, 30). They still have a limit to what they can hold: `/compact` summarises a long chat when you want it to.
- **A reply that's cut off carries on by itself:** when an Assist model's reply stops partway (the stream ends early, the connection drops), Solder keeps what arrived and asks it to carry on, once, as **Resume** would. If that's cut off too, the error is shown with **Resume**, as before.
- **Carry-over:** when a whole conversation has to go to an Assist model in one request (a chat switched to one, a session that ended, or a gateway that keeps none), Solder sends as much of it as **Assist carry-over tokens** allows (200,000), newest first. Set it well inside what your Assist models can hold.
- **Sessions:** if your gateway keeps Assist conversations in a session, set **Assist session block** to the name of the object its responses carry it in. Solder then sends only each new message.
- **Switching:** a chat can move between the two at any point. If your Tool models' daily allowance runs out mid-task, Solder offers to switch the chat to the Assist version of the same model and carry on.
- **Switching a long chat to an Assist model:** when the conversation is bigger than **Assist carry-over tokens**, so the new model would be sent only its newest part, Solder asks first. **Summarise, then switch** has the model the chat is on now write a summary of it (as `/compact` does), and the new model is sent that and the recent turns; **Switch anyway** sends the newest part only. A chat that fits, or a switch to a Tool model, isn't asked about.
- **What the footer counts:** on an Assist model it shows the tokens the chat has taken (**assist**: every request's own, the conversation the model's session held included — free depending on your gateway) and the conversation the model holds now (**in context**). A gateway that keeps the session reports only each new message, so these are Solder's own estimates when they're larger.

## Instructions it follows

- **`AGENTS.md`:** a plain text file you write yourself, in a project's top folder, saying what the model should always know about that project. It isn't made for you: **Settings → Rules → Create AGENTS.md** makes one to fill in. If your workspace has one at its root, Solder follows it. One in a subfolder applies once Solder reads files there. The **Instruction files** setting adds others, such as `CLAUDE.md`.
- **Your rules:** a few plain lines in the **Rules** setting, or in the guided setup, added to every chat.
- **Your skills:** instructions for particular kinds of task, read only when a task needs them (see [Skills](#skills)).

## Tokens and cost

Each step sends the whole chat again, so long chats cost more per step. Solder keeps that down:
- it cuts old tool output down to short stand-ins;
- it leaves out earlier turns' big file writes;
- when a file is read again in the same task, it keeps the newer copy and cuts the older to a line;
- what you attach goes whole only up to about 40,000 characters a message, and by its path past that;
- it summarises the older part of a chat once it passes **Compact at tokens**, 100,000 by default;
- when a Tool model has an Assist twin (see [Assist models in detail](#assist-models-in-detail)), the twin writes those summaries and the chats' titles — free on gateways that don't bill Assist models, so they still work once your Tool allowance is used up.

Under the box, the chat shows what it has **spent** (every request added up) and how much is **in context** (what each step sends now, as your gateway counted it): older turns are summarised once that passes **Compact at tokens**. The status bar shows the allowance left when your gateway reports one. **A new chat for each new task is the cheapest habit.**

**Where a chat's tokens went:** **⋯ → Copy diagnostics** breaks them down, in numbers only: how many requests, tokens in and out, and what the tokens in carried over every request (tool results, the system prompt, the tool definitions, thought signatures and so on). It also shows what the next request holds, and how often a file was read again while its first read was still in the chat.

## Settings

| Setting | What it's for |
|---|---|
| **Endpoint** | your gateway's `/chat/completions` address |
| **Model**, **Model filter**, **Model names** | the default model; which models are offered; short names for the picker |
| **Read only** | read-only mode (on until you turn changes on; see [Read-only mode](#read-only-mode)) |
| **Effort** | how hard new chats think |
| **Compact at tokens** | when the older part of a chat is summarised |
| **Max rounds** | the most steps with tool calls for one message |
| **Assist max rounds**, **Assist carry-over tokens** | the same limit for chats on an Assist model, and how much of a conversation is carried over to one in a single request (see [Assist models in detail](#assist-models-in-detail)) |
| **Rules**, **Instruction files** | what the model always follows |
| **Docs folders** | your own reference docs |
| **Embed tokens per minute** | the most sent to the embeddings model in a minute (**Pace**), 250,000 by default; `0` for no limit |
| **Meaning floor** | how similar a passage must be to a docs search to count; `0` uses Solder's own, 0.58 |
| **Shared embeddings folder** | a folder where PCs share docs embeddings, so the same docs aren't embedded by everyone (see [Your docs](#your-docs)) |
| **Skills off** | the skills you've switched off (the switches in **Settings → Skills**) |
| **Skills folders** | your skills (see [Skills](#skills)); a new one is saved in the first |
| **Tool models**, **Assist session block** | which models are Tool models, and where an Assist model's session comes (see [Assist models in detail](#assist-models-in-detail)) |
| **Storage limit GB** | the most disk space Undo's backups may use, 5 GB by default; past it, the oldest go first |
| **MCP servers**, **MCP allowed public addresses**, **MCP allow loopback** | the MCP servers you added, the public networks they may be at, and plain HTTP to a server on this PC (see [Use MCP servers](#use-mcp-servers)); set in **Settings → MCP**, and not enforced by policy |

The API key is set with **Solder: Set API key**, or in the guided setup. It's never stored in settings.

**For organizations:** every setting can be enforced with Group Policy or Intune, and locked for users. Most organizations enforce the gateway address, and some add rules of their own for every user. The templates and guide are in [docs/POLICY.md](docs/POLICY.md).

## Privacy

- **Network.** Solder sends model requests only to the endpoint you set. It has no telemetry or update check, and the panel loads nothing from the internet. Tests you approve and code they import can make network requests of their own. **⋯ → Send feedback…** opens your own email app, addressed to support (or to your organization's own address, when it sets one), with only the Solder and VS Code versions filled in.
- **Your key:** kept in VS Code's secret storage, and sent only to the gateway it was saved for. Change the gateway's address and Solder asks for that gateway's key.
- **Your chats and the docs index:** stay on your PC, in VS Code's storage for Solder.
- **A project's rules, skills and skill switches:** are in the project's own folder, so they go wherever you copy it. Its chats don't.
- **The shared embeddings folder (off unless you set one):** holds numbers derived from your docs, with no text and no file names. Share it only with people who may read those docs.

## Troubleshooting

- **"Can't reach the endpoint":** run **Solder: Check connection** from the command palette. It lists the models, then makes one tool round trip, and reports each step in the Solder output.
- **"The allowance is used up":** your gateway's daily limit was reached. Everything so far is saved, so choose **Resume** once it resets.
- **A project's chat doesn't follow its rules or skills:** the project must be on your list (the Projects screen shows it; **Use it…** takes on one that's found in the window), and a skill must be switched on, in **Settings → Skills** or on the project's page.
- **The shared embeddings folder isn't used:** **Settings → Docs / RAG** says why under the field. It needs a full path you can read and write; when it can't be reached, Solder embeds through the gateway as before.
- **The outline or symbols come back empty:** VS Code has no language support for that kind of file, or it's still starting. Solder falls back to text search.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md). Solder is MIT licensed, and what's changed is in [CHANGELOG.md](CHANGELOG.md).
