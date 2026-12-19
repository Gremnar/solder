# Working on Solder

Start with [AGENTS.md](AGENTS.md), which has the hard rules and the layout. Then read [docs/DESIGN.md](docs/DESIGN.md), the plan and its decisions.

## Rules

- **No npm packages,** not even for development. Plain JavaScript with `// @ts-check` and JSDoc; Node built-ins and the `vscode` API only.
- **Nothing deployment-specific in this repo:**
  - no company or gateway names, addresses, production model names, keys or logs;
  - those go in user settings or org policy.
- **Contact only the configured endpoint.** No telemetry and no other network calls.
- **Native tools first.** Use direct program launches with separate arguments. Preserve policy, workspace trust, read-only mode, per-chat approvals and the Node.js test runner's opt-in. Never run text from the model through an implicit shell.
- **Every model-facing text** lives in `src/prompt.js` and is pinned by `test/prompt.test.js`. Change it deliberately, and record the hypothesis and what was measured in `docs/HARNESS_LOG.md`, saying so when no live run was made. A live test is recommended when a change alters what the model is asked to do.

## Build and test

- **Tests:** `node --test`. With no Node installed, use VS Code's own: `$env:ELECTRON_RUN_AS_NODE=1; & "<VS Code>\Code.exe" --test`.
- **Syntax:** `node --check` each changed `src/*.js` and `media/panel.js`.
- **Package:** `node build/vsix.js` writes `gremnar.solder-<version>.vsix`, using a hand-written zip and no tools. Install it with `code --install-extension gremnar.solder-<version>.vsix --force`, then reload the window.
- **Development:** open this folder in VS Code and press **F5**.
- **Version numbers** change only for a release.

## Releasing

1. Set the version in `package.json`, and turn the changelog's **Unreleased** heading into that version and the date.
2. Build it with `node build/vsix.js`, then commit, tag (`v0.1.4`) and push both.
3. Publish a GitHub release for the tag with `gremnar.solder-<version>.vsix`, `policy/Solder.admx`, and `policy/en-US/Solder.adml` attached:
   `gh release create v0.1.4 gremnar.solder-0.1.4.vsix policy/Solder.admx policy/en-US/Solder.adml`.
4. Publishing the release runs **Publish to the Marketplace** (`.github/workflows/marketplace.yml`). It first checks
   those assets against the tag: the `.vsix` must hold exactly what a clean build of the tag holds (so build with
   nothing untracked under `src` or `media`), and `Solder.admx` and `Solder.adml` must be the tag's. Then it uploads
   the `.vsix` to the Marketplace using only the runner's `gh` and `curl`. To run it again for a tag: Actions →
   Publish to the Marketplace → Run workflow. A tag from before these checks (one without `build/release-check.js`,
   such as v0.9.0) needs **older** ticked there.

It uses **Trusted Publishing**, so there's no token to keep or renew: GitHub vouches for the workflow, and the
Marketplace hands it a credential that lasts 15 minutes. That needs one policy on the publisher, made once:
marketplace.visualstudio.com/manage → **gremnar** → **Trusted Publishing** → Create, with repository owner
**Gremnar**, repository **solder**, workflow **marketplace.yml**, and no environment.
