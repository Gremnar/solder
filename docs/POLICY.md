# Enforcing Solder's settings (Group Policy and Intune)

Use Group Policy or Intune to enforce the values listed below. Users choose the Node.js test executable.
There are no direct policy values for `solder.nodeTestRunner`, `solder.meaningFloor` or `solder.skillsOff`.

API keys stay in VS Code’s secret storage. Policy cannot supply a key. An enforced `Endpoint` can carry an existing saved key to a new gateway origin. Check the destination before changing it.

## How it works

Solder reads two registry keys, both writable only by administrators:

| Key | Applies to |
|---|---|
| `HKLM\SOFTWARE\Policies\Gremnar\Solder` | every user of the PC (computer policy) |
| `HKCU\SOFTWARE\Policies\Gremnar\Solder` | one user (user policy) |

- **A value that's there is enforced.** Solder uses it, ignores the user's own setting, and shows the field locked
  in its settings, marked "Set by your organization". A value that isn't there leaves that setting to the user.
- **Computer policy wins over user policy,** value by value.
- **When it's read:** when VS Code starts Solder, on opening Solder's Settings or Send feedback, and every 30 minutes.
- **If the keys can't be read** (`reg.exe` is blocked, say), Solder doesn't connect until they can be, and stays
  in read-only mode meanwhile, whatever the user's setting: its access switch in Settings is locked, and Settings,
  Enable tools and the setup say that your organization's settings couldn't be read. It fails closed, so an
  enforced gateway or read-only mode can't be bypassed.

## The values

