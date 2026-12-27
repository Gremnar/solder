# Security

## Reporting a problem

Email **support@gremnar.com** with `"Solder security"` in the subject. Please do not open a public issue for a security report. Include:
- what you found and how to reproduce it;
- your Solder and VS Code versions (**⋯ → Copy diagnostics** in the panel includes both, without private data).

Expect a reply within a few days. Fixes ship in the next release, with credit if you would like.

## Security model

Solder is a **developer coding agent for trusted local VS Code workspaces**. Its approval cards and prompts are **UX checkpoints for user control**, not an adversarial sandbox against a malicious model or untrusted code.

- When you work in a trusted workspace and let an agent edit files or run project commands, approved commands execute with your OS account's permissions, outside Review and Undo, and can modify files, spawn child processes, or use the network.
- Only enable editing and approve commands in workspaces and codebases you trust.

## Boundaries and defaults

- **Workspace Trust & local-only execution.** Solder does not run in VS Code Restricted Mode. Command and test execution is limited to trusted local workspaces in writable Tool chats (never remote windows, Assist chats, read-only chats, or delegated workers).
- **Read-Only mode.** Solder starts read-only until you enable changes. In read-only mode, file-modifying tools and command execution are unavailable.
- **Organization Group Policy (Windows).** Administrators can restrict settings—including locking the gateway endpoint, enforcing Read-Only mode, or disabling `AllowRun` and `AllowTestRuns`—via Group Policy or Intune (`HKLM`/`HKCU\Software\Policies\Gremnar\Solder`). Group Policy only restricts; normal local setup never requires it. If policy is present but unreadable or malformed, Solder fails closed.
- **Network.** Solder sends model requests only to your configured endpoint, and the panel loads local assets only. Approved project commands and tests run under your account and can make their own network requests.
- **Secrets and local data.**
  - VS Code's secret storage holds your API key. It stays out of settings, logs and diagnostics. If you choose a different gateway origin (scheme, host or port), Solder won't send it the saved key. If your organization enforces an endpoint by policy, Solder can use the saved key at that new origin and bind it there.
  - Chats, Undo backups, and the local docs index stay on your PC in VS Code's storage for Solder.
  - Endpoint URL and model filter are machine-scoped settings so a repository's `.vscode/settings.json` cannot redirect your key or code.

## Native tools and file checkpoints

Solder uses dedicated tools for reading, searching, diagnostics, editing, and Git queries (`changes` disables Git's pager, fsmonitor, external diffs, and text conversion; repository Git filters can still apply). Review and Undo cover every change made by Solder's editing tools.

Built-in file tools ask for approval before:
- deleting files or folders (`remove_item`);
- reading or searching outside the workspace and configured docs/skills folders;
- writing, editing, or moving files outside the workspace (other than the chat's scratch folder), or editing a file with unsaved editor changes;
- changing Git or VS Code configuration (`.git`, `.vscode`, `.gitattributes`, `.gitmodules`, `.gitconfig`, `.code-workspace`), instruction files (`AGENTS.md`, etc.), or project `.solder/` files;
- running Git outside the workspace.

Links and junctions are resolved before workspace checks, and network paths (`\\server\share`) are opened only when explicitly inside the workspace or configured docs/skills folders.

## Project commands (`run`) and optional Node.js tests (`run_tests`)

- **Project commands (`run`).** In a trusted local workspace with changes enabled, a writable Tool chat can ask to run a workspace command (via PowerShell on Windows, preferring `pwsh.exe` and falling back to `powershell.exe`) unless policy disables commands (`AllowRun=0` or `AllowTestRuns=0`).
  - Nothing runs until you approve its card (showing the exact command and working folder), unless you checked **Remember this command in this chat**.
  - Remembered commands are keyed by normalized command and resolved working folder within that chat until the window reloads, Workspace Trust/Read-Only/policy changes, or you select **Forget**.
  - Declining a command declines only that command and returns your optional reason to the model; it does not block later adjusted commands.
  - Commands inherit your environment and return up to 24,000 characters of output (bounded at 2 MiB in memory) to the model—avoid printing secrets.
  - **Stop** or timeout requests termination of the command's process tree, though detached background processes may outlive the shell and side effects already made on disk or over the network cannot be undone.
- **Optional Node.js tests (`run_tests`).** Off by default until you set `solder.nodeTestRunner` to a trusted Node.js 24+ executable outside your projects. Runs named saved test files with per-invocation approval (or optional in-chat repeats until reload or **Forget**). Node's permission model helps catch accidental writes or subprocesses in trusted code, but is not a sandbox for hostile code. Failed or incomplete runs can send up to 4,800 characters of output to the model.

## Docs, embeddings, and projects

- **What reaches the endpoint.** Solder sends your chat messages and tool results (file contents, search hits, docs passages, and approved command/test output).
- **Hybrid docs search (off by default).** When enabled, docs passages are sent to your configured endpoint's embeddings model and vectors are stored locally. An optional shared embeddings folder stores numeric vectors only (no filenames or text), though vectors are derived from your docs—limit access to people permitted to read those docs.
- **Projects.** A project's instruction files (`AGENTS.md`) and `.solder/skills/` guide the model. Solder asks before adopting an existing project folder and offers **Read it first** to inspect its rules and skills read-only. Opening a repository as your workspace automatically applies its root `AGENTS.md`, so review unfamiliar repositories first.

## Prompt injection

Files, documentation, and command output that Solder reads can contain text intended to steer the model. Solder's checkpoints—approval cards for commands and sensitive file changes, Read-Only mode, Review, and Undo—help you spot and reverse unwanted actions, but no checkpoint makes a model infallible. Review changes carefully when working with untrusted input or unfamiliar codebases.
