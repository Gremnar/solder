# Contributing to Solder

Start with [AGENTS.md](AGENTS.md) for Solder's philosophy, boundaries, and code layout, and [docs/DESIGN.md](docs/DESIGN.md) for design decisions.

## Core Expectations

- **Developer-first, Windows-first.** Solder is a lean coding agent for trusted local VS Code workspaces on Windows, built to work with capable modern tool-calling models rather than fight them. Keep workflows low-friction and avoid speculative security arms races.
- **No npm packages**, not even dev dependencies. Write plain CommonJS JavaScript with `// @ts-check` and JSDoc types, using Node.js built-ins and the `vscode` API only.
- **Public repository.** Keep deployment-specific details out of code, tests, and docs: no company or gateway names, internal URLs, specific or internal model names, API keys, logs, or share paths.
- **Contact only the configured endpoint.** No telemetry, CDNs, or extra network requests.
- **Keep real user boundaries intact:** Workspace Trust, local-only execution, Read-Only mode, optional Group Policy restrictions, clear approval cards for side effects, per-chat Stop, and Review/Undo.
- **Deliberate prompt changes.** All model-facing text lives in `src/prompt.js` (pinned by `test/prompt.test.js`). Record prompt or harness loop changes and measured results in `docs/HARNESS_LOG.md`, and run a live check against a capable frontier tool-calling model when changing what the model is asked to do.
- **Lean tests.** Add only the tests needed to protect real user-visible behaviour; skip brittle tests tied to internal helper details.

## Build, Test, and Run

- **Unit tests:** `npm test` (`node --test`).
- **Syntax check:** `node --check` on each modified `src/*.js`, `media/panel.js`, and `media/pet.js`.
- **VS Code integration check:** `node check/run.js` (see `check/README.md`) for changes affecting VS Code commands, Settings, editors, language services, or policy.
- **Package:** `npm run package` (`node build/vsix.js`) writes `gremnar.solder-<version>.vsix` using a hand-written zip with no external tools. Install locally with `code --install-extension gremnar.solder-<version>.vsix --force`, then reload the VS Code window.
- **Development:** open the repository in VS Code and press **F5**.
- **Versioning:** change `package.json` `"version"` only when cutting a release.

## Releasing

1. Update `"version"` in `package.json` and date the `CHANGELOG.md` entry.
2. Build with `npm run package`, commit, tag (`v<version>`), and push both.
3. Publish a GitHub release attaching all three required assets:
   ```sh
   gh release create v<version> gremnar.solder-<version>.vsix policy/Solder.admx policy/en-US/Solder.adml --title "Solder <version>" --notes-file <utf8-notes.md>
   ```
4. Publishing the release triggers **Publish to the Marketplace** (`.github/workflows/marketplace.yml`), which verifies that the `.vsix` matches a clean build of the tag (so keep `src/` and `media/` free of untracked files when building) and that `Solder.admx` and `Solder.adml` match the tag before uploading via Trusted Publishing.