| Value | Type | What it does |
|---|---|---|
| `ReadOnly` | REG_DWORD | `1`: Solder is always in read-only mode (it reads, searches and explains, but the tools that change files or run programs are neither offered to the model nor run), and users can't turn changes on. `0`: changes are always on. Absent: Solder starts in read-only mode and each user can turn changes on or off. With changes on, a Tool chat in a trusted local workspace can also ask to run project commands, each after the user's approval, unless `AllowRun` or `AllowTestRuns` is `0`. To keep changes on without commands, set `AllowRun=0` too. |
| `AllowTestRuns` | REG_DWORD | `0` blocks both approved Node.js tests and general project commands. With `1` or no policy the user can opt in to the test runner by selecting a trusted local Node.js 24+ program in `solder.nodeTestRunner`, and `AllowRun` decides project commands. Use `AllowRun=0` to permit only the Node.js runner. |
| `AllowRun` | REG_DWORD | `0` disables project commands. With `1` or no policy, project commands are available without user setup in a writable Tool chat in a trusted local workspace with changes enabled. Neither value grants approval or lifts another limit: each new command still needs the user's approval on its card, unless the user remembers that command in that chat until reload or **Forget**. Read-only mode, `AllowTestRuns=0`, any other `AllowRun` value, malformed execution policies or policy read errors block commands. Commands can run arbitrary code, make network requests and write files outside Undo. Up to 24,000 characters of output per command can reach the model. **Changed after 0.8.1:** Solder 0.8.0 and 0.8.1 also required the user setting `solder.enableRun`. Later versions ignore it at every scope, so set `AllowRun` to `0` before deploying a later version if commands must stay off. |
| `AutomaticMemory` | REG_DWORD | **Disabled** (`0`) locks automatic memory off. **Enabled** (`1`) locks the master switch on and resumes existing approvals. **Not Configured** follows **Settings → Memory → Automatic memory** (`solder.automaticMemory`), off by default even on upgrade. Workspace settings cannot enable it. |
| `NotifyWhenAway` | REG_DWORD | `1`: always show VS Code notifications when a reply finishes, fails, or needs approval while away. `0`: notifications are always off. Absent: on by default and each user can turn them off in Settings. |
| `AutoPreview` | REG_DWORD | `1`: always auto-open Solder's offline Live Preview tab in the active editor group when Solder writes or edits renderable HTML, SVG, or Markdown files. `0`: auto-open is always off (users can still open previews manually). Absent: on by default and each user can turn it off in Settings. |
| `Endpoint` | REG_SZ | The gateway's Chat Completions URL, ending in `/chat/completions`. If it isn't valid, Solder won't connect (it doesn't fall back to the user's). |
| `Model` | REG_SZ | The model id. Users can't pick another, for new chats or existing ones. |
| `ModelFilter` | REG_SZ | A regular expression: only matching model ids are offered. |
| `AssistModels` | REG_MULTI_SZ | The Assist models, by id, one per line; every other model is a Tool model. What users set in Settings → Advanced → Kinds of model. When set, it decides (`ToolModels` is then not used). |
| `ToolModels` | REG_SZ | A regular expression: matching model ids are Tool models (system prompt, native tool calls); every other model is an Assist model (plain text, Solder's text protocol, the gateway's sessions). Empty: all are Tool models. Enforced (without `AssistModels`), it decides on its own: users' own Assist models list doesn't apply, and Settings → Advanced → Kinds of model is shown by it and locked. |
| `AssistSessionBlock` | REG_SZ | The name of the object in the gateway's responses that carries an Assist session. Empty: no sessions (every Assist request carries the conversation over). |
| `ModelNames` | REG_SZ | Short names for the picker, as JSON: `{"model-a": "Model A"}`. |
| `Effort` | REG_SZ | `low`, `medium`, `high` or `xhigh` (a legacy `default` value maps to `low`). Users can't change it, in settings or per chat. |
| `DocsFolders` | REG_MULTI_SZ | Docs folders, one per line, each optionally followed by `\|` and a note on what's in it: `\\fileserver\docs\api\|The API reference`. |
| `AllowUserDocsFolders` | REG_DWORD | With `DocsFolders` set: `1` lets users add folders of their own beside the organization's; `0` or absent, only the organization's. |
| `DocsSearch` | REG_SZ | `keyword` or `hybrid` (keywords and meaning). Enforce `keyword` to keep docs text from being sent for embedding. |
| `SkillsFolders` | REG_MULTI_SZ | Skills folders, one per line, such as `\\fileserver\it\solder-skills`. Each skill is one `.md` file directly in a folder, starting with a `When to use:` line; the model reads one whole before a task it covers. Users see the organization's skills in settings but can't change the folders. |
| `AllowUserSkills` | REG_DWORD | With `SkillsFolders` set: `1` lets users add skills folders of their own beside the organization's (where a skill they ask Solder to save goes); `0` or absent, only the organization's, and users can't save new skills. |
| `EmbedDailyBudget` | REG_DWORD | The most tokens search by meaning may send to the embeddings model in a day (from midnight UTC). Past it, embedding waits for the next day; keyword search goes on. `0`: no embedding. Users can't change it or raise it for the day. Absent: 250,000, and users can change it. |
| `EmbedTokensPerMinute` | REG_DWORD | The most tokens search by meaning sends to the embeddings model in a minute, so a big folder is embedded at a steady pace under your gateway's per-minute limit. `0`: no limit. Absent: 250,000, and users can change it. Each PC paces itself: it doesn't add up what several users send at once. |
| `EmbeddingModel` | REG_SZ | The gateway's embeddings model, for search by meaning. |
| `EmbeddingsCache` | REG_SZ | A folder where PCs share docs embeddings, such as `\\fileserver\it\solder-embeddings`. What one PC has embedded, the others take from it: no tokens, nothing against the daily budget. Users need read and write access. It holds numbers only (no text, no file names), but they're derived from the docs: give access only to people who may read those docs. |
| `Rules` | REG_MULTI_SZ | Rules that replace the user's own, one per line. |
| `OrgRules` | REG_MULTI_SZ | Rules added after the user's own, so they read as the more recent instruction. Users see them in settings but can't change them. |
| `InstructionFiles` | REG_MULTI_SZ | Workspace files the model follows, one per line, such as `AGENTS.md`. |
| `PromptCaching` | REG_SZ | `auto`, `on`, or `off`. `auto` (default): detects discounted prompt caching from gateway rate-limit headers. `on`: keeps Tool-lane prompt prefixes strictly append-only until compaction (no mid-chat trimming, repeat-read stubbing, earlier signature stripping, or earlier image downgrades) and defaults auto-compact to 225,000 tokens unless `CompactAtTokens` is set. `off`: trims aggressively for uncached gateways and defaults auto-compact to 100,000 tokens. |
| `CompactAtTokens` | REG_DWORD | When the older part of a chat is summarized (30,000 or more). Absent: 225,000 while prompt caching is active, 100,000 otherwise. |
| `MaxRounds` | REG_DWORD | The most steps with tool calls for one message (1–100). |
| `AssistMaxRounds` | REG_DWORD | The maximum replies with tool calls for one message on an Assist model (1–200). Absent: 60. |
| `AssistCarryTokens` | REG_DWORD | How much of a conversation is carried over to an Assist model in one request, in tokens at about four characters each (20,000–900,000). Absent: 200,000. Keep it well inside what your Assist models can hold, and inside the largest request your gateway accepts. |
| `StorageLimitGB` | REG_DWORD | The most disk space Undo's backups may use. |
| `ScratchFolder` | REG_SZ | Optional local parent folder for Solder's per-chat scratch folders (each chat gets its own subfolder, removed when the chat is deleted). Useful for keeping throwaway scripts outside `%APPDATA%` on AppLocker PCs. Network shares and drive roots are ignored. |
| `FeedbackAddress` | REG_SZ | The email address **Send feedback** goes to, such as `solder-feedback@example.com`, instead of Solder's own support address, so feedback that may mention your code stays inside your organization. If it isn't a usable email address, or the policy can't be read, Send feedback opens nothing: it never falls back to Solder's address. |

