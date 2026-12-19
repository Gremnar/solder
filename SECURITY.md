# Security

## Reporting a problem

Email **support@gremnar.com**, with "Solder security" in the subject. Please don't open a public issue for a security problem. Include:
- what you found and how to reproduce it;
- the Solder and VS Code versions: **⋯ → Copy diagnostics** in the panel has both, and nothing private.

Expect a reply within a few days. A fix ships in the next release, credited to you if you'd like.

## What Solder does and doesn't do

- **Network.** Solder's own model requests go only to your configured endpoint. The panel loads local assets. Code you approve for testing or other commands can have effects of its own, including network activity. Treat it as code running on your computer.
- **Native tools first.** Solder uses dedicated tools for file operations, diagnostics and Git queries. Git queries turn off the pager, fsmonitor, external diffs and text conversion. Git can still apply filters from the repository's own configuration.
- **Project commands.** No setting is needed. In a trusted local workspace with changes on, a writable Tool chat can request a program and arguments in its working folder unless policy disables commands. Nothing starts until you approve its card, apart from an exact repeat you allowed in that chat. The `solder.enableRun` setting of 0.8.0 and 0.8.1 is retired and ignored at every scope, so a leftover `false` no longer keeps commands unavailable. Use read-only mode or the `AllowRun` policy instead. Review the resolved command and directory before approving each run. There is no automatic shell expansion. Interpreters, package scripts and programs can run arbitrary code with your account's permissions, start children, access other files and use the network. The working directory does not contain their effects.
  - The model gets up to 6,000 characters of output, including successful output. Avoid secrets in arguments, files and logs. A command can expose sensitive information. A project file, tool result or generated script cannot grant permission.
  - Exact repeats, when available, apply only in this chat and window until reload. The command and relevant inputs are checked again before launch. A pytest command (or `python -m unittest`) can be remembered only when it names its test files by path and its only options are flags that take no value, such as `-q`, `-v` and `-x`: with no target, a folder, a word that isn't a saved test file, or any other option, it asks each time, because pytest or unittest could collect, import or load files that the check doesn't cover. A `cargo`, `go`, `dotnet` or `npm` check can be remembered only when each word after the command is one of its listed options, with a plain name or number as any value, a saved file in the working folder that the tool reads or, for go, a package inside the working folder. Anything else asks each time, such as an option that can name a configuration, project, folder or program, a response file (`@file`), or a go package outside the working folder, reached through a link or holding one. A remembered script's own arguments must be flags, plain values or saved files in the working folder. The pytest settings files between a named test file and the working folder are checked too, as are the files that decide what a cargo, go, dotnet or npm check runs, from the run folder (and a named dotnet project's folder) up to the working folder. Changes to dependencies or imported code can still affect what runs. Select **Forget** to clear repeats. Use one-time approvals for work that needs review each time.
  - **Stop** requests termination. Timeouts, output limits and stopping cannot undo changes or guarantee that detached processes have ended. Folder locks coordinate Solder's work in one window. Other applications, other windows and writes outside the selected folder can still race.
  - Administrators can disable `AllowRun` independently. Unset or enabled, it grants no approval and lifts no other limit. A blocked `AllowTestRuns` policy blocks project commands too, as do malformed execution policy values and a policy that can't be read. Read-only chats, workers, Assist, remote windows and untrusted workspaces cannot use either tool.
- **Optional Node.js tests.** A trusted local workspace, writable Tool chat, permitted policy and explicit machine setting are required. The program must be a trusted Node.js executable outside the project and scratch folders. The dedicated test runner accepts only named, saved tests and fixed options. The child has a minimal environment, no terminal input and a 60-second run limit.
  - Inspect the tests and everything they load before approving. Node's permission model helps prevent mistakes in trusted code. It cannot safely contain hostile code. It can allow reads of sensitive files in the selected folder. Scratch is a working directory, not a sandbox.
  - The default is one approval per invocation. Remembering a command lasts at most until the window reloads. It binds the chat, recipient, folder, executable, arguments and selected test contents. It does **not** lock the imported implementation or dependencies. External processes can change files after the final check. Use **Forget** to revoke the chat's remembered commands.
  - Test code runs outside Review and Undo. **Stop** requests termination of the test process. It cannot reverse effects that have already occurred. A crash can interrupt cleanup.
