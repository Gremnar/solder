# Checks in a real VS Code

`node --test` covers what runs under plain Node. These checks cover what only a real VS Code can show: the commands,
the Settings screen's actions, editors and tabs, the language services, and the organization policy as the extension
reads it.

`node check/run.js visual preview` checks Static Preview and Live Preview. The visual check compares model-bound PNGs with known HTML colors and SVG edges in Chromium. It also checks read-only commands, the frame limit, Stop, a parent edit and Undo. It uses a scripted client and makes no provider requests. The preview check also has Chromium's own parser read the page shapes in `test/preview-shapes.js`, Solder's output for each and the suite's second reading of HTML, so that reading can't drift from Chromium unnoticed.

Run `node check/run.js testing` with a standalone Node.js 24+ installation. A throwaway user profile points at that executable. The scripted client requests only local arithmetic tests. The check exercises policy, a failing workspace test, a saved fix, a remembered rerun, scratch creation, fresh approval, decline, revocation, step details and Undo. Project commands are offered beside the runner, as they are by default, until `AllowRun=0` leaves the runner alone. No provider is needed.

Run `node check/run.js commands` from standalone Node.js for the general command tool. Commands need no setting. A separate temporary profile, with the Node test runner unset, leaves the retired `solder.enableRun` set to `false` in user and workspace settings, changes it during the check and confirms that this changes nothing and that neither file is edited. Only fixed arithmetic and synchronization fixtures run. A scripted client exercises approvals, exact repeats, pending and withdrawn cards, folder waits across chat switches, concurrent chats, Stop, local results, blocking, malformed, unreadable, unset and enabled policy, and Undo. No provider is needed.

`node --test test/visual-turn.test.js` checks authorization, retries and chat storage offline. To repeat the reopen, Edit and Resume cases with a previous build, point `SOLDER_VISUAL_BASE` at a trusted local archive containing that build's `src`, `media` and `package.json`. The test loads code from that folder. It uses temporary synthetic chats.

`node check/run.js responsiveness` exercises the real panel webview with a scripted local provider: immediate honest local Sending feedback, per-turn timer accuracy across preflight/chat switch/webview recreation, single streamed answers through gated saves (Tool and Assist), steer/Stop recovery, rejected draft recovery, and gated active tool clocks. Set `SOLDER_BENCH=1` (and optionally `SOLDER_BENCH_OUT=<path>` / `SOLDER_BENCH_TARGET=<dir>`) to emit DOM/rAF timing benchmarks including an 18-second idle check.

```
node check/run.js              every check
node check/run.js skills       one of them (policy, edits, group1, problems, symbols, skills, readonly, messages, setup, stale, projects, hardening, terminal, preview, fixes, coordination, knowledge, visual, testing, commands, responsiveness, panel-ux)
node check/run.js --keep       keep the logs and the throwaway folders
```

- **VS Code:** found where the Windows installer puts it, or at `SOLDER_VSCODE` (the path to its program).
  A VS Code that's waiting to restart for an update can't start a second copy: restart it first.
- **What it touches:** each run makes a folder in the system's temp folder with its own workspace, VS Code profile,
  extensions folder and home folder, and removes it afterwards. Your own settings, chats and skills aren't read or
  changed. The skills check deletes one test skill the way Settings does, so that file lands in the recycle bin.
- **No gateway:** nothing here connects anywhere. What the model would be sent is checked, not sent.
- **Project knowledge** opens two isolated VS Code windows on the same two-root workspace. They share a
  synthetic Solder store so the second window can forget a pending decision and delete a chat before Send.
  Scripted replies and embeddings exercise automatic recall, scope controls and inspection of a question’s matches.
- **How a check works:** VS Code loads the extension from this repo (`--extensionDevelopmentPath`) and runs the
  check's file in its extension host (`--extensionTestsPath`). The file writes `PASS` and `FAIL` lines to a log, and
  `run.js` reads it. Prompts VS Code would show (input boxes, confirmations) are answered by the check.

Two things worth knowing when writing one:

- **Use the extension's own modules.** VS Code loads the extension by a path whose drive letter may differ in case
  from the one you'd write, and Node's module cache goes by the exact path. Requiring `src/policy.js` by another
  spelling gives a second copy the extension never sees. `skills.js` takes the path from `require.cache`.
- **Stand in for prompts on Solder's API object.** Each extension gets its own `vscode` object;
  `createRequire(<repo>/src/panel.js)("vscode")` is Solder's, wherever the check's file lives.

- **A `NOTE` line says what a check couldn't show here.** It's printed under the check and isn't a failure. `stale` writes
  one when VS Code notices an outside change by itself (1.147 watches every open file, whatever `files.watcherExclude`
  says), so the stale copy that a network drive gives can't be made on a local disk.

These aren't part of the extension: `build/vsix.js` doesn't package this folder.