A value of the wrong kind (a word where a number belongs, an unknown effort) isn't used, and Solder's
**⋯ → Copy diagnostics** names it, along with which settings are enforced. For the following settings, a value
of the wrong kind, or outside what the template allows, enforces and locks the safe value instead: `ReadOnly`
anything but `0` or `1` (the word `false`, `2`) keeps read-only mode on, `AutomaticMemory`, `AllowRun` or `AllowTestRuns` anything but
`0` or `1` turns them off, `DocsSearch` anything but `keyword` or `hybrid` means `keyword`, and `EmbedDailyBudget`
that isn't a whole number from 0 to 100,000,000 means `0` (no embedding).

**Automatic memory.** Deploy both updated templates. The master switch applies to Tool and Assist. It never approves a gateway endpoint, meaning search, or billed manual maintenance. Users manage the Brain folder, contextual recall, auto-review, and optional meaning search separately in **Settings → Memory**. Read-only mode narrows Brain tools to read-only lookups and pauses maintenance writes. When Disabled takes effect, Solder stops recall, Brain model tools, saves, Brain embeddings, and maintenance review, while keeping saved Brain pages on disk for inspection. It cannot retract prior transmissions. Written rules (`solder.rules`) and Docs search remain independent. Open Solder's Settings to refresh policy without waiting for the periodic check.

**Folders on a share.** Solder opens network paths (`\\server\share`) only inside the workspace and inside the docs
and skills folders you or the user set up, compared as written, so a path the model makes up can't send the user's
Windows sign-in to another server. Users need read access to the share. Make a skills share read-only to everyone but its owners: a skill is
instructions every user's chats may follow, so whoever can write there can steer them.

## Group Policy

The templates are in [`policy/`](../policy) and attached to every release:

1. Copy `Solder.admx` to `C:\Windows\PolicyDefinitions` (or your domain's Central Store,
   `\\<domain>\SYSVOL\<domain>\Policies\PolicyDefinitions`), and `en-US\Solder.adml` to its `en-US` folder.
2. In the Group Policy editor, the settings are under **Administrative Templates → Solder**, for both
   Computer and User Configuration.

## Intune

Either of these:

- **Import the ADMX** (Devices → Configuration → Import ADMX), then create a profile from its templates in the
  Settings catalog.
- **Set the registry values directly** with a script or remediation, under `HKLM\SOFTWARE\Policies\Gremnar\Solder`.

## Checking it

On a user's PC, open Solder's settings: enforced fields are locked and marked. **⋯ → Copy diagnostics** lists
the enforced settings by name (never their values). To see the raw values:
`reg query HKLM\SOFTWARE\Policies\Gremnar\Solder`.