- **What the built-in file tools ask before doing**
  - deleting anything;
  - changing a file outside the workspace, or one with unsaved editor changes;
  - changing git's or VS Code's own files (`.git`, `.vscode`, `.gitattributes`, `.gitmodules`, a `.code-workspace` file), or the settings of tools that start programs (`.cargo`, `.devcontainer`, `.devcontainer.json`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.envrc`, `Directory.Build.props`, `Directory.Build.targets`), where a change can make programs run;
  - changing a rules file (`AGENTS.md`, or whichever names the instruction files setting gives, in any folder) or anything in a project's `.solder` folder (its skills, name and skill switches): the model follows those in later chats, so a change made in one chat would outlast it;
  - reading a file outside the workspace and your docs folders;
  - running git in a folder outside the workspace.

  Review and Undo cover changes made by Solder's editing tools.
- **Links and network paths:** a path counts as inside the workspace only if it's still inside once links and junctions are followed. Network paths (`\\server\share`) outside the workspace aren't opened.
- **Settings a workspace can't change:** the endpoint and the model filter are per-machine settings, so a folder's `.vscode/settings.json` can't send your key or code elsewhere. Instruction files are plain file names only.
- **Workspace Trust:** Solder doesn't run in Restricted Mode.
- **Your key:** it's kept in VS Code's secret storage, never in settings, and never written to the log or diagnostics. It goes only to the gateway it was saved for (its scheme, host and port): when you enter another gateway's address, nothing is sent there with the old gateway's key, and Solder asks for the new one's. An address your organization sets by policy takes the key with it.
- **Your data:** chats, Undo's backups and the docs index stay on your PC, in VS Code's storage for Solder.
- **What reaches the endpoint.** Solder sends your messages and tool results, including file contents, search results and docs passages. Approved tests send status and counts. Failed or incomplete runs can include up to 4,800 characters of output, including any paths or sensitive text printed by the test. Treat test output as untrusted.
- **Docs search by meaning (off by default):** when it's turned on, every passage of the docs folders is sent to the same endpoint's embeddings model, once, and then each changed file. The vectors that come back are kept in the local index.
- **A shared embeddings folder (off unless set):** a folder where PCs share those embeddings, so docs are embedded once. It holds vectors only, no text and no file names, but vectors are derived from the docs: give access only to people who may read them. Solder uses a file from it only if its size, counts and checksum agree and every number is finite, and what it reads only ranks your own passages; a bad file can spoil a search's order, never put text in front of the model.
- **Projects:** a project's rules, skills and skill switches are files in its folder, written by whoever made it, and the model follows them. Solder asks before using a folder that's already set up as a project, and can show its rules and skills read-only first. Until you agree, its skills and skill switches aren't used, and nothing of it can be changed from Solder. One exception: a rules file (`AGENTS.md`) at the top of a folder open as your workspace applies to every chat there, project or not, as any workspace's does. Opening someone else's project as your workspace is trusting its rules file; read it first. A project's files can't change a setting, what needs approval, or read-only mode, and your organization's skills stay on whatever a project says.

## Prompt injection

A file or doc that Solder reads can contain text written to steer the model. Solder's defences:
- the approvals above;
- Review and Undo;
- an approval card before every new project command or Node.js test run, apart from an exact repeat you allowed in that chat. Commands are offered only in a trusted local workspace with changes on, unless policy turns them off, and the test runner stays off until you set it up.

None of those can make a model's judgement safe, so review the changes it makes in code you don't trust.
