# Working on Solder

Solder is a lean coding agent in a VS Code side panel. It talks to any OpenAI-compatible Chat Completions endpoint that supports tool calling. Start by reading `docs/DESIGN.md` (the plan and its decisions) and `docs/HARNESS_LOG.md` (the Self-Improvement Memory log of harness experiments, rationales, and measured outcomes).

## Hard rules

- **No npm packages**, not even dev dependencies. Use plain JavaScript (CommonJS) with `// @ts-check` and JSDoc types, Node built-ins and the `vscode` API only. Don't add a `node_modules`, a bundler or a TypeScript compiler.
- **This repo is public.** Nothing deployment-specific goes in it: no company or gateway names, addresses, model names, rate-limit header names, keys, logs or share paths. Use generic placeholders in tests (`model-a`, `x-ratelimit-*-tokens`). Grep for leaks before every commit.
- **Contact only the configured endpoint.** No telemetry, no CDNs and no other network calls; the webview loads nothing remote.
- **Use native tools first.** The `run` tool starts one approved program with separate arguments for work the native tools cannot do. No implicit shell or terminal submission. It needs no user setting: an eligible writable Tool chat in a trusted local workspace is offered it unless policy turns it off. Being offered is never permission: every new command needs approval on its card, apart from an exact repeat the user allowed in that chat. Preserve workspace trust, local-only, read-only, policy, lane and parent-only limits, per-chat consent and Stop. The separate Node.js test runner stays off until the user sets its program, and remains limited to named tests.
- **Every model-facing text** lives in `src/prompt.js` and is pinned by `test/prompt.test.js`. Change it deliberately, and record the hypothesis and what was measured (scripted offline sessions, a live run, or neither; including reverts) in `docs/HARNESS_LOG.md`. A live test is worth recommending when a change alters what the model is asked to do; it isn't required.
- **Reliability over breadth.** If something can't be made extremely reliable, leave it out.
- **Release packaging & GitHub release assets.** Package builds as `gremnar.solder-<version>.vsix` (keep `package.json` `"publisher": "gremnar"` and `"name": "solder"`). Every GitHub release MUST attach all three assets: `gremnar.solder-<version>.vsix`, `policy/Solder.admx`, and `policy/en-US/Solder.adml`.

## Layout

| Path | What it is |
|---|---|
| `src/gateway.js` | HTTP client: SSE streaming, tool calls, retries (never resend what may have been billed), rate-limit headers |
| `src/engine.js` | The tool loop. No `vscode` import, so it is tested under plain Node through a `Host` interface |
| `src/prompt.js` | The system prompt, tool definitions and fixed notes |
| `src/command-runner.js` and `src/test-runner.js` | Project command planning and execution, and the separate restricted Node.js test runner |
| `src/tools.js` | The tools on VS Code's APIs: read_file, symbols, search (VS Code's bundled ripgrep, or the docs index), find_files, changes (git), edit_file, write_file, move_item, remove_item, problems. Holds the backups behind Review and Undo. |
| `src/panel.js` | The webview view provider and controller: chats, models, working folder, status bar |
| `src/store.js` | Chats as JSON files in Solder's storage, shared by every window: a window looks at a chat's file again before using or saving its own copy (no `vscode`, tested under node) |
| `src/key.js` | Your key, kept with the gateway it was saved for, so it goes nowhere else (no `vscode`, tested under node) |
| `src/projects.js` | Projects: a folder with `.solder\project.json` (its name) and `.solder\skills`, its rules being the instruction files at its root; and the list of project folders you use (no `vscode`, tested under node) |
| `src/outline.js` | An outline made from a file's text, for kinds VS Code has none for: PowerShell, Structured Text and SCL, TwinCAT and other XML exports, batch labels, Python, SQL (no `vscode`, tested under node) |
| `src/paste.js` | Paste in terminal's check that PowerShell code's braces balance before it's sent as one `. { … }` command (no `vscode`, tested under node) |
| `src/images.js` | Images for Tool models: PNG and JPEG told by their bytes, kept once by their content in Solder's storage, and read back as data URLs by a name Solder gave (no `vscode`, tested under node) |
| `src/zip.js` | Writes a plain zip straight to disk, one file at a time: a project's Export (no `vscode`, tested under node) |
| `src/skills.js` | Skills: one `.md` file each in the skills folders, with a "When to use:" line (or front matter's description); read whole by read_file (no `vscode`, tested under node) |
| `src/docs.js` | The docs index: node:sqlite FTS5 over the user's docs folders, plain text and Office files; embeddings for search by meaning, the daily embedding budget, and the shared embeddings folder (no `vscode`, tested under node) |
| `src/setup.js` | The guided setup in the side bar: endpoint, key (checked by listing models), model, docs folders, rules |
| `src/settings.js` | Settings inside the side bar (the sliders button in the bar): the same user settings, the key, and the docs index's live status |
| `media/` | The panel's HTML, CSS and JS: plain DOM, strict CSP, VS Code theme variables, Alloy-style word fade-in. `pet.js` is the pet (`/pet`): pixel drawings as text grids on one small canvas, told the panel's state (tested under node; the extension reads its list of names) |
| `build/vsix.js` | Packages `gremnar.solder-<version>.vsix` with no tools (a hand-written zip) |

## Checking your work

- **Tests:** `node --test`. With no Node installed, use VS Code's own: `$env:ELECTRON_RUN_AS_NODE=1; & "<VS Code>\Code.exe" --test`.
- **Syntax:** `node --check` every changed `src/*.js`, `media/panel.js` and `media/pet.js`.
- **In a real VS Code:** `node check/run.js` (see `check/README.md`) for anything that touches commands, the Settings screen's actions, editors, the language services or the policy. Add to it when you add such a thing.
- **Install locally:** `node build/vsix.js`, then `code --install-extension gremnar.solder-<version>.vsix --force`. The user reloads the VS Code window.
- **Looking at the panel without VS Code:** serve `media/panel.css` and `media/panel.js` next to a small `index.html` that mocks `acquireVsCodeApi` and the `--vscode-*` CSS variables, and post it `state` / `live` / `editor` messages.
- **Live model tests:** recommended, not required, when a change alters what the model is asked to do. Run them against real models through a local OpenAI-compatible proxy on a spare port, with a throwaway folder. Never touch the user's own running proxy or their data.
- **Version numbers** change only when the user says to cut a release.
- **GitHub release command:** `gh release create v<version> gremnar.solder-<version>.vsix policy/Solder.admx policy/en-US/Solder.adml --title "Solder <version>" --notes-file <utf8-notes.md>` (enforced by `.github/workflows/marketplace.yml`).
