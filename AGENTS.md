# Working on Solder

Solder is a lean, Windows-first **developer coding agent** in a VS Code side panel, built for trusted local workspaces and designed to work **with** capable modern tool-calling models (and Assist models without tool calling) over any OpenAI-compatible Chat Completions endpoint.

Read `docs/DESIGN.md` for architecture decisions and `docs/HARNESS_LOG.md` for harness experiments and measured outcomes.

## Philosophy & Threat Model

- **Developer checkpoints, not an adversarial sandbox.** Approvals are UX checkpoints so the developer stays in control of side effects—never a security boundary against a hostile model. When the developer already trusts the workspace and lets the model edit code, do not add static-inspection arms-race checks for hypothetical shell or toolchain bypasses (`PATHEXT`, `obj/`, `node_modules/.bin`, Python import shadowing, etc.).
- **Work with the model.** Prefer low-friction loops. Avoid artificial turn caps, unnecessary solo-call serialization, opaque scolding refusals, or repetitive prompt/schema nagging. Return clear, actionable errors so the model can recover on the next step.
- **Keep the real boundaries:**
  - **Workspace Trust** (never run in Restricted Mode) and **local-only** command execution.
  - **Read-Only mode** (no edits or commands until enabled).
  - **Optional Group Policy kill switches** (Group Policy may only restrict; never lock normal user setup behind Group Policy).
  - **Clear approval cards** for meaningful side effects, plus per-chat **Stop**, **Review**, and **Undo**.
  - **Secrets hygiene:** keep API keys in VS Code secret storage bound to their gateway origin, and keep credentials/secrets out of chats, logs, and diagnostics.
- **Windows-first.** Solder targets Windows. Do not propose or add Linux/macOS workarounds or non-Windows CI jobs unless asked.
- **Reliability over breadth.** If a feature cannot be kept simple and rock-solid, leave it out.

## Engineering Rules

- **No npm packages**, not even dev dependencies. Use plain CommonJS JavaScript with `// @ts-check` and JSDoc types, Node.js built-ins, and the `vscode` API only. Do not add `node_modules`, a bundler, or a TypeScript compiler.
- **Public repository.** Never commit deployment-specific details: no company or gateway names, internal URLs, specific or internal model names, rate-limit header names, API keys, logs, or share paths. Use generic placeholders (`model-a`, `x-ratelimit-*-tokens`) in tests, and check for leaks before committing.
- **Contact only the configured endpoint.** No telemetry, no CDNs, and no extra network calls; the webview loads local assets only.
- **Model-facing text** lives in `src/prompt.js` and is pinned by `test/prompt.test.js`. Change it deliberately and record the hypothesis and measured outcome (offline tests, live run, or neither) in `docs/HARNESS_LOG.md`.
- **Lean testing.** Write the fewest tests that protect real user behaviour. Avoid mutation-testing arms races and tests that cement internal helper details. Recommend a live run against a capable frontier tool-calling model when changing prompts, tool schemas, or harness loops.
- **Release packaging.** Keep `package.json` `"publisher": "gremnar"` and `"name": "solder"`. Package builds as `gremnar.solder-<version>.vsix`. Version numbers change only when cutting a release. Every GitHub release must attach `gremnar.solder-<version>.vsix`, `policy/Solder.admx`, and `policy/en-US/Solder.adml`.

## Architecture Pointers

| Path | Role |
|---|---|
| `src/gateway.js` | OpenAI-compatible HTTP/SSE client, tool-call streaming, safe retries, rate-limit headers |
| `src/engine.js` | Core tool loop (no `vscode` import; tested directly under Node through a `Host` interface) |
| `src/prompt.js` | System prompt, tool definitions, and fixed model-facing notes |
| `src/tools.js` | Workspace tools (`read_file`, `symbols`, `search`, `find_files`, `changes`, `edit_file`, `write_file`, `move_item`, `remove_item`, `problems`) and Review/Undo backups |
| `src/command-runner.js`, `src/test-runner.js` | Project command execution and optional Node.js test runner |
| `src/panel.js`, `src/setup.js`, `src/settings.js` | Side-panel webview controller, guided setup, and in-panel Settings |
| `src/store.js`, `src/key.js`, `src/policy.js` | Cross-window JSON chat storage, gateway-bound secret key storage, and Windows Group Policy reader (no `vscode` in `store`/`key`) |
| `src/docs.js`, `src/skills.js`, `src/projects.js` | Local SQLite FTS5/hybrid docs index, Markdown skills, and `.solder` projects (no `vscode`) |
| `src/preview.js`, `src/preview-host.js`, `src/terminal.js` | Live Preview / static inspection and terminal bridge |
| `src/subagents.js`, `src/worker-threads.js`, `src/coordination.js` | Delegated workers and `/coordinate` flows |
| `media/` | Panel HTML/CSS/JS (plain DOM, strict CSP, VS Code theme variables) and `pet.js` |
| `build/vsix.js` | Dependency-free VSIX packager |

## Commands

- **Unit tests:** `npm test` (runs `node --test`).
- **Syntax check:** `node --check <file>` on every changed JS file (`src/*.js`, `media/panel.js`, `media/pet.js`).
- **VS Code integration check:** `node check/run.js` (see `check/README.md`) when changing VS Code commands, Settings actions, editors, language services, or policy handling.
- **Package & install locally:** `npm run package` (runs `node build/vsix.js`), then `code --install-extension gremnar.solder-<version>.vsix --force` and reload VS Code.
- **Live model tests:** Run against a local OpenAI-compatible proxy on a spare port in a throwaway folder—never touch the user's running proxy or personal data.
- **GitHub release:** `gh release create v<version> gremnar.solder-<version>.vsix policy/Solder.admx policy/en-US/Solder.adml --title "Solder <version>" --notes-file <utf8-notes.md>` (verified by `.github/workflows/marketplace.yml`).
