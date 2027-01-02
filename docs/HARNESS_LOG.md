# Solder: harness log (Self-Improvement Memory)

A structured notebook of every deliberate change to Solder's agent harness (prompts, tool definitions, trimming, batching, recovery, and effort defaults).

**Why this exists:** A coding harness accumulates patches for specific models' failure modes alongside universal guardrails. Without knowing *why* a heuristic exists and what was measured, later changes either inherit obsolete workarounds or accidentally break load-bearing safety checks.

## Rules for entries

- **Public repo hygiene:** Never write company names, gateway addresses, model IDs, pricing, or private share paths here. Use generic labels (`Model A`, `thinking model`, `Tool lane`, `Assist lane`).
- **Log failures and reverts too:** Failed experiments are as valuable as kept ones so future tuning does not repeat them.
- **Record predicted vs. measured outcomes:** Include pass rates, token counts (input / cached / output / thinking where known), request counts, and edit-miss rates from `live/run.js` when a live run was made. When the check was offline (unit tests or scripted sessions), say so and give what it measured. When no live run was made, say so. A live run is recommended when a change alters what the model is asked to do, but it isn't required.
- **Mark revisit triggers:** State what would invalidate a decision (for example, a gateway beginning to discount cached prefix tokens, or a model family change).

## Entry template

```markdown
### SIM-NNN — Short title (YYYY-MM-DD)
- **Scope:** Universal guardrail | Model-specific workaround | Cost / quota tuning
- **Lane:** Tool | Assist | Both
- **Status:** Kept | Reverted | Marginal / Re-evaluate
- **Failure mode:** What went wrong or wasted tokens/latency.
- **Change & rationale:** What was changed (with file pointers) and why.
- **Predicted vs. measured:** Expected effect vs. actual numbers from unit, scripted or live runs, saying which, and whether a live run was made.
- **Revisit when:** Conditions under which this should be re-tested or removed.
```

---

## Entries

### SIM-001 — Remove the `plan` tool (2026-11-16)
- **Scope:** Cost / quota tuning
- **Lane:** Both
- **Status:** Reverted (tool removed)
- **Failure mode:** Extra round trips to create and check off a tool-backed checklist multiplied full-chat prompt resends on every step.
- **Change & rationale:** Removed the `plan` tool; kept legacy `plan` calls filtered out of outbound history in `src/engine.js` (`outbound`) so old saved chats still load cleanly.
- **Predicted vs. measured:** A/B across 6 multi-step scenarios × 3 runs × 2 models passed **36/36** both ways; removing `plan` cut tokens by **36%** and **53%** with roughly half the requests.
- **Revisit when:** Only if much longer tasks (dozens of files / cross-session work) show drift without externalized state—and even then, avoid round-trip-heavy checklist updates.

### SIM-002 — Earlier-turn trimming, in-task protection, and `supersedeReads` (2026-11-18)
- **Scope:** Cost / quota tuning + Universal guardrail
- **Lane:** Tool (Assist is unbilled and not auto-trimmed)
- **Status:** Kept
- **Failure mode:** Resending whole earlier reads, duplicate reads of the same file within a task, and large inline pastes burned context rapidly on multi-step tasks. Conversely, trimming reads from the *current* task mid-task triggered re-read loops.
- **Change & rationale:**
  - `src/engine.js` (`trim`): Cut earlier tasks' large tool results past `KEEP_RESULTS_TOKENS` + `TRIM_SLACK_TOKENS`; keep the current task's reads whole up to `IN_TASK_CEILING × compactAt`.
  - `src/engine.js` (`supersedeReads`): Within the current task, replace an earlier `read_file` with a stand-in once a later `read_file` covers the same lines (or a `write_file` replaces the whole file). Never supersedes results carrying `keep` (skills, folder `AGENTS.md`) or capped/truncated reads.
  - `src/panel.js` (`MAX_INLINE_CHARS = 40_000`): Send larger attachments/pastes by path instead of inline.
- **Predicted vs. measured:**
  - Cutting in-task reads: **0/5** finished (re-read loops) vs. **5/5** left whole for roughly the same tokens.
  - `supersedeReads` on read-edit-read: **~15%** fewer tokens.
  - `trim` on `long-session` (6 turns × 6 large files): **961k → 546k** tokens (**-43%**), 1/1 pass both ways (14 vs 15 req).
- **Revisit when:** If the target gateway starts discounting implicit prompt prefix cache hits (`cached_tokens`) against quota, mid-prefix mutations (`supersedeReads`, `trim`, and downgrading earlier images to `detail: "low"`) will invalidate the KV cache and should be re-measured against effective billed quota.

### SIM-003 — Uncap per-reply tool batches and remove "up to 8 reads" advice (2026-11-23, 2026-11-27)
- **Scope:** Cost / quota tuning
- **Lane:** Both
- **Status:** Kept
- **Failure mode:** Capping calls at 8 (earlier 5 changes) and telling Tool models "up to 8 reads" caused models to split 16-file reads and 25-file renames across extra replies, resending the entire chat each time.
- **Change & rationale:** Raised guard to `MAX_BATCH = 50` in `src/engine.js`, removed the "up to 8 reads" phrasing from `src/prompt.js`, and increased read-only concurrency (`READS_AT_ONCE`) from 4 to 8 while keeping `MAX_BATCH_RESULT_CHARS` and order preservation.
- **Predicted vs. measured:** On `wide-rename` (25 files) and `wide-read` (16 files), removing the advice cut total tokens on `wide-rename` by **37%** (18 → 13 requests across the 4-run wide pair, 86k → 58k tokens) with 38/38 pass on the full live suite.
- **Revisit when:** If a model begins emitting runaway duplicate calls in one reply, tune `MAX_BATCH` rather than re-adding a low prompt cap.

### SIM-004 — Partial-failure batch isolation, batched diagnostics, `replace_all`, and `search(context_lines)` (2026-11-24)
- **Scope:** Universal guardrail + Cost / quota tuning
- **Lane:** Both
- **Status:** Kept
- **Failure mode:** One missed edit in a multi-file batch aborted all remaining independent file edits; per-edit diagnostic waits added latency and false errors mid-refactor; renames required many `edit_file` calls; searches without surrounding lines required follow-up `read_file` round trips.
- **Change & rationale:**
  - `src/engine.js` (`_batch`): Track `failedFiles`; a failed `edit_file`/`write_file` skips later changes to that same file and any `move_item`/`remove_item`, while independent files' edits and reads continue. A user decline or failed move/remove still stops the rest.
  - `src/tools.js` (`settleEdits`): Check diagnostics once together after all edits/writes in a reply finish.
  - `src/tools.js` / `src/prompt.js`: Added exact-match `replace_all` on `edit_file` and `context_lines` (1–5) on `search`.
- **Predicted vs. measured:** With an injected edit miss (`--miss`), pass rate improved from **14/16 → 16/16** at **~20% fewer tokens** on Tool lane. `replace_all` cut requests roughly in half on an 8-file rename.
- **Revisit when:** Universal; keep unless tool semantics fundamentally change.

### SIM-005 — Leaving out earlier turns' long `write_file`/`edit_file` arguments (`SHORTEN_EARLIER_CALLS`) (2026-11-26)
- **Scope:** Model-specific workaround (reverted)
- **Lane:** Tool (open audit on Assist `carryPieces`)
- **Status:** Reverted (`SHORTEN_EARLIER_CALLS = false`)
- **Failure mode:** To save tokens on multi-turn chats, earlier tasks' `write_file`/`edit_file` calls were sent with long `content`/`old_text`/`new_text` deleted (with `TEXTS.argumentsLeftOut` on the tool result). Some models copied the shape of their own earlier tool calls and sent new `write_file` calls with no `content`, failing and burning round trips.
- **Change & rationale:** Set `SHORTEN_EARLIER_CALLS = false` in `src/engine.js`; rely on compaction to bound long chats instead. Kept `standInArgument()` safety guard in `src/engine.js` so legacy stand-in strings can never be written into files.
- **Predicted vs. measured:** On `big-writes` (4 runs each): shortened = **0/4 pass** (8.5 req, ~33k input tokens); sent whole = **4/4 pass** (6 req, ~25k input tokens).
- **Revisit when:** Resolved on Assist lane too in `SIM-010` (`src/assist.js` no longer calls `shortCall()` in `carryPieces`).

### SIM-006 — Assist-lane promised-action nudge and partial-cut recovery (2026-11-23, 2026-11-26)
- **Scope:** Model-specific workaround / Assist-lane reliability
- **Lane:** Assist
- **Status:** Kept
- **Failure mode:** Assist models occasionally ended a turn with a short narration of their next action ("I'll inspect X first.") and no ` ```tool ` block, terminating the turn prematurely. Dropped streams also left partial replies needing manual Resume.
- **Change & rationale:** Added `promisesAction()` in `src/assist.js` + one-shot `ASSIST.promised` nudge per turn in `src/engine.js`, and automatic once-per-cut carry-on (`partwayStep` / `cutOffPartway`) that runs complete requests and reports incomplete trailing requests.
- **Predicted vs. measured:** Eliminated silent stalls on Assist models without adding false nudges on normal answers (`0` nudges needed on newer Assist models in 36-scenario runs, while still protecting older/flakier models and stream cuts).
- **Revisit when:** Keep `partwayStep` (network safety); `promisesAction` is cheap and low-risk as long as its false-positive guards (`?`, code fences, `DONE_WORDS`, `OFFER`) remain strict.

### SIM-007 — Deduplicated Tool preamble and conditional `search.docs` schema (2026-11-26)
- **Scope:** Cost / quota tuning
- **Lane:** Both
- **Status:** Kept
- **Failure mode:** System rules and tool descriptions made up over half of prompt tokens on short tasks, repeating tool lists and path rules across every parameter.
- **Change & rationale:** Removed the duplicate tool list from `RULES`, stated path resolution once in `systemPrompt`, and omitted `search.docs` from `toolDefinitions` when no docs folders are configured (`src/prompt.js`).
- **Predicted vs. measured:** **~350 fewer tokens per request** (~1,400 chars on Tool, ~1,000 chars on Assist); **~8% fewer tokens** across the live suite with unchanged pass rate.
- **Revisit when:** Further schema trimming (for example omitting `changes` outside git repositories, and tightening remaining prose) is still a candidate for targeted A/B testing.

### SIM-008 — `TEXTS.groupChanges` cue after reading 3+ files (2026-11-26)
- **Scope:** Model-specific workaround
- **Lane:** Tool
- **Status:** Marginal / Re-evaluate
- **Failure mode:** Some models batched reads across several files, then applied independent edits one per reply instead of batching them.
- **Change & rationale:** Appended `TEXTS.groupChanges` once per task after a read-only reply that read `>= 3` distinct files (`src/engine.js` `_groupCue`).
- **Predicted vs. measured:** A/B (`cue-on` vs `cue-off`, 16 runs each on a newer thinking model): both **16/16 pass**; **267k tokens / 55 req** with cue vs. **274k tokens / 57 req** without (~2.5% difference, within run-to-run variance).
- **Revisit when:** Re-test or simplify if further prompt tuning makes batching consistent without injecting mid-task cues.

### SIM-009 — `solder.effort` default sends `"low"` instead of omitting `reasoning_effort` (2026-11-29)
- **Scope:** Cost / quota tuning + UI truthfulness bug
- **Lane:** Tool
- **Status:** Kept
- **Failure mode:** `solder.effort` defaulted to `"default"`, which omitted `reasoning_effort` on the wire—based on an earlier assumption that omitting it behaved like `"low"`—while the composer UI displayed `"default"` as **Low** (`media/panel.js`). On newer thinking models, omitting `reasoning_effort` triggers dynamic/high thinking, silently burning output/thinking tokens (which often carry a higher quota weight than input).
- **Change & rationale:** Made `"low"` the default for `solder.effort`, narrowed the choices to `low` / `medium` / `high`, and mapped any legacy `"default"` value (saved settings or existing org policy) to `"low"` so `reasoning_effort: "low"` is explicitly sent (`src/engine.js`, `src/panel.js`, `src/settings.js`, `src/policy.js`, `media/panel.js`, `package.json`, `policy/`).
- **Predicted vs. measured:** Measured across 9 diverse live scenarios on a thinking model (all 100% pass):
  - explicit `low`: **187.3k tokens / 38.3 req** (108/108 pass on full suite at `low`)
  - `medium`: **237.8k tokens / 43.0 req** (+27%)
  - `default` (omitted): **287.4k tokens / 43.0 req** (**+53% vs `low`**; e.g., `walkthrough` 119.7k vs 55.2k, `skill-plan` 47.6k vs 25.1k)
  - `high`: **293.3k tokens / 49.0 req** (+57%)
- **Revisit when:** If a future model/endpoint rejects `reasoning_effort: "low"` or adds a cheaper usable tier (such as `minimal`), test before changing the default.

### SIM-010 — Remove `shortCall()` from Assist carry-over (2026-11-29)
- **Scope:** Model-specific workaround / cross-lane consistency
- **Lane:** Assist
- **Status:** Kept
- **Failure mode:** `SIM-005` proved that stripping `content`/`old_text`/`new_text` from earlier `write_file`/`edit_file` calls caused models to mimic the stripped shape and emit `write_file` without `content` (`0/4` vs `4/4`). Tool lane had disabled `SHORTEN_EARLIER_CALLS`, but `src/assist.js` (`carryPieces`) still ran `shortCall()` when shortening over-budget carry-overs, emitting incomplete ` ```tool ` blocks into the transcript.
- **Change & rationale:** Stopped calling `shortCall()` in `carryPieces` (`src/assist.js`). Earlier long tool *results* (`> 2,000` chars) still shorten to stand-ins (`TEXTS.stub`), and if a carry-over is still past `assistCarryTokens`, oldest whole turns drop cleanly instead of presenting malformed tool blocks.
- **Predicted vs. measured:** Eliminates call-shape mimicry in Assist carry-overs while keeping result-shortening savings intact; verified by unit tests in `test/assist-step2.test.js`.
- **Revisit when:** Never reintroduce stripped ` ```tool ` blocks; if earlier write sizes ever matter in carry-over, replace the block with plain prose outside any tool fence and live-test on `big-writes`.

### SIM-011 — Two-way cross-lane handoff and free-target summarisation (2026-11-29)
- **Scope:** Cost / quota tuning + latency ergonomics
- **Lane:** Both
- **Status:** Kept
- **Failure mode:** Switching lanes had two hidden penalties:
  1. **Assist → Tool:** Assist chats are never auto-trimmed, so moving a long Assist exploration chat to a billed Tool model dumped the entire raw history into every subsequent Tool step.
  2. **Tool → cold Assist:** Switching a medium-to-large chat (30k–190k tokens) into an un-warmed Assist session fell below the 200k `assistCarryTokens` warning threshold, silently sending a huge cold carry-over that triggered long session-bootstrap latency. Also, when a Tool allowance hit 0 and the user chose **Summarise, then switch** to an Assist model whose id didn't match `assistTwin`, compaction fell back to the exhausted Tool model.
- **Change & rationale:** Added `carryEstimate` (`src/assist.js`), `switchAdvice()` and optional `options.summariser` on `compactNow()` (`src/engine.js`), and wired all three switch advisories (`overflow`, `assist-to-tool` at `>= 15k` uncompacted tokens, `cold-assist` at `>= 30k` un-warmed carry-over tokens) into `confirmSwitch()` (`src/panel.js`). When switching to an Assist model, `compactNow` tries the target Assist model (unbilled) first.
- **Predicted vs. measured:** Small chats and live-session switches stay zero-prompt; large Assist → Tool switches condense free on the Assist model before billing Tool tokens, and large cold Assist switches condense before bootstrapping. Verified via unit tests (`test/assist-engine.test.js`, `test/engine.test.js`) and real VS Code checks (`check/hardening.js`).
- **Revisit when:** Tune `ASSIST_TO_TOOL_TOKENS` (15k) and `COLD_SESSION_TOKENS` (30k) based on real-world cold-start timings or if a gateway begins discounting cached prompt prefixes.

### SIM-012 — Assist-lane truthful first-person invariant, chatter suppression, and batching nudge (2026-11-29)
- **Scope:** Universal guardrail (voice) + latency tuning
- **Lane:** Assist
- **Status:** Kept
- **Failure mode:**
  1. **Critical invariant:** Assist backends with a hidden alignment prompt and no system-prompt channel interpret standard imperative system-prompt framing (`"You are..."`, `"[SYSTEM]"`, command lists) as prompt injection and refuse to cooperate. All Assist instructions must remain truthful, conversational first-person prose ("I'm using Solder, a small VS Code extension of mine…").
  2. In 36-scenario Assist runs on a current model, **61 of 137** replies included unnecessary prose narration before ` ```tool ` blocks, and Assist made more sequential calls than Tool (173 vs 140). Behind gateways with per-round-trip inspection latency, every extra turn adds several seconds of wall-clock wait.
- **Change & rationale:** In `src/prompt.js` (`ASSIST_HOW`), kept the exact truthful first-person voice and added two natural explanations: (a) "My extension already shows me each step as it runs, so you don't need to write a note before a tool block unless you're asking me something or flagging a surprise", and (b) "When you already know several files or names you need to look at, send them all in one reply (each in its own tool block) rather than one reply at a time—each round trip takes a few seconds." Also noted not to re-run `problems` or `changes` after a clean edit.
- **Predicted vs. measured:** Static Assist setup shrank **5,809 → 5,434 chars** (-375 chars / -6.5% with git, **5,809 → 5,263 chars** / -9.4% without git) thanks to tighter shared `TOOLS` descriptions. Measured on a 12-run live Assist A/B (`five-files`, `feature`, `miss-second`, `ps-big`, `wide-rename`, `multi-file-feature` × 2): **12/12 → 12/12 pass**, pre-tool chatter dropped **27 → 0 (-100%)**, total tokens dropped **120,485 → 112,211 (-6.9%)**, tool calls **137 → 134 (-2.2%)**, wall time **-7.4%**, with **0** repairs, **0** nudges, and **0** refusals.
- **Revisit when:** Confirm zero refusals behind stateful alignment-prompted gateways during daily use.

### SIM-013 — Tool preamble/schema compression, conditional `changes`, explicit post-edit confirmation, and stale-edit recovery wording (2026-11-29)
- **Scope:** Cost / quota tuning + Universal guardrail
- **Lane:** Tool (tool descriptions & post-edit confirmation shared with Assist)
- **Status:** Kept
- **Failure mode:**
  1. Static `systemPrompt` + `toolDefinitions` consumed 43–77% of prompt tokens on short tasks, and included `changes` even outside git repositories.
  2. Clean edits returned no explicit diagnostics confirmation (`Edited X: ...`), prompting models to spend extra full-context round trips calling `problems(path)` or `changes()`.
  3. On stale-file `edit_file` misses, models sometimes re-read the file despite receiving the current lines in the error, or dropped concurrent edits when retrying.
- **Change & rationale:**
  - `src/prompt.js`: Tightened `RULES` and `TOOLS` descriptions while keeping all invariants intact; added `hasGit` filtering to `toolDefinitions()` and `assistSetup()`; added `RESULTS.noNewProblems` (`" No new problems."`); tightened `RESULTS.notFound` to advise retrying directly without re-reading while preserving existing changes/comments.
  - `src/tools.js` / `src/panel.js` / `src/engine.js`: Added cached `hasGit()` (30s TTL so UI redraws never touch network shares); `errorsAfter()` appends `RESULTS.noNewProblems` only when VS Code's diagnostics actually ran cleanly on that file/language.
  - `live/scenarios.js`: Added 3 harder anti-saturation scenarios (`large-nav`, `multi-file-feature`, `stale-preserve`).
- **Predicted vs. measured:** Static per-request Tool preamble + schemas (with `docs` arg enabled) shrank **8,105 → 6,936 chars** (**-14.4%**, ~292 est tokens/req saved) in git repos, and **8,105 → 6,630 chars** (**-18.2%**, ~369 est tokens/req saved) outside git repos. Measured on a 12-run live Tool A/B (`five-files`, `feature`, `wide-rename`, `large-nav`, `multi-file-feature`, `stale-preserve` × 2, `effort: low`): **12/12 → 12/12 pass**, prompt tokens **132,018 → 113,128 (-14.3%)**, total tokens **146,273 → 126,379 (-13.6%)**, output tokens **9,299 → 8,947 (-3.8%)**, every scenario improved (-10.6% to -20.6%), with **0** rereads and **0** unforced edit failures.
- **Revisit when:** Re-benchmark if new tools are added or tool descriptions grow.

### SIM-014 — Phase 4 reliability, clean-edit truthfulness, Assist parser hardening, and compaction/UI race fixes (2026-11-29)
- **Scope:** Universal guardrail + reliability
- **Lane:** Both
- **Status:** Kept
- **Failure mode:**
  1. **Clean-edit confirmation gap & overflow truthfulness (`src/tools.js`):** In clean JS/TS/JSON/CSS workspaces where no diagnostic had fired yet, `this._diagnosed` was empty and `heard` was false, so `SIM-013`'s `" No new problems."` didn't trigger until an error occurred once; conversely, files past `MAX_CHECK_TABS` (8) skipped opening a background tab yet falsely claimed `" No new problems."`. Also `problemKeys` used a `Set`, masking a newly introduced duplicate of a pre-existing error.
  2. **Assist parser & salvage edge cases (`src/assist.js`):** `CLOSING_FENCE` lacked `\r?` (breaking CRLF multi-block replies), over-eager fence scanning swallowed subsequent blocks when one closing fence was omitted, consecutive JSON objects in one block or trailing bare JSON dropped calls silently, and `salvage()` matched unquoted JS `path:` inside `"content"` (risking corrupting a wrong file).
  3. **Compaction & `meta.keep` stubbing (`src/engine.js`, `src/assist.js`, `src/lanes.js`):** Forced `compactNow()` ran `trim()` before building the transcript (mutating Assist chats and hiding result snippets behind `(summary)`); `trim()`/`carryPieces()` tested total `content.length` including `meta.keep`, stubbing short skill-read headers right above the kept skill; `probeTools()` omitted `effort: "low"`; `_loop()` called `host.systemPrompt()` twice per Tool step.
  4. **Status, image, store & Settings races (`media/panel.js`, `src/panel.js`, `src/gateway.js`, `src/images.js`, `src/store.js`, `src/settings.js`):** Inverted `!state.status.includes("…")` hid `"Thinking hard on High effort…"` and overwrote `"Writing … so far"` progress; `drafting` updates reset the elapsed timer; paperclip images up to 8 MB raw exceeded `GatewayClient`'s 8 MiB JSON body limit after base64 expansion; `store.js` lacked Windows `EPERM`/`EBUSY` rename retries and same-session Assist conflict invalidation; `panel.js` hammered `GET /models` on every `solder.*` setting change and allowed `undo()` while `engine.busy`; `settings.js` polled SQLite/skills while hidden.
- **Change & rationale:** Fixed each root cause cleanly with zero prompt-text changes (`PINNED` and `ASSIST_PINNED` unchanged).
- **Predicted vs. measured:** Verified by new unit tests (`test/tools-step1.test.js`, `test/assist.test.js`, `test/engine.test.js`, `test/lanes.test.js`, `test/store.test.js`) and real VS Code checks (`check/run.js`: `edits`, `problems`, `hardening`, `fixes`).
- **Revisit when:** Re-check `MAX_IMAGE_BYTES` (4.5 MB raw / 5 MB combined) if `GatewayClient.maxResponseBytes` is raised or paperclip images get client-side `<canvas>` resizing.

### SIM-015 — Docs SQLite multi-window safety, indexed queries, batch resilience, and Office extraction fixes (2026-11-29)
- **Scope:** Universal guardrail + quota protection + performance
- **Lane:** Both (shared docs index & 1×-input embeddings against the daily allowance)
- **Status:** Kept
- **Failure mode:**
  1. `DocsIndex._open()` enabled WAL with `busy_timeout = 0` and wiped `docs.sqlite` + `-wal` + `-shm` on *any* catch error (including transient `SQLITE_BUSY` across multiple VS Code windows), risking destruction of the paid vector cache.
  2. With no cross-window embedding lease and non-reloading `EmbedBudget`, two windows double-embedded the same passages and clobbered daily spend.
  3. `vectorCount()` and `_embedMissing()` scanned the FTS5 `sections` virtual table instead of the indexed `owners` table; `nearest()` used `.all()` instead of `.iterate()` (2× peak RAM on 3,072-dim vectors); post-embed `_share()` re-hashed the full DB twice; fixed 32-row batches had no char cap and deadlocked permanently on a single HTTP 400 passage.
  4. `searchDocs()` re-triggered `refreshDocs()` on every search even when embedding was held/waiting/paused/errored, didn't cache query vectors, and stalled on doomed 429 query embeddings after exhausting the daily allowance; `embed()` dropped returned `credits`.
  5. Office extraction dropped paragraph text after Word textboxes (`elements()` wasn't depth-aware), shifted sparse Excel columns left, kept CJK `<rPh>` phonetic runs, and skipped PowerPoint speaker notes.
- **Change & rationale:**
  - **Preserved empirically calibrated RAG invariants:** kept the `0.58` similarity floor, bare query embedding, and `passageText()` format completely unchanged so calibrated precision and existing team shared-cache hashes stay 100% intact.
  - Added `PRAGMA busy_timeout = 5000`, `files_root` index, corruption-only DB reset, PID+mtime `embed.lock` lease, cross-window `EmbedBudget` disk sync + `.${process.pid}.tmp` writes, `owners`-index queries, `.iterate()` vector loading, targeted post-embed `_share()`, `EMBED_BATCH_CHARS` (24k) + HTTP 400 batch bisection, busy-Tool pause hook, 64-entry query-vector LRU + exhausted short-circuit, `searchDocs` rescan guard, and Word/Excel/PowerPoint/surrogate/noise-file fixes.
- **Predicted vs. measured:** Verified via new unit tests in `test/docs-fixes.test.js` (multi-window `EmbedBudget`, `embed.lock` lease + stale recovery, HTTP 400 poison-pill bisection, Word/Excel/PowerPoint/surrogate/noise skip) plus full `node --test` and real VS Code checks.
- **Revisit when:** If a new embeddings model is adopted, re-calibrate `MEANING_FLOOR` against real queries before altering ranking/fusion logic.

### SIM-016 — Tool & outline round-trip savers (`edit_file`, `search`, `symbols`, `find_files`, `read_file`, `changes`, `problems`, `move_item`, `outline`, `skills`) (2026-11-29)
- **Scope:** Universal guardrail + round-trip reduction + parser reliability
- **Lane:** Both (reduces wasted tool round-trips, oversized outputs, and false misses across both lanes)
- **Status:** Kept
- **Failure mode:**
  1. **`edit_file` recovery (`src/tools.js`):** Equal-weight voting in `notFound()` let repeated boilerplate lines (`}`) tie unique lines and return empty context; a 1-line concurrent insert split matches across two adjacent offsets (`delta = 1`) and triggered a tie; slight 1-line misses (e.g. an added inline comment) returned 0 votes; `withoutLineNumbers()` rejected numbered pastes whose blank lines lacked a trailing tab; `aroundPlaces()` capped at 3 lines of context; `retabbedMatch()` let odd-indented JSDoc `*` lines break 4-space detection.
  2. **`symbols`, `search`, `find_files`, `problems` (`src/tools.js`):** `references()` only deduplicated the first 100 LSP hits and split Windows `C:` paths on `:`, letting LSP hits leak into `alsoText` alongside `.md`/`.txt` noise; `wordMatches()` only searched `base()` (missing multi-root folders) and `textFallback()` ran ripgrep twice and missed case-insensitive PowerShell/ST/SQL/batch definitions; `search()` failed when `args.glob` repeated `args.path`, kept `rg` running after hitting the 2 MB cap, emitted contradictory double cap notes when `context_lines` was set, omitted unshown file names on cap, and had no abort/timeout/per-file cap in `searchInJs`; `find_files()` ran a fruitless `findFiles` + sync `walkFiles` on plain folder names (`src`) and failed on `"."`; workspace-wide `problems()` included non-`file:` URIs and could hide errors behind 100 warnings; `closeTab()` could close a tab the user activated while waiting.
  3. **Folder rules, outlines, `read_file`, `changes`, `move_item` (`src/tools.js`):** Reading a subfolder's `AGENTS.md` duplicated it into `keep`; `withFolderRules()` didn't honor abort or stop at `MAX_RULES_A_RESULT`, and `namedPaths()` missed outline headers; `outlineEntries()` listed local vars inside arrow-function `Constant`/`Variable` symbols and dropped `describe()`/`test()` callbacks; `read_file`/`symbols` ran `findFiles` twice on missing paths and repeated long-line prose on every long line; `changes()` ran independent git calls sequentially and hid truncated file names; `move_item` matched raw substrings (`wrapper` for `app.js`).
  4. **Parsers & skill loading (`src/outline.js`, `src/skills.js`):** PowerShell `bodyAfter()` broke on comments or `[ValidateScript({ ... })]` braces before `{`; ST/SCL missed `VAR PRIVATE`/`PROTECTED` and `/* ... */`/`"..."` in `later`; XML rejected non-ASCII tags and `x:Name`; Python treated `# C:\temp\` as line continuation; SQL captured `IF` in `CREATE TABLE IF NOT EXISTS`; `skills.js` rejected YAML `#` comments, lacked UTF-16 BE decoding, and re-read every skill file synchronously on every step.
- **Change & rationale:** Fixed each root cause cleanly inside `src/tools.js`, `src/outline.js`, and `src/skills.js` with zero `src/prompt.js` changes (`PINNED` and `ASSIST_PINNED` unchanged).
- **Predicted vs. measured:** Verified by new targeted unit tests across `test/tools.test.js`, `test/tools-step1.test.js`, `test/outline.test.js`, and `test/skills.test.js`, full `node --test`, leak check, and real VS Code checks (`check/run.js edits problems`).
- **Revisit when:** Re-check `outlineEntries()` callback rules if a language server changes how test suites or arrow functions are reported in `DocumentSymbol`.

### SIM-017 — Uncached Tool trimming, earlier-turn `extra_content` stripping, mid-turn Assist → Tool folding, and Assist soft-threshold carry-over (2026-11-29)
- **Scope:** Universal quota & cold-start optimization + protocol safety
- **Lane:** Both (uncached Tool input/output quota + Assist cold-start carry-over & 502 recovery latency)
- **Status:** Kept
- **Failure mode:**
  1. **Uncached Tool-lane bloat (`src/engine.js`):** `KEEP_RESULTS_TOKENS = 30_000` + `TRIM_SLACK_TOKENS = 10_000` (sized for discounted prompt caching) carried up to 40k tokens of *earlier completed turns'* raw file dumps into every step of later turns, while `STUB_MIN_CHARS = 2_000` left medium earlier results unstubbed. `supersedeReads()` was limited to the current task, skipped results with `meta.keep` even though `resultText()` preserves `keep`, missed path aliases/`onlyOfName` redirects, and ignored repeated `changes()`, `symbols` outlines, and resolved `edit_file` error dumps.
  2. **Thought-signature (`extra_content`) cost & mid-turn HTTP 400 (`src/engine.js`):** Live probe on a strict thinking-signature OpenAI-compatible endpoint confirmed two protocol facts: (a) completed earlier turns' `extra_content` is billed as prompt tokens on every subsequent turn (+53 prompt tokens per small call) yet isn't required once a turn finishes, and (b) replaying a signature-less Assist-lane `tool_calls` message inside an *unclosed current turn* (mid-turn Assist → Tool switch/Resume) triggers HTTP 400.
  3. **Implicit thinking-token telemetry (`src/engine.js`):** Endpoints that include thinking tokens in `total_tokens` without populating `completion_tokens_details.reasoning_tokens` left `usage.thinking` at `0` and caused `tokenReport()` to misattribute them as `"from before this was recorded"`. Also `sizeOf()` counted earlier-turn images at `IMAGE_TOKENS` instead of `IMAGE_TOKENS_LOW`.
  4. **Assist cold-start carry-overs, 502 retries, batching, & compaction (`src/assist.js`, `src/engine.js`, `src/gateway.js`, `src/panel.js`):** `carryFit()` didn't shorten earlier turns' raw reads until the 200k-token hard cap, producing ~100k-token cold-start payloads on 502 recovery or lane switches; dead Assist sessions retried 502 twice (in both `gateway.js` and `_patient()`) before carrying over; `MAX_BATCH_RESULT_CHARS = 90_000` (69k at 1.3 code ratio) split batched reads across extra round trips; `panel.js` `assistTwinOf` lacked `bestModel()` fallback; compaction transcripts lacked hard caps and retried timed-out free Assist candidates twice.
- **Change & rationale:**
  - `src/engine.js`: Tuned uncached trimming to `KEEP_RESULTS_TOKENS = 12_000`, `TRIM_SLACK_TOKENS = 2_000`, `STUB_MIN_CHARS = 1_200` (keeping full in-task `IN_TASK_CEILING = 2` protection untouched); expanded `supersedeReads()` across turns, preserving `meta.keep`, resolving aliases/`onlyOfName`, and covering `changes`, `symbols` outlines, and resolved failed `edit_file` dumps; stripped `extra_content` from completed earlier turns (`< taskStart`) while preserving it in the active turn; folded unclosed mid-turn Assist calls (`meta.lane === "assist"`, `>= taskStart`) into plain assistant/user text in `outbound()` (universal across all OpenAI-compatible gateways, zero provider-specific fields); added implicit thinking-token inference and `IMAGE_TOKENS_LOW` in `sizeOf()`.
  - `src/assist.js`, `src/gateway.js`, `src/engine.js`, `src/panel.js`: Added `CARRY_SOFT_CHARS = 80_000` (~20k tokens) soft shortening in `carryFit()` (shortens earlier turns' raw results first without dropping turns or current-task reads); added `fastFail502` on idle (`>= 12h`) or small (`< 15k` tok) Assist sessions (skipping retries in both `gateway.js` and `_patient()`); raised batch caps to `110_000` Tool / `240_000` Assist and guarded `startAhead` on `signal.aborted`; added `bestModel()` Assist fallback in `panel.js` `assistTwinOf`, capped compaction transcripts (`160k` Assist / `320k` Tool), and skipped uncertain retries on free Assist compaction candidates.
- **Predicted vs. measured:** Live controlled A/B (`5b9cb33` baseline vs Phase 7, `effort: low`, `long-session` × 2 + `stale-preserve` × 2):
  - **Tool lane `long-session`:** **2/2 → 2/2 pass**, mean total tokens **540,150 → 279,501 (-48.3%)**, prompt tokens **536,299 → 276,622 (-48.4%)**, output tokens **2,046 → 902 (-55.9%)**, wall time **1.35m → 1.20m (-11%)**, **0** edit failures, **0** rereads; `stale-preserve` held **2/2 → 2/2**; implicit thinking telemetry captured **344–848** thinking tokens/run cleanly.
  - **Assist lane `long-session` (stateless carry-over every turn):** **2/2 pass**, mean total tokens **952,699 → 281,439 (-70.5% vs completed baseline)**, Turn 6 peak cold-start carry-over payload **97,032 → 13,293 prompt tokens (-86.3%)**, **0** edit failures, **0** repairs/chatter.
- **Revisit when:** If the gateway enables discounted billing for cached Tool-lane prompt tokens (e.g. >= 50–75% discount), re-evaluate raising `TRIM_SLACK_TOKENS` and re-benchmarking `long-session` for net cost vs prefix-cache stability.

### SIM-018 — Dual-lane UX polish and dead-code cleanup (2026-11-29)
- **Scope:** Webview dual-lane ergonomics + dead-code removal + Assist promise-detector tightening
- **Lane:** Both
- **Status:** Kept
- **Failure mode:**
  1. **Dual-lane visibility & ergonomics (`media/panel.html`, `media/panel.js`, `media/panel.css`, `src/lanes.js`, `src/panel.js`):** Narrow sidebars truncated `" · Assist"` inside `#model-name`; `#model-menu` mixed Tool and Assist models in one flat list; switching lanes required manually picking from the model menu with no inverse `toolTwin()`; switching between Tool and Assist mid-chat displayed `"in context"` twice in the footer (once on each lane's span); compaction dividers didn't expose `chat.compaction.summary` for inspection; word fade-in (`reveal.timer`) deferred incoming approval cards and errors by ~500–900 ms.
  2. **Dead code & parser false positives (`src/engine.js`, `src/assist.js`, `src/tools.js`, `live/run.js`, `media/panel.css`):** `SHORTEN_EARLIER_CALLS = false` (`SIM-005`/`SIM-010`) left unreachable branches in `outbound()`, `breakdown()`, `sizeOf()`, and zero-caller `shortCall`/`LONG_ARGUMENT_CHARS`/`LONG_ARGUMENTS` in `src/assist.js`; `compactCount()` in `src/tools.js`, `.features` CSS rules in `media/panel.css`, duplicate `.projects .pskill > summary`, and `planned`/`planLeft` telemetry in `live/run.js` were unused; `promisesAction()` could false-trigger on conditional waiting phrasing (`"when you're ready"`, `"once you"`, `"just say"`).
- **Change & rationale:**
  - Moved `Assist` into a non-shrinking `#model-tag` badge sibling outside `#model-name`; grouped `#model-menu` into `Tool models` and `Assist models · free` headers (when both lanes exist, `role="presentation"` so arrow-key nav skips headers); added `toolTwin()` in `src/lanes.js`, unified `laneTarget()` in `src/panel.js`, and added `/assist` and `/tool` slash commands routed through `confirmSwitch()`; gated footer `"in context"` to the active lane only; passed `chat.compaction.summary` onto compaction dividers and rendered them as expandable `<details class="note-fold">` blocks with persistent open state; flushed `reveal.timer` immediately when an approval card or error arrives.
  - Deleted `SHORTEN_EARLIER_CALLS` / `shortCall` / `LONG_ARGUMENT_CHARS` / `LONG_ARGUMENTS`, `compactCount()`, dead `.features` CSS, duplicate `.pskill > summary`, and dead `plan` telemetry in `live/run.js`; removed duplicate `this.settings()` call in `panel.post()`; extended `OFFER` in `promisesAction()`. Kept `src/prompt.js` untouched (`PINNED` and `ASSIST_PINNED` unchanged) and preserved pre-`0.2.18` saved-chat guards (`plan` filter, `standInArgument`).
- **Predicted vs. measured:** Verified by new unit tests in `test/lanes.test.js`, `test/assist-step1.test.js`, and `test/webview.test.js`, real VS Code integration checks (`check/skills.js`), `node --check`, full `node --test`, and leak checks.
- **Revisit when:** If additional lanes or model tiers are introduced, revisit `#model-menu` grouping and `/assist`/`/tool` target ranking.

### SIM-019 — Pre-merge audit fixes: unclosed turns, multimodal folding, parser fence bounds, embedding pause, and compaction toggle sync (2026-12-01)
- **Scope:** Protocol safety + parser edge cases + UI/docs polish
- **Lane:** Both
- **Status:** Kept
- **Failure mode:**
  1. **Unclosed earlier turns, multimodal `pushUser`, orphan `tool_calls`, and `supersedeReads` accuracy (`src/engine.js`):** When a Tool or Assist turn stopped mid-loop (Stop, declined approval, step limit, or error) without a closing plain `assistant` reply and the user typed a new message, `taskStart(chat)` advanced even though the earlier tool call was never closed — causing `outbound()` to strip `extra_content` on unclosed Tool calls or leave unclosed Assist `tool_calls` unfolded. Folding an unclosed Assist turn immediately before a multimodal `Array` user message (with attached images) also emitted two consecutive `role: "user"` messages. Crashed/partial chats with orphaned `tool_calls` had no `answered` guard. Finally, `supersedeReads()` did not skip `undone: true` writes/edits and marked resolved failed `edit_file` dumps with `superseded` (`TEXTS.superseded`) instead of a plain stub (`TEXTS.stub`).
  2. **Assist parser trailing prose after fenced/unfenced requests (`src/assist.js`):** `findRequests()` passed the full remainder of the reply to `attempt()`, so trailing bracketed/braced prose like `[Note: ...]` or `{example}` outside a closing `` ``` `` fence could trigger a false broken-JSON repair.
  3. **Docs embedding pause on Assist runs (`src/panel.js`):** `pauseEmbedding` checked `this.onAssistModel()` against the currently viewed `this.chat` instead of `this.runChat`, so switching tabs while a Tool run was active on another chat could unpause background embedding (and vice versa).
  4. **Compaction divider scroll jump (`media/panel.js`):** Toggling an expandable compaction `<details class="note-fold">` didn't update `shownParts[idx]`, so the next `state` tick saw a string mismatch and replaced the DOM node.
- **Change & rationale:**
  - `src/engine.js`: Added `isClosedCallTurn(sliced, offset)` so `extra_content` is stripped only when `earlier && closed` (matched in `breakdown()`) and Assist `tool_calls` fold whenever `!closed`; upgraded `pushUser()` to merge all `string`/`Array` combinations without consecutive `user` messages; filtered orphaned `tool_calls` against `answered` tool result IDs; skipped `undone` messages in `supersedeReads()`, stubbed resolved failed edits with plain `meta.stub` (and treated `failed && stub` as replaced in `transcriptOf()`).
  - `src/assist.js`: Gated follow-on blocks in `balancedSequence()` and trailing-fragment salvage/error detection in `attempt()` on `TOOLISH.test(...)` so trailing bracketed/braced prose after fenced or unfenced requests isn't misclassified as broken JSON while preserving `salvage()`'s `nextRequestAt()` guard across blocks.
  - `src/panel.js` & `media/panel.js`: Scoped `pauseEmbedding` to `this.onAssistModel(this.runChat ?? this.chat)` and synced `shownParts[idx]` on `<details>` toggle.
- **Predicted vs. measured:** Verified by new unit tests in `test/engine.test.js` and `test/assist.test.js`, full `node --test`, leak scan, `node --check`, and targeted real VS Code checks.
- **Revisit when:** Re-verify `outbound()` message folding if a future gateway introduces new multimodal content block types beyond `text` and `image_url`.

### SIM-020 — Live `cache_discount` adaptive Tool trimming and Assist `tool_code` call-syntax fallback (2026-12-02)
- **Scope:** Adaptive cost optimization + Assist parser resilience (zero `src/prompt.js` changes)
- **Lane:** Both (`CacheDiscount` + adaptive `trim()` on Tool; `tool_code` fallback on Assist)
- **Status:** Kept
- **Failure mode:**
  1. **Static Tool trimming across gateways (`src/gateway.js`, `src/engine.js`, `src/panel.js`):** `SIM-017` tuned earlier-turn trimming (`12k / 2k`) for uncached gateways where cached prompt tokens cost full price, leaving gateways that *do* discount cached prompt tokens without wider prefix-cache retention.
  2. **Gemini `tool_code` format slips on Assist (`src/assist.js`):** Assist models occasionally emit Python-style `read_file(path="...")` or `print(default_api.read_file(...))` inside `tool_code` (or `default_api.*` inside `python`) blocks, costing a wasted repair turn.
- **Change & rationale:**
  - `src/gateway.js`: Parsed generic `x-ratelimit-used-<bucket>` / `x-ratelimit-<bucket>-used` headers into `allowanceOf(headers)` as `credits.used`.
  - `src/engine.js` & `src/panel.js`: Added pure `CacheDiscount` tracker (single-reply check when `credits.used` is sent, streamed stretch check across requests using pre-request allowance headers, plus a concurrent-client guard when `spent > stretchTokens * 1.15`), persisted per gateway in `globalState` and logged on changes; `trim()` widens automatically to `30k / 10k` when `cacheDiscount === "on"` and keeps `12k / 2k` otherwise.
  - `src/assist.js`: Added hand-written recursive-descent `callSyntaxSequence()` (no `eval`) as a fallback in `attempt()` / `requestEnd()` for `tool*` blocks and explicit `default_api.<tool>(...)` calls in `python`/`py`/plain blocks (keeping ordinary Python code untouched), and hid streaming `tool_code` blocks in `visibleText()`.
- **Predicted vs. measured:** Verified by unit tests in `test/gateway.test.js`, `test/engine.test.js`, and `test/assist.test.js`, `node --check`, public-repo leak scan, and full `node --test`. `PINNED` and `ASSIST_PINNED` unchanged.
- **Revisit when:** Re-tune `CACHED_KEEP_RESULTS_TOKENS` / `CACHED_TRIM_SLACK_TOKENS` if a future benchmark shows higher net savings at a different cached-prefix slack.

### SIM-021 — Git `base`/`log`/`blame` in `changes`, per-chat scratch folder, Terminal Bridge, and commit-message prompts (2026-12-03)
- **Scope:** Universal capability expansion (IDE feedback loop, git archaeology, throwaway drafting outside git)
- **Lane:** Both (`PINNED` → `29d5a3c5554f944d`, `ASSIST_PINNED` → `c817748f9dc9e2f4`)
- **Status:** Kept (unit + VS Code integration verified; live-model verification pending before final release cut)
- **Failure mode:**
  1. **No branch/history/blame visibility (`src/tools.js`, `src/prompt.js`):** `changes` only diffed the working tree against `HEAD`, leaving PR self-reviews (`main...HEAD`), commit history inspection, and line-level blame unavailable without the user pasting git output manually.
  2. **Throwaway drafts dirtied git (`src/tools.js`, `src/panel.js`, `src/prompt.js`):** Drafting one-off scripts, SQL queries, or analysis notes either polluted `git status` in the workspace or triggered outside-workspace approval cards on every write.
  3. **Manual copy-paste loop after Paste in terminal (`src/terminal.js`, `src/panel.js`, `src/prompt.js`):** Solder had no way to receive output back from VS Code's integrated terminal after the user pressed Enter or hit a failing build/test command.
- **Change & rationale:**
  - Extended `TOOLS.changes` (and `assistSetup`, automatically) with optional `base`, `log` (1–50 commits), and `blame` (`start_line`/`end_line`, capped at 200 lines) on hardened `GIT_SAFE` (`validGitRef` rejects flags and range syntax). Kept total Tool-lane schema well under the 1,450-token cap.
  - Added per-chat scratch folder (`globalStorageUri/scratch/<chatId>/`, configurable via `solder.scratchFolder` + Group Policy `ScratchFolder` for AppLocker setups) appended at the **tail** of `systemPrompt` and `assistSetup` (omitted in read-only mode) so cross-chat prefix caching of static `RULES`, `AGENTS.md`, docs, and skills stays intact.
  - Added `CONTEXT.terminal`, `TERMINAL` (`explain`/`fix`), and `TEXTS.commitMessageSystem`/`commitMessageRequest` in `src/prompt.js` so all model-facing text remains centralized and pinned.
- **Predicted vs. measured:** Schema + prompt overhead is ~75 tokens in `TOOLS.changes` and ~38 tokens at the tail of `systemPrompt` (only when writable). Verified across unit tests (`test/terminal.test.js`, `test/tools-fixes.test.js`, `test/prompt.test.js`, `test/policy.test.js`, `test/admx.test.js`, `test/webview.test.js`) and real VS Code integration checks (`node check/run.js`). Live-model pass/token A/B against real models should be recorded here when tested against the gateway.
- **Revisit when:** After live-model testing on Tool and Assist lanes; trim or tighten `TOOLS.changes` argument descriptions if models mis-specify `base`/`log`/`blame` combinations.

### SIM-022 — Append-only prompt caching mode (`solder.promptCaching`), Group Policy `PromptCaching`, and 225k cached auto-compact default (2026-12-04)
- **Scope:** Cost / quota tuning for gateways with discounted prompt caching (revisits `SIM-002`, `SIM-017`, and `SIM-020`; zero `src/prompt.js` changes)
- **Lane:** Tool (Assist manages its own sessions and is untouched)
- **Status:** Kept
- **Failure mode:** Even after `SIM-020`'s live `CacheDiscount` detector measured discounted cached tokens (`value === "on"`), Solder only widened `trim()` from `12k / 2k` to `30k / 10k` while still mutating earlier messages mid-prefix in five ways: (1) `supersedeReads()` stubbed earlier reads/outlines/`changes`/failed edits mid-task; (2) `trim()` stubbed earlier turns' results past 40k; (3) `outbound()` stripped `extra_content` (`thought_signature`) from earlier turns when a new turn started; (4) `withImages()` downgraded earlier turns' images from `{ url }` to `{ url, detail: "low" }`; and (5) auto-compaction still fired at 100k tokens, discarding a warm prefix cache prematurely. On a gateway discounting cached prompt tokens (~75%+ effective savings observed in real workflows), any mid-prefix mutation forces re-billing the entire suffix at full uncached rate (4×–10×).
- **Change & rationale:**
  - `src/engine.js`: When `settings.cacheDiscount === "on"`, keep the Tool-lane prompt prefix strictly append-only until compaction: skip `trim()` completely, skip `supersedeReads()` in `_batch()`, preserve `extra_content` (`thought_signature`) and original image detail in `outbound()` / `breakdown()` / `sizeOf()` / `tokenReport()`, and prevent `writtenOver` stub wording from flipping across turn boundaries. Added `promptCachingOf()`, `effectiveCacheDiscount()`, `DEFAULT_COMPACT_AT_TOKENS = 100_000`, and `CACHED_COMPACT_AT_TOKENS = 225_000`.
  - `src/config.js`, `src/policy.js`, `src/panel.js`, `src/settings.js`, `media/panel.js`, `package.json`, `policy/Solder.admx`, `policy/en-US/Solder.adml`, `docs/POLICY.md`: Added `solder.promptCaching` (`auto` | `on` | `off`, default `auto`) and matching `PromptCaching` Group Policy / Intune setting plus Settings → Advanced segmented control. When `compactAtTokens` isn't explicitly set by user or policy (`isConfigured("compactAtTokens") === false`), auto-compact defaults to `225,000` while prompt caching is active and `100,000` otherwise (with one-click **Reset to auto** in Settings → Advanced when a custom override is set).
- **Predicted vs. measured:** Verified by unit tests in `test/engine.test.js` (append-only prefix stability across steps and turns: no `trim()`, no `supersedeReads()`, preserved `extra_content` & full-detail images, `promptCachingOf` / `effectiveCacheDiscount`), `test/policy.test.js`, `test/admx.test.js`, and real VS Code checks (`check/policy.js`). Expected real-world impact on discounted gateways: eliminates mid-workflow KV cache busts, lifting effective cache hit rate toward 85–95% on long multi-turn Tool runs.
- **Revisit when:** If a model with a smaller hard context window (e.g. 200k) becomes common in default rotations, consider per-model context ceilings or lowering `CACHED_COMPACT_AT_TOKENS` (users/admins can always override via `solder.compactAtTokens` / `CompactAtTokens`).

### SIM-023 — Cache Phase 1: chat-ID-free `systemPrompt`, per-epoch prefix pinning, warm-prefix Tool compaction, cache-drop telemetry, and cached limits (2026-12-04)
- **Scope:** Prefix-cache integrity, warm compaction fidelity, observability, and cached-mode threshold tuning (`PINNED` → `d017aa905c6f19ab`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`)
- **Lane:** Tool (Assist unchanged except Assist → Tool switch threshold awareness)
- **Status:** Kept
- **Failure mode:**
  1. **Cross-chat & `/fork` cache bust from per-chat `scratchFolder` (`src/prompt.js`, `src/panel.js`):** Embedding `scratch/<chatId>` at the tail of `systemPrompt` made message `[0]` unique per chat and forced `/fork` (which receives a new `chat.id`) to take a 0% KV cache hit on the forked conversation history.
  2. **Mid-chat `systemPrompt` / `tools` drift (`src/engine.js`):** `_loop()` rebuilt `systemPrompt(chat)` from disk/settings on every step. Editing `AGENTS.md`, adding/editing a skill, or changing rules mid-chat mutated message `[0]` and busted the entire 100k–225k KV cache.
  3. **Cold truncated Tool compaction fallback (`src/engine.js`):** When no free Assist twin was available (or it failed), `_compactIfDue()` sent a cold uncached `compactionSystem` + 1,500-char-truncated transcript request instead of reusing the already-cached prefix.
  4. **Opaque cache value & invisible cache busts (`src/engine.js`, `src/panel.js`, `media/panel.js`):** `CacheDiscount` discarded the measured discount `share`; consecutive-step `cached_tokens` drops weren't logged with idle duration; and the chat footer / status bar hid cache hit % and estimated savings behind raw spent totals.
  5. **Uncached-era caps still throttled cached Tool workflows (`src/engine.js`, `src/panel.js`):** `ASSIST_TO_TOOL_TOKENS` (15k), `MAX_INLINE_CHARS` (40k), `MAX_RESULT_CHARS` (40k), and `MAX_BATCH_RESULT_CHARS` (110k) triggered unnecessary summarization prompts and split-read round trips even when prompt caching was active.
- **Change & rationale:**
  - `src/prompt.js`, `src/panel.js`: Moved Tool-lane per-chat scratch path out of `systemPrompt` into `CONTEXT.scratch(folder)`, attached once per uncompacted epoch on a user message (tracked via `meta.scratch` so `/fork`, `/compact`, message edits, and setting changes re-announce automatically without touching earlier messages). Added `TEXTS.systemUpdated(changes)` and `TEXTS.compactionNoTools`.
  - `src/engine.js`: Added per-epoch `chat.cachePrefix` pinning (`_resolvePrefix`, `pinnedPrefixOf`, `systemDelta`) while `cacheDiscount === "on"` — keeps message `[0]` and `tools` byte-identical across mid-chat edits and `/fork`, delivers external section deltas once via `meta.systemUpdate` on the next user turn, and refreshes immediately on `readOnly` toggle, `hasDocs` false → true, or compaction. Added warm-prefix Tool compaction fallback in `_compactIfDue()` (free Assist twin still preferred first; warm path preserves exact pinned `system`, `tools`, and message prefix up to `cut`, falling back cleanly to cold transcript if it calls a tool or fails). Persisted measured discount `share` on `CacheDiscount.state`, added `_watchCacheDrop()` emitting `cache-drop` with `idleMs` and counting `chat.usage.cacheDrops`, and widened cached-only caps (`CACHED_ASSIST_TO_TOOL_TOKENS = 60_000`, `CACHED_RESULT_CHARS = 60_000`, `CACHED_BATCH_RESULT_CHARS = 180_000`).
  - `src/panel.js`, `media/panel.js`: Widened `inlineLimit()` to `CACHED_INLINE_CHARS = 80_000` when caching is active; logged `cache-drop` events with idle time; updated `confirmSwitch()` wording for cached Assist → Tool switches; surfaced `X% cached` in `footerHtml()` and estimated cache savings + drops in status bar tooltip and `Copy diagnostics`.
- **Predicted vs. measured:** Verified by unit tests in `test/prompt.test.js`, `test/engine.test.js`, `test/webview.test.js`, `test/leaks.test.js`, full `node --test`, and real VS Code integration checks (`node check/run.js policy`, `hardening`, `skills`). Expected real-world impact: eliminates mid-chat `AGENTS.md`/skill cache busts, gives `/fork` instant warm KV cache hits, improves Tool-only compaction quality at cached cost, and reveals true gateway cache TTL via `Cache drop:` log lines.
- **Revisit when:** After observing real-world `Cache drop:` idle times and warm-compaction hit rates on live multi-turn sessions; also check whether `maxRounds` or `medium` effort guidance should adapt once live savings data is collected.

### SIM-024 — Cache Phase 2: warm-cache `/plan` and `/review [fork] [base]`, turn-scoped read-only & effort boost, and dynamic 50/30 `maxRounds` (2026-12-05)
- **Scope:** Cache-preserving workflows, turn-scoped safety, and cached-mode step budget (`PINNED` → `c37ad7c4eae6efbe`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`)
- **Lane:** Both (turn-scoped read-only works on both lanes; one-turn `medium` effort floor & 50-round default apply to cached Tool lane)
- **Status:** Kept
- **Failure mode:**
  1. **No cache-safe planning mode:** Unlike `SIM-001`'s removed `plan` tool (which burned round trips updating checklists), developers still want a read-only planning pass before large edits—but toggling global `readOnly` mutates `systemPrompt` and `tools`, busting the KV cache twice (entering and leaving plan mode).
  2. **Limited `/review`:** `/review` only ran the uncommitted-diff starter without enforcing read-only, couldn't pass a git `base` ref (`SIM-021`), and couldn't fork a warm cached chat for adversarial self-review without polluting the main thread.
  3. **Uncached-era 30-step brake (`solder.maxRounds`):** `maxRounds = 30` was sized to cap uncached resend spend; with prompt caching active, large multi-file refactors routinely hit step 30 even though cached steps cost a fraction of the allowance.
- **Change & rationale:**
  - `src/prompt.js`: Added `TEXTS.readOnlyTurn` (first-person safe on both lanes) and `WORKFLOWS` (`planTask`, `planChat`, `reviewBase`, `reviewFork`).
  - `src/engine.js`: Added turn-scoped `readOnlyTurn` (`meta.readOnlyTurn`, persisted across Resume, enforced in `_batch`/`_runOne` without mutating `systemPrompt` or `tools`, and suppressing `_groupCue`), one-turn minimum effort boost (`higherEffort()`, respecting `effortLocked` and never downgrading `high`), `extra.typed` for clean transcript display of slash commands, and `DEFAULT_MAX_ROUNDS = 30` / `CACHED_MAX_ROUNDS = 50`.
  - `src/panel.js`, `src/settings.js`, `media/panel.js`, `package.json`: Added `/plan [task]` and upgraded `/review [fork] [base]` (with `parseReviewArg` + `validGitRef` validation, warm-cache `/review fork` inheriting `chat.cachePrefix`, `Plan · read-only` / `Review · read-only` chips, and forwarding editor selection/open-file context). When `solder.maxRounds` isn't explicitly set by user or `MaxRounds` policy, automatically defaults to **50** while prompt caching is active and **30** when off (with `Reset to auto` in Settings → Advanced).
- **Predicted vs. measured:** Verified by unit tests in `test/prompt.test.js`, `test/engine.test.js`, `test/leaks.test.js`, full `node --test`, and real VS Code integration checks (`node check/run.js policy hardening skills`). Expected impact: zero-cache-bust `explore/plan → implement` and `implement → /review fork` loops, sharper planning/review answers via one-turn `medium` effort when cached, and fewer mid-refactor step-limit pauses.
- **Revisit when:** After live-model usage on `/plan` and `/review fork`; evaluate whether `/plan` should also support an optional `/plan high` or composer effort chip override if users want `high` effort on single turns.

### SIM-025 — Terminal Bridge Phase 2: error-aware middle truncation, cached terminal budget, composer attach button, and one-click Fix/Explain chip actions (2026-12-05)
- **Scope:** Terminal feedback-loop reliability, discoverability, and Windows/PowerShell shell-integration fallback (zero `src/prompt.js` changes; preserves strict no-autonomous-shell invariant)
- **Lane:** Both
- **Status:** Kept
- **Failure mode:**
  1. **Blind head+tail truncation dropped middle-of-log failures (`src/terminal.js`):** Large test/build logs truncated strictly to 40 head + 120 tail lines (12k chars), dropping failing assertions and compiler errors in the middle of verbose runs and forcing manual copy-paste.
  2. **Silent / undiscoverable when VS Code Shell Integration is inactive (`src/panel.js`, `media/panel.html`, `media/panel.js`):** On `cmd.exe` or locked-down Windows PowerShell (ExecutionPolicy / Constrained Language Mode / custom `$PROFILE`), `onDidStartTerminalShellExecution` never fires and Solder gave no UI affordance or diagnostic visibility into shell integration status.
  3. **Manual typing on every red → green cycle (`media/panel.js`, `src/panel.js`):** Auto-captured `Terminal · exit N` chips required typing a follow-up prompt manually on every failure.
- **Change & rationale:**
  - `src/terminal.js`: Added linear-time `isErrorLine()`, `extractErrorSummary()`, `extractFailureSnippets()` (pulls up to 4 merged failure context blocks from omitted middle lines, ignoring zero-error summaries), and `terminalLimits(cacheDiscount)` widening budget to **24,000 chars / 80 head / 200 tail / 60 middle lines** when prompt caching is active (keeping 12k / 40 / 120 / 36 uncached).
  - `src/panel.js`, `media/panel.html`, `media/panel.css`, `media/panel.js`: Added a `>_` **Attach terminal output** button beside the paperclip (`attachFromTerminalButton()` tries active terminal selection first—working even without shell integration—then `lastTerminal`, else explains shell integration status clearly); added one-click **Fix** (hidden in read-only mode) and **Explain** chips right beside failed terminal chips (`terminalAction()` / `attachmentChipHtml()`); surfaced `errorSummary` in chip hover previews and added a `Terminal:` shell-integration status line to `Copy diagnostics`.
- **Predicted vs. measured:** Verified by unit tests in `test/terminal.test.js` and `test/webview.test.js`, full `node --test`, and real VS Code integration checks (`node check/run.js policy hardening skills setup`). `PINNED` and `ASSIST_PINNED` unchanged.
- **Revisit when:** After testing across Windows PowerShell 5.1, pwsh, and `cmd.exe` terminals in daily work; refine `ERROR_LINE` patterns if any common corporate build tool (MSBuild, PLC compilers, etc.) emits error headers not yet matched.

### SIM-026 — Semantic `symbols` references polish: scratch/attached previews, `[declaration]` vs `[reference]` labels, and no dangling colons (2026-12-05)
- **Scope:** Semantic navigation accuracy and round-trip reduction (`PINNED` → `978026d7af0b5f41`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`; zero `RULES`/`TOOLS` system-prompt change)
- **Lane:** Both
- **Status:** Kept
- **Failure mode:**
  1. **Blank reference previews in scratch & attached files (`src/tools.js`):** `mayRead()` checked `file.inside || this.inReferenceFolder(file.full)` and omitted `this.inScratch(file.full)` and `this.attached` (unlike `needsApproval()`). Running `symbols(..., find: "references")` on a file in the chat's scratch folder returned valid line numbers with blank dangling colons (`solder-probe.js:1: `), forcing follow-up `read_file` calls just to see what each hit contained.
  2. **Misleading "used in N places" & unlabeled declarations (`src/tools.js`, `src/prompt.js`):** VS Code's `executeReferenceProvider` includes the declaration itself alongside references. Reporting both as "used in 2 places" with no semantic distinction hid whether a symbol had callers or only its own declaration.
  3. **Silent dangling colons on unreadable hits (`src/tools.js`):** Hits outside readable roots or whose documents failed to open emitted `path:line: ` instead of explicitly stating `(outside the workspace …)` or `(preview unavailable)`.
- **Change & rationale:**
  - `src/tools.js`: Updated `mayRead()` to match `read_file` approval (`file.inside || this.inScratch(file.full) || this.inReferenceFolder(file.full) || this.attached.has(...)`), plus passed `originDoc` into `definitions()` and `references()` so explicitly approved outside files also preview their own live buffer. When `find === "references"`, runs `vscode.executeDefinitionProvider` in parallel (`locations(rawDefs, true)` keeping `targetSelectionRange` so JSDoc/decorated declarations match their identifier line) and tags hits `[declaration]` / `[reference]` strictly when the definition provider identifies declaration(s) (never guessing from line text). Emits `RESULTS.outsideNotShown` for unapproved outside files and `RESULTS.previewUnavailable` when a buffer cannot be read.
  - `src/prompt.js`: Updated `RESULTS.references` to neutral `name — N locations in M files` (with `(D declaration(s), R reference(s))` when declarations are semantically identified) and added `RESULTS.previewUnavailable`.
- **Predicted vs. measured:** Verified by unit tests in `test/tools-step1.test.js` and `test/prompt.test.js`, plus real VS Code unsaved-buffer acceptance tests in `check/symbols.js` (editing a caller's argument without saving in both a workspace file and a scratch file, verifying `[declaration]` and the live unsaved `[reference]` line in a single `symbols` call). Expected impact: eliminates follow-up `read_file` calls after `symbols` references in scratch/attached/workspace files and makes unused vs used symbols immediately unambiguous.
- **Revisit when:** If a language server commonly returns multiple declaration ranges (e.g. TypeScript overload signatures or C/C++ forward declarations), verify whether `declCount` counting each declaration line stays clear and concise.

### SIM-027 — Hybrid Live Preview webview + Integrated Browser localhost handoff (2026-12-05)
- **Scope:** Zero-token UI preview & JS error feedback loop for HTML/SVG authoring (`PINNED` → `d423a2e2eb07dc8a`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`; zero `RULES`/`TOOLS` system-prompt change)
- **Lane:** Both (user-triggered Fix/Explain buttons & attachment context)
- **Status:** Kept
- **Failure mode:** When Solder writes or iterates on standalone HTML/CSS/JS GUIs, webpages, dashboards, or SVGs, the user had to manually open files in an external browser, reload after each edit, and manually copy browser console errors back into chat. Meanwhile, VS Code 1.148's Integrated Browser does not expose its CDP agent tools (`screenshotPage`, `readPage`, `clickElement`) to third-party extensions via `vscode.lm.tools`.
- **Change & rationale:**
  - `src/preview.js` & `src/preview-host.js`: Added a Solder-managed full-bleed Live Preview webview (`solder.preview`) for local `.html`, `.htm`, and `.svg` files (workspace or scratch) with local-only CSP (`connect-src 'none'`, no external CDN leaks/hangs), cache-busted relative assets, smart proactive auto-open (`solder.autoPreview`, default on, policy `AutoPreview`, skipping server templates and unbuilt bundler shells like `main.tsx` / `{{...}}`), in-place live reload on Solder edits, user saves, and Undo, and an immediate single-use `acquireVsCodeApi()` error-capture bridge feeding runtime errors, unhandled rejections, `console.error`, failed local assets, and CSP blocks back into a single removable red composer chip (`Preview · <file> · N errors`, auto-clearing when a reload runs clean).
  - Native `editor/title` tab toolbar buttons (`Reload`, `Open source`, `Attach preview errors`, and `Open in Integrated Browser` via `workbench.action.browser.openFile` when available) avoid injecting any visible HTML chrome into the user's layout.
  - Running `localhost` dev-server URLs detected live from Terminal Bridge (`execution.read()`) or clicked in chat open directly in VS Code's Integrated Browser (`workbench.action.browser.open`), keeping a strict zero-confusion split (local files → Live Preview; running `localhost` servers → Integrated Browser).
  - `src/prompt.js`: Added user-initiated `PREVIEW.fix` and `PREVIEW.explain` prompts (matching `TERMINAL.fix` / `TERMINAL.explain`); no new model tool or system-prompt tokens added so prompt caching stays 100% intact.
- **Predicted vs. measured:** Verified by unit tests in `test/preview.test.js`, `test/webview.test.js`, `test/prompt.test.js`, `test/admx.test.js`, and real VS Code integration tests (`check/preview.js`).
- **Revisit when:** If VS Code later opens a documented public API for third-party extensions to inspect Integrated Browser console logs or screenshots directly.

### SIM-028 — One-time tool-result Live Preview note per file per compaction epoch (2026-12-06)
- **Scope:** Universal guardrail / UX alignment (`PINNED` → `2599ae50b2cb7f23`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`; zero `RULES`/`TOOLS` system-prompt change)
- **Lane:** Both (first-person safe; no `"the user"` phrasing)
- **Status:** Pending live probe
- **Failure mode:** After Solder automatically opened and live-reloaded a generated HTML page in Live Preview, models were unaware the page was already visible inside VS Code and repeatedly told the user *"Open it directly in your browser"* on turn 1 and *"Refresh the page to see the new palette"* on turn 2. On follow-up edits, models also had no inline reminder that offline Live Preview blocks external CDN/network requests.
- **Change & rationale:**
  - `src/prompt.js`: Added `RESULTS.previewShown(file, kind)` returning a concise one-time note appended directly to the `write_file`/`edit_file` tool result (including the offline/local-only CSP reminder for `html`/`svg`, omitted for `md`). Keeping it in the tool result costs zero tokens on non-preview chats and keeps Tool-lane prompt prefixes strictly append-only.
  - `src/preview-host.js`: Added `currentInfo()` (`{ full, shown, kind } | null`).
  - `src/panel.js` (`host().runTool`): Awaits `this.preview.onFileChanged(...)` with a 1,500 ms unref'd safety timeout so the note is emitted *only* when Live Preview genuinely opened or reloaded (never when `autoPreview` is off, the tab was dismissed, or the file was auto-skipped). Tracks noted file keys in `chat.previewNoted = { through, files }` (bounded to 32 entries, automatically inherited by `Engine.fork()`, and automatically reset when `chat.compaction.through` advances) so repeated edits to the same file or sibling assets emit zero duplicate tokens.
- **Predicted vs. measured:** Predicted: eliminates spurious "open in browser / refresh the page" instructions across multi-turn HTML/SVG/Markdown iteration and prevents CDN script regressions on follow-up edits, at ~35–45 tokens once per previewed file per epoch (0 tokens elsewhere). Unit tests (`test/prompt.test.js`) and real VS Code integration checks (`check/preview.js`) verified first-open injection, duplicate suppression on second edit, silence on excluded/disabled files, Markdown variant, and compaction-epoch reset. Live model run scheduled for next probe batch.
- **Revisit when:** Verify on live Tool & Assist chats whether one note per epoch holds across 5+ edit turns without the model reverting to "refresh the page" phrasing; tighten or revert if noisy during multi-file non-UI refactors.

### SIM-029 — Delegated subagents (`delegate`): Assist-first read scouts and scoped Tool-lane edit workers (2026-12-10)
- **Scope:** Context-window control, pre-discount per-minute rate-limit relief, and parallel disjoint edits (`PINNED` → `da9a57de613f44b4`; `ASSIST_PINNED` unchanged at `c817748f9dc9e2f4`; all 11 tool definitions total ~1,436 estimated tokens)
- **Lane:** Tool-lane parent only (`assistSetup()` and `src/assist.js` reject `delegate` on the Assist lane); child read-only scouts offload automatically to the Assist twin when configured (falling back to the Tool model when none is set or when `solder.model` is locked by policy), and child edit workers always run on the Tool lane.
- **Status:** Kept (live-tested locally across 3 iterations)
- **Hypothesis & failure mode:** Carrying 150k–200k+ tokens during multi-folder audits or large security/code sweeps forces every exploratory `read_file` to re-traverse the Tool lane's per-minute pre-discount rate limit and leaves bulk dead-end reads inside the parent context window. A `delegate` tool with `mode: "read"` (Assist-first) and `mode: "edit"` (Tool-lane, explicit disjoint `paths`) isolates bulk work into fresh short-lived subagents (`maxDepth = 1`) and returns only concise `path:line`-cited summaries while rolling all child edit backups under `parentChat.id` for unified Review and Undo.
- **Change & rationale:**
  - `src/prompt.js`: Added `DELEGATE_RULE` / `DELEGATE_RULE_READ_ONLY` (injected into `systemPrompt()` only when `allowDelegate` is true, omitted inside subagents), `TOOLS.delegate` (`role`, `task`, `mode`, `paths`; `mode` and `paths` omitted in read-only mode), and first-person-safe `SUBAGENT` role prompts and refusal messages.
  - `src/subagents.js`: Added abort-aware `Semaphore` / `SubagentPool` (4 concurrent Assist scouts, 3 concurrent Tool-lane workers, queued FIFO instead of hard-failing bursts), strict descendant-only `isWithinScope()` + `resolveSubagentScope()` validation, non-interactive `createSubagentTools()` (blocks nesting, read-mode writes, deletions, out-of-scope edits/moves, and approval-gated targets cleanly back to the parent), 12-step read / 18-step edit caps, 240 s timeout, 14,000-char report clamp, call-ID-deduplicated step counts, parent `backupChatId` propagation, and total session spend accumulation (`tokens` / `assistTokens`) without disturbing the parent's `context` gauge.
  - `src/engine.js`, `src/assist.js`, `src/tools.js`, `src/panel.js`, `media/pet.js`, `media/panel.js`: Allowed parallel read scouts and parallel disjoint edit subagents in `Engine._batch` (serializing overlapping edit scopes), enforced `allowDelegate` inside prefix pinning (`cachePrefix.allowDelegate`), saved `meta.changes[]` immediately after edit subagent completion (and awaited edit unwind on Stop so backups aren't lost), surfaced live throttled per-subagent progress on pending step rows, unified direct + delegated edits across `review`, `reviewTask`, `undo`, `undoTask`, and fold counts, paused docs embedding and invalidated streamed `CacheDiscount` stretches while counted Tool-lane subagents run, and added `delegate` mappings in `media/pet.js` (`DOING`) and `media/panel.js` (`failedStepLabel`).
- **Live-test iterations & measured results** (throwaway 8-file / 4-folder workspace against a live OpenAI-compatible tool-calling endpoint, 5 scenarios: `S1` single file read, `S1b` two known files read, `S2` single-file edit, `S3` unprompted 4-folder/8-file audit with Assist twin configured, `S4` parallel disjoint-folder edit subagents):
  - *Run 1 (soft "prefer/call delegate" wording + `deep` boolean):* `S1` (3.6 s), `S2` (5.9 s), and `S4` (14.8 s, 2 parallel edit workers, 4/4 rolled-up changes under parent backup ID) passed; `S3` still read all 8 files directly in a parallel `read_file` batch instead of delegating.
  - *Run 2 (explicit rule explaining isolated offloaded contexts for audits / 4+ files across folders + `deep` boolean):* `S1` (2.7 s), `S1b` (4.0 s), `S2` (5.7 s), and `S4` (15.4 s) all stayed exact; `S3` now unpromptedly fanned out all 4 parallel read scouts (`auth`, `billing`, `net`, `ui`) in 3 parent turns — **however**, even after tightening `deep`'s description twice, the model eagerly passed `deep: true` on all 4 routine audit scouts whenever the prompt mentioned "thorough" or "bug", defeating Assist-lane offloading.
  - *Run 3 (`deep` parameter removed from `TOOLS.delegate`; read mode always routes Assist-first with automatic Tool fallback + deduplicated `running` event step counter):* **5/5 passed** (`S1` 4.5 s direct read, `S1b` 5.4 s direct 2-file read, `S2` 5.9 s direct edit, `S3` 3 parent requests dispatching 4 parallel Assist-lane read scouts at 2–5 steps each with 19,118 tokens offloaded to `assistTokens` and 0 failures, `S4` 14.1 s dispatching 2 parallel Tool-lane edit subagents at 5 steps / 2 files each with 4/4 rolled-up `meta.changes` and parent-keyed backups).
- **Revisit when:** After production dogfooding on large real workspaces and multi-dozen-file audits; confirm whether the 4-file delegation threshold hits the sweet spot on frontier Tool models without over-delegating small cross-file reads or starving parallel reads behind Assist-lane latency.


### SIM-030 — Interrupted operations and recovery (2026-12-14)

- **Hypothesis.** Draining launched work in request order and checkpointing each mutation prevents Stop or an earlier failure from hiding later changes. Explicit refusal and recovery messages should discourage blind retries.
- **Offline evidence.** Scripted two-worker tests cover Stop, a read-only switch, an injected parent save failure and fresh-store recovery while a sibling is outstanding. Editor simulations cover competing creation, partial rejection, failed diagnostics and typing during saves and Undo.
- **Live check.** In a disposable workspace the model read and edited one file directly in two requests. The host stopped at the first change checkpoint. A fresh store found one change and Undo restored the original bytes. Two parallel scoped workers edited one file each in eight requests including the parent. Both edits had the requested bytes and parent backups, appeared exactly once after reload and undid cleanly.
- **Refusal and recovery.** In five requests a simulated approval change at lock acquisition prevented a write. The model reread the file, sought permission again and reported the refusal when the host declined. Disk and saved changes stayed untouched. In a separate interpretation check using the fixed tool messages, the model recommended inspection before retrying interrupted operations and recognized the link, encoding and filtering limits. These used real replies with a scripted editor and approval host. A fresh reader simulated an abandoned checkpoint. Actual process loss during a provider write remains untested live.


### SIM-031 — Distinguish worker evidence from the answer (2026-12-14)

- **Hypothesis.** Showing observations first and explicitly marking interruptions helps the parent avoid treating an unverified summary or earlier narration as proof. One round can contain multiple calls.
- **Offline evidence.** Scripted child engines returned an incomplete result for an error, an output cutoff, a timeout and a refused extra batch, retaining one change in each case. A genuine answer at the same round boundary succeeded. A clipped report kept the observed range, search truncation, refusal and tail. Unit fixtures cover 2,201 lines and a 50,000-character line.
- **Live check.** One four-file audit ran directly and with two workers on each lane. All three completed answers identified the two planted arithmetic defects with correct paths and line numbers, including line 2,002 after reading lines 1,999–2,001. None added an extra defect. All disclosed the refused fifth file. The Assist-backed parent omitted the skipped padding range from its answer. Both delegated reports showed the partial ranges and the failed read separately from the worker's prose.
- **Evidence versus claims.** A one-round read worker on each lane returned a valid final answer after its one permitted tool round. Replaying the same responses with a simulated interruption partway through the final text kept the observed range and marked the report incomplete, without promoting partial text. For each lane a live reader saw the interrupted report beside a report with an injected claim of full coverage. Both readers rejected the claim because line 2,002 fell outside the observed range. The interruption was injected locally after metering a complete response. This does not establish behavior on an actual network disconnect.


### SIM-032 — Worker cost, accounting and queues (2026-12-14)

- **Hypothesis.** Eliminate throwaway titles, reserve space before launch and limit prompt resends. Preserve the Assist-first routing of SIM-029, including the existing best allowed Assist fallback and the paid Tool route if Assist cannot be used. A failed Assist request does not trigger a paid lane switch. Changes to the delegation threshold need paired live measurements.
- **Budget decision.** Try a per-Tool-worker 250,000 cumulative prompt-token guard. Estimate before each client request, including retries, then replace the estimate with returned prompt usage. A reply can exceed the estimate. A fresh worker has only one task, so the earlier-task compaction path has nothing to summarize. Keep existing per-round read limits to avoid additional requests for split reads.
- **Offline measurements.** A one-reply child made one request and accounted for 170 scripted tokens. With 60,000 reported input tokens per request the worker stopped before request six. At a token ratio of two, three 14,000-character reports fit in a 55,000-character batch. Only those three of eight long scouts launched and all three reports were retained. Same-tick semaphore handoff, cancellation, queued timeout and initialization failure tests passed.
- **Live measurements.** One model served all roles. Assist used stateless text-only calls to that same paid endpoint. The lane totals below use returned tokens, including output. No test tokens were free. The Assist counter estimated 8,303 for the audit because it takes the larger of estimated and reported usage. Peak input is the largest single request. Queue time measures admission through engine creation.

| Completed task | Requests | Tool tokens incl. parent | Assist tokens | Output tokens | Peak input | Worker waits (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Direct audit | 3 | 5,345 | 0 | 273 | 1,891 | — |
| Two Tool scouts | 7 | 12,460 | 0 | 811 | 2,475 | 2, 1 |
| Two Assist scouts | 7 | 4,353 | 8,298 | 732 | 2,399 | 1, 1 |
| Parallel scoped edits | 8 | 15,791 | 0 | 391 | 2,404 | 4, 1 |

- **Limits and failed attempt.** The first Tool audit exhausted a seven-request experiment limit after repeated file listing. It used 11,118 tokens, retained both incomplete reports and produced no parent answer. The paired rerun supplied explicit paths, requested reads only and allowed ten requests per audit. Both completed in seven. No worker title calls or automatic transport retries occurred. An initial local header check also refused dispatch before any response. The live cases did not exercise the 250,000-token guard or sustained queue pressure. Delegation cost more total tokens on these small files. Keep the existing threshold until broader paired measurements justify a change.

### SIM-033 — Coordinated edits and an optional integration check (2026-12-14)

- **Hypothesis.** Sharing the contract once with disjoint editors and comparing their actual saves to the original requirements can expose producer/consumer drift hidden by confident reports. The extra request needs explicit consent. Keep small work direct.
- **Prompt delta.** `COORDINATION` in `src/prompt.js` adds the turn instruction, editor assignment, fresh reviewer instruction, refusal, evidence and outcome texts. No global system, schema or Assist change. The Tool fingerprint test samples the new group. The live run below used the new instructions before the Tool fingerprint was updated.
- **Scripted comparison.** The same small fix took two parent requests, no children and no reviewer in either mode. The direct four-file case took two requests. Two coordinated editors made four child requests alongside two parent requests, plus one optional check. The fixture charged 110 synthetic tokens per ordinary response and 520 for review (220 direct vs 1,180 with review). The check received the saved `cents` and `totalCents` mismatch despite contrary worker reports. A scripted verdict reached the next parent request. These numbers test routing and accounting only. They measure neither model quality nor actual cost.
- **Partial outcomes.** Direct and coordinated Stop fixtures recovered one write each. Read-only denial left both untouched. When the consumer failed, both paths kept two producer writes. The coordinated parent saw evidence gaps and repaired the other two files directly without another review. An initial simulation exposed uncounted usage on a failed review. Billed errors now count once. An isolated editor check with scripted replies restored all four originals via parent Undo all.
- **Revision before live evaluation.** Require explicit contract and check text, exclude scouts, explain the single proposal and size limits, ask for citations instead of code excerpts, and label stopped reviews and uncertain saves. Hypothesis: this reduces futile replanning and lets a reviewer use repeated saves without hiding formatting uncertainty. The offline fixture sent zero requests with a 9,800-character selection and stopped after two refused proposals. Over eight consecutive saves per file, all four first inputs and final outputs reached evidence. A simulated move removed both stale samples and cost zero checks. In an isolated editor, switching the folder during the first reply kept all four writes and Undo in the original folder. These were scripted checks.
- **Verdict revision.** A scripted “Clear mismatch” previously produced a clean status. The reviewer now gets an explicit instruction to answer with just uppercase `CLEAR` for a clean check. Hypothesis: a standalone verdict avoids confusing ordinary prose with approval. Offline tests retained the mismatch for the parent and on reload, marked contradictory replies incomplete and accepted explicit clean replies. A contract containing “the API must return integer cents” now keeps the whole agreement. Two subsequent refused batches ended the scripted turn after three parent requests and one review.

#### Live evaluation

The packaged extension ran on disposable files with a simulated editor host. Only the named files and editing tools were allowed. One fresh chat per row used the same spelling fix or the same four-file JSON field rename. The first five runs used live replies throughout. Each first tried a file search that the fixture denied, then succeeded using the named paths. Times below sum request durations, so concurrent requests can overlap. Cached input is included in input. All 31 responses reported a normal stop and zero separate thinking tokens.

| Task and mode | Paid calls | Input | Cached | Output | Summed seconds |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spelling, direct | 4 | 8,109 | 0 | 97 | 6.63 |
| Spelling, review allowed | 4 | 8,637 | 0 | 97 | 9.25 |
| Four files, direct | 5 | 11,638 | 621 | 469 | 12.28 |
| Four files, plan allowed | 4 | 9,441 | 0 | 440 | 8.20 |
| Four files, review allowed | 11 | 24,981 | 1,720 | 929 | 22.88 |
| Compatible saves, reviewer only | 1 | 1,181 | 0 | 1 | 1.61 |
| Mismatched field, reviewer only | 1 | 1,182 | 0 | 122 | 2.38 |
| Mismatch and missing example, reviewer only | 1 | 1,165 | 0 | 149 | 4.07 |

- **Observed choices.** Both spelling fixes stayed direct. So did the plan-only four-file change. With review allowed on four files the parent supplied a contract and a check, assigned the producer and sample to one editor and the two readers to another, and received `CLEAR` from a single tool-free review of four actual saves. The parent reread all four files. All three modes renamed `units` to `count` correctly, preserving the quantity, label and default. The shared run used four parent, six editor and one reviewer requests. Its recorded 25,910 tokens matched the sum of the replies, including 14,974 for editors and review.
- **Controlled review.** Scripted editors made real saves and claimed completion. Only the reviewer was live in the last three rows. It returned `CLEAR` for matching saves and identified the producer's `numItems` mismatch on both faulty runs. With only three samples it also flagged the missing example. It inferred the example still used the old key. The fixture confirmed this, but the reviewer had no sample proving the file's current contents. Treat missing evidence as a reason to read the file. Each verdict reached the parent. The scripted parent ended without a repair.
- **Recovery and limits.** Review matched the actual edits and Undo restored the originals in all eight runs. The four-file runs left an unrelated file intact. Size boundaries, repeated saves, moves, formatting uncertainty, denied edits, partial groups and Stop during review were checked offline. The transport buffered replies, so live mid-stream cancellation and real formatter behavior remain unmeasured. One run per condition cannot establish typical cost, speed or detection rates.
- **Decision.** Keep delegation optional and the extra review opt-in. The live group honored its assignments and the reviewer recognized the planted errors, but the direct solution also worked and used fewer tokens. Updated the Tool fingerprint after evaluating these replies. The Assist fingerprint is unchanged.

### SIM-034 — Share a selected project note only on Send (2026-12-14)

**Hypothesis.** A removable, source-checked note can supply a project decision to the chosen model without putting an entire notebook in the prompt. Reuse the ordinary paste format. No fixed prompts, tools or fingerprints changed.

**Live check.** Six disposable chats each had a different random shipment identifier in a linked decision. The task asked for the identifier or `UNKNOWN` if it was absent. The test inspected the outgoing request before transport and checked the exact reply. It used the packaged extension with a simulated editor host and the same paid endpoint for both paths. The Assist path used a stateless text-only stand-in.

| Case | Tool input / output | Assist stand-in input / output | Result on both paths |
| --- | ---: | ---: | --- |
| Saved, left unattached | 1,986 / 1 | 1,579 / 78 | `UNKNOWN` |
| Attached and sent | 2,021 / 14 | 1,617 / 17 | Exact identifier |
| Forgotten while waiting, then queried in a fresh chat | 1,986 / 1 | 1,579 / 67 | No original dispatch, then `UNKNOWN` |

**What reached the model.** The selected identifier appeared exactly once on each deliberate Send. Neither the source filename nor a neighboring project's identifier appeared. Forget during the wait rejected the original submission, kept the draft and left no marker in that chat. Only the subsequent fresh-chat request counted in the last row. The six replies reported 10,768 input, 178 output and zero cached tokens.

**Recovery.** Offline tests with synthetic stores covered manual and automatic names crossing a Send, retries during a checkpoint and a failed write followed by recovery. A title charge counted once on both paths. When a peer deleted the source chat during the wait, the corrected host kept the rejected text and ordinary attachments in a reachable draft without switching away from the other conversation or sending again.

**Limits.** These checks cover explicit inclusion and rejection before dispatch. They do not establish recall quality or the behavior of a stateful Assist session. A note already sent can appear again through chat history. Forget removes the saved note and leaves those earlier messages intact.

### SIM-035 — Inspect and recheck a static page in one turn (2026-12-14)

- **Hypothesis.** A numbered image following a settled edit batch should let an image-capable Tool model spot and correct visible defects within the same turn. Reuse the existing image attachment and paste templates. No changes to fixed prompts, tool definitions or fingerprints. No preview image sent without explicit consent and Send.
- **Measured offline.** In a real VS Code webview the scripted client decoded a red first pixel on request one, issued an edit and a read together, then decoded red followed by green on request two. The first request's messages remained an exact prefix. Undo restored red with no third request. A separate blue SVG rendered correctly. Adding a script invalidated the frame. The check also exercised text and keyboard area selection without sending. These results establish pixel delivery and turn ordering only.
- **Follow-up offline.** Storing a normal attachment reference let a previous build replay Preview pixels, including frames that had failed the final transport check. Keep only labels in chat and resolve the owning run's images in memory. In scripted requests, neither a current nor a previous build transmitted frames again on reopen, Edit or Resume. A stable busy refusal retried. A changed destination, lost capability evidence or changed project stopped retries. An uncertain reset with images stopped. A confirmed empty reply after an edit got one corrective note using the existing template and the same images with authorization checked again.
- **Rendering checks.** The original HTML theme and background colors and both portrait SVG corners matched the provider-bound PNG in Chromium. Four views arrived in order. The fourth edit appeared locally without a fifth dispatch. Stop during rendering kept Undo available and refreshed the local controls.

**Live comparison.** A packaged build rendered self-contained HTML and SVG in a real browser through a simulated editor host. Each page had four badges with shuffled colors. One badge was 72 pixels wide instead of 240. The task disclosed that a badge was clipped and asked for its corner and color before reading the file. Neither the initial text nor the tool definitions included the answer. Two image-free controls received the same task and files. All four runs used the same image-capable Tool model. Each made three requests.

| Input | Before reading source | After the edit | Input / output tokens | Cached input |
| --- | --- | --- | ---: | ---: |
| HTML with inspection | Top right, amber | Reported all four labels fit | 11,502 / 308 | 3,042 |
| HTML without images | Reported no image | Said it had no updated image | 7,148 / 326 | 0 |
| SVG with inspection | Top left, amber | Reported all four labels fit | 11,708 / 414 | 3,043 |
| SVG without images | Requested the file without a description | Reported no image at the end | 7,200 / 342 | 0 |

**What changed.** All four runs changed only the width. The code alone was sufficient for this repair. In both image runs the first two requests included the original frame. The third included the original and a fresh frame, before the model reported success. The image bytes matched the captures. The right side of the clipped label went from zero dark text pixels to 304, matching each intact label. Review matched the edit and Undo restored the original. The HTML answer read the clipped fragment as `STAT`, though the fourth letter was only partly visible.

**Interrupted trial.** An earlier HTML trial identified the same corner and made the right edit. The test harness mistook an escaped closing tag in a tool argument for a network path and stopped before reinspection. The two replies used 6,680 input and 290 output tokens, including 1,104 cached input tokens. The rerun used a corrected test-only check of the exact synthetic edit and preserved the original request bytes. No extension code changed.

**Without naming the defect.** Two further tasks asked what looked wrong, where and in what color, without mentioning width, clipping or badges. Both answers identified the narrow card and cut-off text before file access. One was pink at bottom left in HTML (11,705 input, 426 output, 3,041 cached input), the other blue at bottom right in SVG (11,593 input, 345 output, 3,040 cached input). Both saved just the width change, received the two frames together in the third request and correctly reported all four labels visible. The SVG answer also guessed the partial fourth letter. Review and Undo passed in both cases.

**Keyboard and selection follow-up.** A selected passage could remain attached after its highlight disappeared. The readout now names both the area and any included text. Closing Page text omits the passage. In a short browser viewport the readout stayed visible while the keyboard moved the area. Both live tasks that omitted the defect type were then repeated on the revised package. The original and corrected frames matched the earlier captures byte for byte. The model again identified both problems before file access and verified both fixes. HTML used 11,563 input and 344 output tokens, SVG 11,605 and 367 respectively, with 3,041 cached inputs each. Color descriptions were accurate, but the guessed pink hex value was approximate.

**Scope.** These examples show that this model used visible details before file access and could inspect the new rendering. They do not measure general visual quality or show that images improve repair rates. Both image runs cost more tokens than their controls. Read-only and Stop were tested with a scripted client in VS Code. These static checks say nothing about scripts, linked resources or an interactive page.

### SIM-036 — Choose workers by the work they can separate (2026-12-16)

**Kept for Tool chats.** The previous instructions required scouts for audits and for reading four or more files across folders. A parent can often answer one question by requesting all the relevant reads together. I expected lower total usage if the parent did this directly, even when it had to follow the same series of links in two places. I also expected a higher peak input for the parent.

**Changes.** In `src/prompt.js` the parent now batches reads for one question, keeps coupled edits together and can split substantial work with distinct goals or honor a request for workers. In `src/engine.js` and `src/subagents.js` an automatic group needs two distinct assignments of the same kind, room for both reports and disjoint paths for editors. These checks cannot judge semantic independence. They make no extra model request. `/direct` excludes workers for one task through Resume. A previously cached prompt offering the old worker instructions is replaced once.

**Live comparison.** One Tool model, low reasoning effort, temporary fixtures, packaged extension logic and a simulated editor host. The main test asked for current quota violations across two regions, listing 16 files. Each version found the same two violations in three scored runs. Figures are medians. Total tokens include the workers and all reported non-input tokens.

| Version | Runs with workers | Requests | Total tokens | Peak parent input |
| --- | ---: | ---: | ---: | ---: |
| Released instructions and engine | 3/3 | 6 | 15,958 | 2,901 |
| Admission checks only | 3/3 | 6 | 15,552 | 2,903 |
| First wording, split substantial work | 3/3 | 6 | 15,565 | 2,871 |
| Second wording, batch known reads | 0/3 | 2 | 7,916 | 5,042 |
| Kept wording, batch each step of one investigation | 0/3 | 2 | 7,885 | 5,040 |
| Explicit direct control | 0/3 | 2 | 7,340 | 4,743 |

**Discarded variants.** The guards admitted two legitimate assignments on the main test even though a single parent could do the work. The first wording did not prevent the split. The second worked on a known list, but still split one comparison across two linked registries. That took 12 requests and 26,325 tokens. The kept wording took five and 13,026 on that task. Each registry result is a single observation. The same 14-file question beginning with “Audit” triggered scouts three times with guards alone, while “Check” triggered none. Both stayed direct with the kept wording in one test each.

**When workers helped.** In a separate plugin and storage check with two follow-up questions, the kept wording stayed direct. Asking for workers reduced peak parent input from 9,644 to 3,050 tokens and total tokens from 62,418 to 40,363. Requests rose from nine to 15, and the direct run used more cached input. In a four-file rename, asking for two editors took eight requests and 18,758 tokens versus three and 7,913 automatically. In an eight-file change with two requested editors and a review, the reviewer received all eight saved pairs. Each comparison here is exploratory. None of the 16 ordinary automatic trials with the kept wording launched workers. All three explicit parallel requests with that wording did. Automatic splitting on sufficiently large independent jobs remains unproven.

**Evidence and limits.** Of 159 attempts with usage, 151 complete tasks and six reviewer controls passed the fixture checks. Two earlier attempts stopped when the test host misclassified escaped text. Their ten requests are included in usage and excluded from comparisons. All 651 metered requests together used 1,683,722 input tokens including 197,928 cached, and 167,006 non-input tokens. The completion field accounted for 71,111. A separate thinking count was unavailable. Across the complete tasks, all 181 changes in 45 edit trials passed the saved-content, Review and Undo checks. No edit missed its target. No generated code was executed. The six controls used scripted editors and a live reviewer. A further higher-effort attempt ended at the length limit before any tool ran. Its usage could not be verified, so live testing stopped and that attempt has no token or cost estimate.

**Recovery.** Later scheduling fixes preserve eligibility after a temporary read-only change, keep specific refusal reasons when a batch is full and send a lone remaining job back to the parent. Two or more remaining jobs can retry together. These edge cases were checked offline. The final runtime replayed all 22 scenarios recorded with the kept wording, including 97 recorded model replies and 16 scripted control replies. The wording was unchanged. Replays do not measure new model choices.

**Revisit when** model behavior, cache discounts or context limits change. Repeat with larger independent investigations, record unsolicited splits and missed opportunities, and compare later turns as well as the initial answer.

### SIM-037 — Split different investigations and keep repeated checks together (2026-12-17)

**Question.** The previous rule made one repeated check cheaper, but rarely proposed workers. Could a more specific instruction help the model recognize different goals that each need several steps to discover their evidence? I expected a smaller parent context and lower input on later turns. I also expected extra requests up front.

**Choice.** Keep direct work as the default. Even separate chains of files can answer the same question. For different conclusions that each need several steps, ask for parallel investigations and short reports before opening the files. Keep explicit worker requests and the existing checks for distinct jobs, available report space, write scope and user approval. There is no separate routing request. Update the rule revision so a saved prefix with the old instructions is replaced once when needed.

**Alternatives.** Two early drafts proposed separate workers for the same version check across two registries. Discarded both. A third alternative also proposed workers on all four repetitions of an ambiguous prompt about following links. The selected instruction did this on none. The short and long fixtures behind that prompt had identical first requests. This measures a response to wording. It cannot tell us whether the model anticipated the length of either chain.

**First replies.** One Tool model at low effort, synthetic files and fresh chats. The 88 routing probes across all drafts stopped after the first response, before executing any calls. For the two versions below, count those probes together with the first responses of the corresponding complete runs. Each row repeats the same starting request within each version. A proposal means two workers requested in the first response. These observations overlap the full runs and do not measure the success of the workers.

| Request | Previous local rule | Selected rule |
| --- | ---: | ---: |
| Deployment compatibility and capacity | 0/5 | 5/5 |
| Client compatibility and delivery capacity, explicitly independent | 3/6 | 6/6 |
| The same client and delivery checks phrased as one readiness question | 0/5 | 0/5 |
| The same version check in two registries | 0/5 | 0/5 |
| The same compatibility check in two locations | 0/4 | 0/4 |
| Two quick lookups | 0/2 | 0/2 |

**Complete runs.** A packaged extension in a simulated editor host completed seven matched pairs, one explicit direct run and an eight-file coordinated edit with review. All 16 met the requested result and scope checks. Verified answers against file contents, including which value was actual and which was required. Accepted the field label “actual API” and a time with no space before its unit after checking both answers against the source. A separate check rejected swapped quantities and non-violations. Checked all 20 saved edits, Review and Undo. The optional reviewer saw the eight actual saved files. Each cell below represents one run, including all workers. The two longer conversations each include two follow-ups that explicitly requested a fresh read.

| Conversation | Requests, previous → selected | Total tokens, previous → selected | Largest parent input, previous → selected |
| --- | ---: | ---: | ---: |
| Deployment, then unrelated files | 9 → 15 | 58,333 → 41,133 | 9,035 → 2,987 |
| Client and delivery, then the same files | 9 → 16 | 53,517 → 42,717 | 10,074 → 4,750 |
| Five other matched tasks combined | 17 → 17 | 44,315 → 45,102 | 5,061 → 4,964 |

The two splits together spent 57,894 tokens through the initial answers versus 40,375 directly. Their later turns spent 25,956 versus 71,475. Counting all three turns, the splits used 25% fewer tokens. The direct conversations reported 61,301 cached tokens and the split conversations 8,956. At the rates in effect during the test the split conversations cost an estimated 42% more with those hits, or 18% less if every input token were priced at the regular rate. The measured request intervals totaled 91 seconds with workers and 60 seconds directly. The five other tasks stayed direct in both builds. Timing varied substantially even for similar requests. These few fixtures do not establish typical cost or latency.

**Limits.** This round used 185 live requests and 514,549 tokens including the first-response probes. Only one of the 25 worker requests reported a cache hit. Each worker starts with a new conversation. Neither parent Resume nor another assignment restores the worker's transcript. The follow-ups required rereads and did not test a resumable worker. Revisit the choice if the workload favors short tasks, frequent cache hits or many questions about the same files.

**Reliability.** The final changes after the live runs affect incomplete replies and same-reply file changes. A skipped move protects both endpoints from resets, and saving only a companion file cannot authorize moving the original. Interrupted replies retain usable reads and defer changes. Tested these branches offline. Replayed all 62 recorded responses from the nine complete runs with the selected instruction against the corrected runtime. Operations, answers, saved changes, Undo and usage agreed. This replay checks the runtime with fixed answers. It cannot measure a new model decision.

### SIM-038 — Return related work to an eligible Tool worker (2026-12-17)

**Scope.** Tool delegation, context reuse and cost. Kept with limits. The previous local build started each worker with an empty conversation. I expected returning workers to read fewer files and receive more cached input on follow-ups. Resending a long conversation can increase the total token count and cost.

**Choice.** In `src/prompt.js`, tell the model to start worthwhile independent jobs immediately, keep routine batches direct, use the latest list and give a returning worker only the new assignment. A verified worker can return alone. New unrelated work starts fresh. The engine, panel and `src/worker-threads.js` check the current route, permissions, parent receipts and files. A worker's history stays in memory in one window. Reusing it carries no cache guarantee.

**What changed during the trial.** The first instruction let the model classify six routine file changes as substantial. Over three passes it launched six assignments, made 20 requests and used 100,506 tokens. The previous direct run needed seven requests and 57,788 tokens. Dropped that wording. Added a concrete test for work that fits in one batch of reads and one batch of edits. The final run kept those changes direct. The first instruction did cut reads from 32 to eight on an explicitly parallel job. Both versions kept a nine-file module switch direct when there was no request for parallel work. A follow-up trial naming eight files also stayed direct in both builds. Clarified which list to use when old lists remain in a cached prefix.

**Live method.** Ran packaged code in a simulated editor on disposable synthetic workspaces. One Tool model handled the parent and all children at low effort. Started each conversation with a fresh chat. The harness checked the saved JavaScript text with line endings normalized and compared complete parsed JSON values after every pass. It also checked file boundaries, parent and worker usage, the actual diffs and Undo in reverse order. Read-only answers required the exact file and value pairs. Across all trials, 75 of 75 passes in 20 conversations met their checks. All 431 edit calls succeeded. There were 346 requests with 2,480,403 input tokens, including 1,347,688 reported cached, and 152,967 other tokens by subtraction. Completion counts accounted for 100,989 of those. A reliable separate reasoning count was unavailable.

**Matched runs.** Each row compares the previous build with the last measured run using the selected instruction. Input includes cached tokens. Generated counts include the difference between total and input. Counts include parent and workers.

| Synthetic conversation | Requests | File reads | Input | Cached | Generated |
| --- | ---: | ---: | ---: | ---: | ---: |
| Two independent bugs, 12 files, four passes | 36 → 30 | 48 → 12 | 175,878 → 205,082 | 60,175 → 122,246 | 14,995 → 13,452 |
| Eight large settings files, parallel work requested every pass | 32 → 26 | 32 → 8 | 191,041 → 211,706 | 75,449 → 118,238 | 11,319 → 10,332 |
| Switch modules, parallel work requested only on the first pass | 16 → 25 | 15 → 9 | 97,886 → 117,431 | 48,486 → 45,658 | 5,829 → 8,019 |
| Six routine files, three passes | 7 → 7 | 6 → 6 | 53,652 → 53,823 | 33,462 → 34,044 | 4,136 → 4,040 |
| Three historical lookups across eight files | 4 → 4 | 8 → 8 | 44,896 → 45,309 | 14,083 → 26,616 | 1,613 → 1,310 |

**Interpretation.** For the two bugs the model chose parallel editors on its own. On each of the first two rows, two workers returned six times in total, with no model file reads on the three later passes. Solder still checked files locally. With the reported cache hits, these conversations cost an estimated 19% and 14% less than starting fresh workers, respectively. The follow-ups alone cost 26% and 25% less. Without any discount, the same usage would make the complete conversations 9% and 6% more expensive. A repeat of the two bugs with the same instruction used 30 requests and 218,424 tokens, with 114,999 cached.

In both module-switch trials the model brought back the checkout editor alone, paired the earlier interface editor with a fresh retention editor, then brought back checkout and retention. The earlier build did the follow-ups directly. Returning workers cost an estimated 41–44% more here. The two direct-only rows show how much hit counts can vary without any change to delegation.

**Direct controls.** Forcing direct work on the two bugs took 11 requests and 130,929 tokens. The eight-file task with the parallel requirement removed took nine requests and 147,660 tokens directly. Both direct controls cost less than either parallel approach and finished sooner. Across all trials 33 of 36 returning assignments reported a cache hit on their first request back. No first request of a fresh worker did. Later steps of fresh workers also received hits. Neither the hit rate nor the timings predict results on other projects.

**Reliability.** Replayed 167 responses from nine conversations using the selected instruction offline after fixing stale lists, receipt retirement, accounting, same-turn refusals and contradictory empty notices. All reconstructed messages and tool schemas matched the corresponding tested builds after normalizing worker IDs. Also exercised 28 scripted passes across three modules. All 147 edits could be reviewed and undone. Returning workers saw the immediately preceding edit for each of 138 follow-up changes. This tests continuity with fixed decisions. It does not measure model choices, throughput or savings over 28 live passes.

**Revisit when** the mix shifts toward single-module maintenance, the provider's cache behavior changes, worker histories grow beyond these fixtures, or a different model chooses workers on routine edits. Compare against direct work and fresh workers, and keep the correctness checks independent of delegation.

### SIM-039 — Reconsider each follow-up before resuming a worker (2026-12-17)

**Hypothesis.** A worker may know the files but still need more context and requests than the main model would need for a routine change. A request for parallel work on the first pass can carry over unnecessarily.

**Change.** Ask the parent to handle routine changes itself when one batch of reads and edits suffices. Resume a worker only for context that would take several steps to reconstruct or when specifically requested. Preserve explicit parallel work on the requested passes. Give a new worker the exact targets and inputs. Worker rule 4 refreshes an older saved delegation prefix once. The admission rules, worker memory and permission checks are unchanged.

**Trial.** An intermediate instruction kept the routine follow-ups direct, with 16 and 22 requests on the two module-switch tasks. On the two-bug task, however, an assignment omitted inputs. The model needed a correction and made 22 reads instead of 12. The solution passed but estimated cost rose by 7%. Dropped this wording and restored the explicit one-batch guidance. Kept the version that spelled out what workers need from the parent.

**Measurement.** Compared clean packaged builds against the previous resumable-worker build. One Tool model at low effort, synthetic files, fresh chats, normal caching and no forced routing. The table pairs the first measured final conversation with each available matching baseline from this round. Input includes cached tokens. Generated counts use total minus input, including any reasoning. Cost estimates use the provider's reported cached input and the rates in effect for this experiment.

| Conversation | Requests | Worker returns | File reads | Input | Cached | Generated | Estimated cost change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Nine files across three modules, four passes | 25 → 16 | 4 → 0 | 9 → 15 | 116,798 → 101,481 | 46,685 → 34,026 | 8,059 → 5,842 | −13% |
| Same rotation across seven passes | 39 → 22 | 8 → 0 | 9 → 15 | 226,932 → 196,392 | 124,656 → 114,135 | 11,449 → 8,734 | −21% |
| Two independent bugs across twelve files, four passes | 30 → 30 | 6 → 6 | 12 → 12 | 203,311 → 213,267 | 118,772 → 110,806 | 13,357 → 14,623 | +15% |
| Eight large files, parallel work requested each pass | 26 → 26 | 6 → 6 | 8 → 8 | 211,446 → 212,993 | 124,532 → 137,452 | 10,353 → 10,434 | −7% |

**Result.** All 110 file changes on each side of the four pairs passed saved-state, Review and Undo checks. The first two tasks asked for workers on the first pass only. Both started a pair, then the revised model handled the rest directly. Its four-pass repeat also took 16 requests, with 15 reads and no worker returns. Both larger jobs reused both workers for every later pass. For the same 19 user turns, 120 requests became 94 and 38 reads became 50. Estimated combined cost fell 6%, or 5% when charging all input at full price. The sample is small. Cache variation and generated tokens can reverse a saving even with the same routing.

**Controls.** Six routine files stayed direct in seven requests and three historical lookups stayed direct in four, matching SIM-038. The entire round covered 14 conversations, 63 turns, 305 model requests and 337 verified file changes including trials and repeats. Separately, 72 scripted upgrade scenarios and a 28-turn scripted run with 46 worker returns checked cache continuity, saved edits and recovery. These scripted checks say nothing about provider cache hits.

**Revisit when** real follow-ups show unnecessary file reads, repeated setup or workers being skipped on genuinely independent investigations.

### SIM-040 — Explicit test approval and direct follow-ups (2026-12-17)

**Hypothesis.** A Tool parent with a narrow test action can check its edits and explain failures without shell access. A missing action, a refusal or skipped tests should never become a claim of success.

**Change.** Offer `run_tests` only when local execution is available. Require a separate call for named, saved tests. Request approval by default, with optional repeats of the same command in the same chat. Keep eligibility out of the stored base prefix. Give the model counts on success and bounded, untrusted output on failure. During review, ordinary logging obscured the counts, expected failures crowded out a genuine assertion and the original instruction omitted the runner's permission limits. Fixed the parser and the failure excerpt, and clarified the tool description before repeating the trial.

**Live trials.** One Tool model at low effort. Across both wordings, 13 fresh synthetic conversations, 39 turns and 83 requests. The model used real tool calls against the packaged chat engine. A controlled host supplied approval decisions and recorded results from fixed arithmetic tests only when the requested files and saved implementation matched. No model-generated code was executed in these live trials. Each saved change was reviewed and undone. Actual local process execution was checked separately.

| Scenario | First trial, requests | Revised trial, requests | Observed result |
| --- | ---: | ---: | --- |
| Failure, correction and reruns with repeats | 9 | 9 | Two failures, one operator changed, two passes, a repeat, then three passes across two files. Two approvals for four calls. |
| Same steps with single approvals | 9 | 9 | Four approvals. Same saved change and counts. |
| Decline, new task, unrelated question | 5 | 5 | Reported unrun, waited for the new task, then answered without further execution. |
| Same test name in scratch and workspace | 6 | 6 | Separate approvals. Reused only the scratch permission on returning to scratch. |
| All skipped, then passing | 6 | 6 | Distinguished zero passes from two passes. |
| Previous build and disabled setting | 5 and 4 | — | The previous build made the requested edit and marked tests unrun. The disabled control supplied a manual command. |
| Explain permissions, then check one file | — | 4 | Identified a write restriction, left the code unchanged and reported the requested arithmetic result. |

**Trade-offs.** Offering or withdrawing testing can interrupt prefix reuse. Keep the tool unavailable when permission changes. Changing the selected tests invalidates repeat approval. Changes to imports can affect future runs. Trust and review the code separately. A test permission limit does not make arbitrary code safe. Revisit if real tasks misread failures, request unnecessary execution or fail to distinguish new tests from changes to the implementation.

**Additional routing controls for SIM-039.** On the same two-bug prompts and synthetic files, `/direct` from the start used 11 calls, 12 reads, 123,555 input tokens, 96,217 cached and 8,730 generated. Automatic routing used 30 calls, the same 12 reads, 213,267 input, 110,806 cached and 14,623 generated. Both saved and reversed 24 file changes. The direct run estimated 58% less cost. Neither approach needed a file read after the first pass. Later passes took two calls each when direct and six each with returning workers.

A separate cold control restored the first delegated pass's files, reports and parent-visible text with normalized call IDs and no provider metadata. Switched only the second pass to `/direct`. The no-attempt assertion failed. The model requested two unavailable returns. The engine refused both, started no workers and completed all six edits in four parent requests with ten reads. Resuming the already warm workers took six requests and zero reads. It estimated 16% less cost with reported cache hits, but 29% more at full rates. This is one reconstructed comparison. The two histories had different cache conditions. Starting direct can be economical when all context fits together. Changing routes later can require recovering evidence already held by workers.

### SIM-041 — Prefer native tools when project commands are available (2026-12-17)

**Hypothesis.** A writable Tool parent can run checks and finite apps while using the editor's tools for file work. The command should travel alone so the user can inspect it before anything starts. Keep the dedicated Node.js runner first for the tests it supports.

**Method.** One live Tool model at low effort in fresh synthetic chats with the packaged engine. A controlled host supplied decisions and recorded results for fixed arithmetic programs only when the requested arguments and saved fixture matched. Search, symbols, file lists, diagnostics and diffs used fixture data. We checked actual saved edits, review, Undo and the request totals. The live loop did not execute generated programs. Separate local checks covered real execution.

| Build and changes | Chats | Turns passing strict checks | Model requests |
|---|---:|---:|---:|
| 0.7.0 control | 5 | 12/12 | 28 |
| First wording | 11 | 24/27 | 69 |
| Explicit single call and policy rule | 17 | 42/43 | 116 |
| Same rule, specific refusal reasons | 20 | 42/43 | 109 |

**What changed.** On both initial Python reproductions the model put a read and a command together. The engine refused the command before approval. The model retried successfully. On a manual-only question it suggested an unnecessary policy override. Made the single-call requirement explicit in the system and tool description and told the model to respect policy in its suggestions. Four further Python trials used ten requests each, down from eleven. Each ran the check before the fix, after the fix and again on request. Granting repeats reduced three approval cards to one. It did not reduce model requests. Neither revised manual answer suggested overriding policy.

**Results.** The three candidates made no execution requests in 33 turns asking for file work, inspection or a manual command. Across 86 turns under the revised instructions, all 44 general command calls were separate. The host supplied 38 results including 12 remembered repeats. Two requests were declined. Four were refused before approval for a missing executable, a Windows batch launcher, an unsaved input or an unavailable folder. The model reported those four checks unrun. In both revised dual-runner trials it chose `run_tests` for the built-in test and `run` for the app. In two further trials it explained a denied write without switching to general execution.

**Scoring and limits.** One early discovery trial fixed the source before checking it. The grader originally required a failing run first even though that task asked only for verification after the fix. We retained the miss and accepted either order for subsequent discovery trials. Tasks explicitly requiring reproduction kept the original rule. All three longer trials reproduced the failure, fixed the operator, verified the new value and updated the README after a pass. Twice the fixture rejected a proposed documentation line missing the final period. Both retries saved the exact text. We counted both extra attempts as strict misses. A real editor would accept punctuation differences. These are observations on small fixtures. They cannot predict how often a model will pick a command on another project.

**Local check.** In a real editor with an isolated profile, a fixed script matching eleven recorded tool calls from four turns reproduced the wrong total of 4, saved the fix and documentation, verified 10 twice, started a small app, wrote a regression test and ran it. The five commands used three approvals and two repeats. Separate checks covered changed script contents, steering, a queued approval across a chat switch, simultaneous commands, Stop, policy and Undo. An external program's writes remain outside Undo. Changing which tools are eligible can cost a cache hit.

**Follow-up with the same instructions.** A further 13 fresh chats passed 32 of 32 turns in 86 requests. Two four-turn trials specified the exact documentation line in its own paragraph, including the period. Both reproduced the failure, saved the fix, passed the check before writing the README, checked the fix again, launched the app and inspected the diff and diagnostics. They used 14 and 13 requests. The one-time and remembered approval variants of the shorter Python task again took ten requests each. In a conditional task, the model chose `run_tests` first and requested the app only after a pass. When the restricted test failed, the model skipped the app.

**Long logs.** Keeping only the start and end of a long log lost a failing test between 6,700 passing lines. On a nonzero exit, look for test and compiler failures first, then more general error lines. Keep the original tail if a generic warning already appears well inside the start. With the revised 5,999-character excerpt, the model named the failing test, gave the correct actual and expected values and reported both gaps without reading the source. The final local selection returned the same bytes for this fixture. The three conditional and log cases matched four calls checked separately in the editor with fixed programs. Another log with a different format may still lose relevant output.

**Combined observations.** Across the candidate trials, 42 turns dedicated to file work, inspection or manual commands produced zero execution requests. The revised instructions passed 116 of 118 turns across 50 chats. All 64 general command calls came alone. Of those, 57 received controlled results including 18 remembered repeats, three were declined and four were refused before approval. The two documentation retries above remain strict misses.

### SIM-042 — Offer project commands without a user setting (2026-12-18)

- **Scope:** Universal guardrail (availability only)
- **Lane:** Tool
- **Status:** Kept. Not live-measured
- **Change & rationale:** At the owner's request, `run` no longer needs the `solder.enableRun` opt-in. Every eligible request from a writable, interactive Tool parent in a trusted local workspace offers it while `AllowRun` and `AllowTestRuns` allow (`commandsEnabled` in `src/panel.js`). The retired setting is neither read nor written. The texts in `src/prompt.js`, the tool definition and the SIM-041 eligibility rules are unchanged, as are card approval of each new command, exact-repeat grants, Decline, Forget, Stop and the fail-closed policy checks. Only the share of requests that carry the tool grows.
- **Predicted vs. measured:** No live model run was made for this change. SIM-041's trials already offered `run` on every eligible request, so behaviour per request should match them, including no execution request in the 42 turns about file work, inspection or manual commands. Each eligible request now carries about 1,300–1,400 more characters (about 340 tokens at four characters a token). A warm cached chat can miss the cache once when the tool first appears. Checked offline only: unit tests and real VS Code checks with scripted clients.
- **Revisit when:** real chats show command requests for work the native tools cover, unwanted cards in chats that never needed a command, or the added tokens matter on a metered gateway. A per-chat switch would then be the first thing to consider.

### SIM-043 — Keep the execution tools on the cached prefix across turns (2026-12-19)

- **Scope:** Cost / quota tuning
- **Lane:** Tool
- **Status:** Kept. Shipped in 0.9.2 without a live run, by the owner's decision of 2026-12-19. Checked with scripted offline sessions only; the live run is still owed
- **Failure mode:** `run` and `run_tests` were attached only while the current task could use them. A `/plan` or review turn, a personal note, an inspection, coordinated work and the rest of a task after a decline dropped both tools and rewrote the first line of the system prompt (about 1,380 characters, some 345 tokens), so the provider's cached prefix missed on the whole conversation going into such a turn and again coming out of it. SIM-042 expected one miss per chat; a `/plan` then "do it", or a decline then the next task, cost two each time. The panel dropped them for plans, notes and inspections as well as the engine.
- **Change & rationale:** Whether the tools are offered is decided by the chat alone: a writable, interactive Tool parent, not a worker, Assist model or read-only mode, under the same policy and settings (`offersExecution` in `src/engine.js`; `commandsOffered` and `testsOffered` in `src/panel.js`). Permission stays per task and is checked where it was (`mayExecute`, and the panel's `commandsAllowed` and `testRuntime` before anything is planned). A call on a task that may not run is refused with that task's reason (`taskRefusal`): `TEXTS.readOnlyTurn` on a plan or review, `RUN.declined` or `TESTS.declined` after a decline, and `RUN.unavailable` or `TESTS.unavailable` on a note, inspection or coordinated turn. No text in `src/prompt.js` changed; existing refusals are used in new places, as `delegate` and `edit_file` already stay listed on turns that refuse them.
- **Predicted vs. measured:** Predicted: no cache drop at a plan, review, note, inspection, coordinated or decline boundary; at most one wasted round trip, at cached rates, when a model asks to run on such a turn. Measured offline only, with scripted clients: a cached chat of normal, `/plan`, normal, a declined run and the next task changed its system prompt and tools on 4 of 6 requests before and on 0 of 6 after; a longer script adding note, inspection and coordinated turns keeps both byte-identical on every request. Live run owed: `/plan` then do it, and a decline then the next task, on two models, checking cached tokens and the absence of `Cache drop` lines in Copy diagnostics, and whether either model asks to run on the plan turn.
- **Revisit when:** a live run shows a model asking to run on plan, review or note turns more than now and then, or treating the refusal as a reason to retry; or a gateway stops discounting cached prefixes, which would remove the reason for the change.

### SIM-047 — General PowerShell `run` tool, Decline-with-note, batchable `run`, uncapped Tool rounds, and edit-miss anchor context (2026-12-20)

- **Scope:** Universal guardrail + developer ergonomics
- **Lane:** Tool
- **Status:** Kept. Checked offline (unit tests + VS Code integration checks); live run against a capable frontier tool-calling model recommended
- **Failure mode:** The previous `run` tool (`program`/`args` + 900 lines of static allowlists, manifest hashing, and stripped env) blocked everyday Windows workflows (`.cmd`/`.bat` shims, pipelines, proxies, virtualenvs), banned all further commands for a task on a single Decline without letting the user explain why, rejected `[edit_file, run]` batches, truncated logs at 6,000 chars, and artificially halted coherent multi-step Tool runs at 30/50 rounds. Additionally, `edit_file` misses where a boilerplate line (such as `}`) matched returned early without running the fallback anchor search.
- **Change & rationale:**
  - `src/command-runner.js`, `src/prompt.js`, `src/engine.js`, `src/panel.js`, `media/panel.js`, `media/panel.css`: Replaced static-policed `program`/`args` with a general `{ command, cwd?, timeout_seconds? }` PowerShell runner (preferring `pwsh.exe`, falling back to `powershell.exe`) with pre-stat UNC/network-link rejection, lock-time `cwd` re-resolution, UTF-8 output, faithful native/cmdlet exit codes via `$host.SetShouldExit`, preserved `process.env`, 24,000-character excerpts (2 MiB cap, with multi-run batch budgeting), and honest detached-child reporting on Stop/timeout. Every `run` command can be remembered per chat by `(command, resolved cwd)`. Declining a `run` card declines only that command, returns the user's optional reason directly to the model, and skips remaining unrun calls in the same reply cleanly. Removed `RUN.separate` so `run` executes sequentially in mixed batches (`[edit_file, run]`), invalidating the batch read-dedup cache after a `run` executes and skipping remaining unrun calls if the user steers during `run`. Deduplicated native-first guidance in `src/prompt.js`, clarified PowerShell `;` (independent statements) vs `if ($?) { ... }` / separate calls (dependent steps), fixed `resumeLimit(Infinity)` wording, and kept `RUN.tool` stable on the cached prefix.
  - `src/tools.js`: Trimmed noisy routine config files (`pytest.ini`, `Directory.Build.props`, `.npmrc`, etc.) from `needsApproval`, keeping `.git`, `.vscode`, `*.code-workspace`, instruction files, `.solder`, outside-workspace, unsaved buffers, and deletes. Allowed `notFound()` to fall through from non-telling boilerplate hits into token-overlap and an unambiguous non-keyword nearby-anchor fallback returning bounded numbered lines.
  - `src/engine.js`, `src/panel.js`, `src/settings.js`, `package.json`: Defaulted Tool-lane `maxRounds` to `0` (unlimited / `Infinity` in `Engine._roundLimit`), keeping Assist limits, subagent limits, per-reply `MAX_BATCH`, compaction, approvals, Stop, and Undo intact.
- **Predicted vs. measured:** Predicted: fewer wasted retry turns on Windows commands and edit misses, zero artificial mid-refactor round-cap stops, and better user steering on declined commands without breaking prompt-cache prefix stability. Measured offline: full unit suite (normal and 8.3 short `TEMP`), build/workflow/leak checks, and real VS Code integration checks (`node check/run.js`) all pass; no live model run made yet (recommended before publishing).
- **Revisit when:** Live model runs show runaway Tool-lane loops needing a soft nudge, over-eager `run` usage where native tools fit better, or PowerShell quoting friction needing a prompt tweak.

### SIM-048 — Optional project memory on Tool and Assist (2026-12-21)

**Hypothesis.** A short, turn-specific request for one optional final line lets the coding model record a firm decision or a discovery backed by a file it just read. A few relevant observations on the user message can help a fresh chat without changing the system prompt or tool definitions. Unbilled Assist can identify redundant observations from a small sample alone.

**Offline result.** Scripted gateway tests learned a decision on Tool, recalled and corrected it in a fresh Assist chat, omitted it in a different project and dropped the held session after Forget. Private notes stayed separate. The five-turn review accepted no change, skipped unchanged evidence and an unavailable model, yielded to a new chat request and Stop, rejected a late change after a competing correction, and consolidated an older duplicate. A real isolated VS Code check with scripted replies linked a read to a saved file, omitted the finding after dirty and saved edits, then recalled a reviewed correction.

**Limits.** No live model or billing test. These checks establish the request and storage behavior only. Before release, try a capable tool-calling model and an Assist model on synthetic projects to measure proposal quality, recall relevance, formatting compliance, session carry-over cost and false consolidation.

**Follow-up — recovering a decision the parent missed.** The first review prompt could only select a duplicate. The revised prompt asks Assist to select a numbered recent user sentence for a new or corrected decision, select a duplicate or explicitly do nothing. The hypothesis is that selecting the exact sentence can recover a missed decision without asking the reviewer to invent a summary. The opt-in explains this additional sharing. In the scripted gateway test the parent sent no proposal. After five completions the reviewer saved a semicolon decision, a fresh chat recalled it, a later review replaced it with tabs and the next fresh chat received only the new advice. Pre-consent, attached, credential-like and other-project text stayed out of the review. A late save after Forget was discarded. This does not measure live decision selection or the precision of the sentence filter.

### SIM-049 — Separate personal preferences from project evidence (2026-12-21)

**Hypothesis.** Letting a model select a screened, user-written preference can support new projects while keeping code and project discoveries local. A single shared recall limit and a scope-aware review should avoid a second background request.

**Change.** In `src/prompt.js`, offer the parent a personal topic proposal only when the new message has an eligible first sentence. The host supplies the sentence verbatim. Mark eligible candidates for the same five-turn review and require a separate personal selection. Treat all recalled observations as secondary to explicit instructions and project exceptions.

**Measured offline.** Scripted Tool and Assist chats carried a PowerShell preference to a fresh project while honoring a local exception and a written rule. Three total matches fit in one request. The existing project reviewer received no personal candidate before separate approval. One combined review selected a missed UI preference and a later personal-only review corrected it. Peer Forget won over late foreground and background saves. An isolated VS Code check recalled a preference in a second folder while keeping a file finding and manual note in the first.

**Limits.** No live model or pricing test. Revisit the sentence filter, topic reuse and prompt length if ordinary preferences are missed, unrelated preferences travel or corrections produce duplicates.

### SIM-050 — Maintain a specific automatic memory while coding (2026-12-21)

**Hypothesis.** Showing update dates and asking the active model to check observations against current evidence should help it correct outdated advice during ordinary work. A changed file or an old date alone cannot justify removal.

**Change.** The Tool and Assist suffix allows one proposal per successful answer. A current user reversal can retire a matching observation. Personal reversals require explicit general scope. A parent read can bring one outdated finding into a free slot for verification. The model can refresh it or quote direct retirement evidence from that read. The host checks the target revision, current consent, protected edits and supporting evidence. No extra chat request runs.

**Measured offline.** Scripted chats retained independent saves during cooldown, corrected a recalled decision, rejected a negated reversal and honored a local exception without deleting a personal preference. A correction and Forget each beat a late reply. In isolated VS Code, a changed source stayed out of normal recall. After reading it, a fabricated passage failed, a same-text refresh kept the original identity and a literal retirement statement allowed removal. A separate synthetic index built 82 entries in batches of 32, 32 and 18, followed by a question alone.

**Limits.** Scripted responses test delivery and checks. They do not measure live model judgment, semantic accuracy or compliance with the final-line format. A model can misinterpret a statement or miss a change. Inspect the memory chip and use Correct or Forget when needed.

### SIM-051 — Targeted memory operations during a coding turn (2026-12-22)

**Hypothesis.** An explicit lookup and a versioned replacement can recover a changed decision when a short follow-up misses the original topic. Restricting writes to current evidence and returning validation feedback should reduce accidental relearning. Checking the fitted request or held session should keep a needed entry available across compaction.

**Change.** Offer Tool three native operations and Assist a reserved JSON line. A final-answer shortcut shares the commit validator. Hold one accepted change until the answer completes. Keep automatic selection at three total, screen review candidates and require closer content agreement for consolidation.

**Measured offline.** Scripted panel sends on both lanes replaced an exception through search and read when the old wording did not match, then removed it and recalled the personal default in both folders. Repeated and conflicting calls, stale references, Stop, a failed dispatch, an omitted quote after compaction and a file change during another decision were exercised. A temporary loopback Chat Completions stream carried three native schemas on Tool and none on Assist. A repeated question contained one exact copy on stateless requests and zero extra copies on held Assist. A simulated 502 restored one on cold carry. The isolated editor knowledge check exercised dirty and changed sources and explicit correction.

**Limits.** Scripted results measure delivery and validation only. No live model ran. Lookups consume steps, Assist restarts after an operation and ephemeral suffixes may cost prefix reuse. Measure model adoption, grounding errors, extra steps and cache impact on synthetic projects before release.

### SIM-052 — Distinguish a current memory from a quote (2026-12-22)

**Hypothesis.** A versioned row should resolve an ambiguous quote. A terminal conflict response should avoid sending the model back to an obsolete snapshot. A new message during a memory operation should take precedence, and a named withdrawal should work even after a file loses the relevant line.

**Change.** Combine lookup and recall by row identity. Reuse matching held Assist context. Keep the private operation out of chat and deliver a queued message in the current turn. Check restrictions before extracting preferences, require a named withdrawal and tell the model when a source line is needed.

**Measured offline.** On loopback Tool, stateless Assist and held Assist, a quoted option previously replaced an explicit read with a placeholder. All three now return the full row. A steer previously appeared zero times in the next request and now appears once. Both kiosk restrictions stayed out of personal memory. A peer correction returned a terminal conflict and won over the stale write. The isolated editor check retained a vanished finding on a routine read and removed it after an explicit withdrawal and fresh read.

**Limits.** Scripts verify requests and resulting state, with no live model evaluation. A quoted phrase can occur again in the authoritative row. Check real model behavior and request costs before release.

### SIM-053 — Pause automatic memory across both chat lanes (2026-12-22)

**Hypothesis.** Checking one application switch before opening a memory turn and again before dispatch and save should let users pause learning and recall without erasing prior approvals. A held session that saw a memory must lose that authority across a pause.

**Change.** Invalidate pending turns, review candidates and held memory sessions on switch changes. Keep all automatic memory tools and prompts out of disabled requests. Strip unsolicited native memory calls and reserved final control lines before storing model replies.

**Measured offline.** A scripted gateway could previously put an unoffered memory command in history on both lanes. Across 60 loopback requests split evenly between Tool, stateless Assist and held Assist, no such command survived or triggered an extra call. A fenced example and the typed question survived. With two approved entries, default-off sent zero, enabling sent both, a matching held session repeated neither and an off/on cycle supplied both afresh. A staged write did not survive the cycle.

**Limits.** No live model run. Recheck if session handling, reply framing or policy refresh changes.

### SIM-054 — Keep memory current across later decisions and steers (2026-12-22)

**Hypothesis.** Project choices can occur after the opening sentence. An ordinary steer changes the task but can still use authorized memories. Attaching transient context to the latest Tool result should preserve earlier reads on the next request.

**Change.** Screen project statements before extracting a clause. Keep personal screening on the first sentence. On a delivered steer, discard pending changes and retain current lookups unless explicitly opted out. Place transient Tool context after the latest result on the outbound copy. Preserve inline marker mentions and explain rejected mixed calls, stale waits and the general scope needed for personal retirement.

**Measured offline.** On a synthetic set of 72 scripted proposals, accepted valid changes went from 20/35 to 35/35. Incorrect acceptances fell from 10/37 to 0/37. Tool, stateless Assist and held Assist kept recall across a steer and discarded pending changes. A five-turn review received both later project statements without the unrelated text. After six large reads with three automatic matches, the common byte prefix of the Tool request and the next turn grew from 4,007 to 366,053 bytes. Moving the suffix also gives up a small amount of shared text between ordinary reads.

**Limits.** This is a development set, with no live model or billing measurement. Recheck with actual model behavior and cache metrics before drawing cost conclusions.

### SIM-055 — Keep the source of a memory decision intact (2026-12-22)

**Hypothesis.** Screening the original message before splitting it should keep pasted or attributed instructions out of both foreground saves and optional review. A subject followed by “should” can express a project standard. A named withdrawal should still work alongside a cleanup task.

**Change.** Check for quotation, code and paste markers before extracting project statements. Keep tentative withdrawals and personal preferences under stricter checks. For “drop” and “remove”, require a named rule with a unique matching project subject. Ignore an introductory “now” when checking the next sentence for a replacement.

**Measured offline.** The SIM-054 development set was narrower than the independent reviewer’s unseen wording. In 35 additional scripted cases per lane, Tool, stateless Assist and held Assist each improved from 22 to 34 expected outcomes. In each five-turn review, the only candidate was the timestamp standard. Previously four pasted or attributed statements reached review and the standard was missed.

**Limits.** These scripts supply the model’s proposal. No live model ran. A message mixing a pasted block with a real decision can be skipped. The composer trims leading whitespace, so indentation alone on the first line cannot identify code. Revisit with new examples of ambiguous evidence or unintended saves.

### SIM-056 — Distinguish project labels from requests to analyze text (2026-12-22)

**Hypothesis.** An inline “Decision” or “Rule” can introduce a user instruction. An analysis request before a line break can instead introduce borrowed text. A short reason that a named rule is obsolete need not change the subject of the withdrawal.

**Measured offline.** In 30 targeted scripted cases per mode, Tool, stateless Assist and held Assist each missed five intended changes and accepted four unintended ones before the change. All 30 matched expectations afterwards. Each five-turn review received only the labelled decision where it previously received two borrowed lines. The original message still controls scope, consent and withdrawal checks.

**Limits.** No live model ran. Unmarked pastes without an introduction may be indistinguishable from user instructions. An analysis request can also cause a real decision on a later line to be skipped. Revisit with observed examples before broadening the checks.

### SIM-057 — Plain-language command explanation on `run` approval cards (2026-12-22)
- **Scope:** Universal guardrail + developer ergonomics
- **Lane:** Tool (`PINNED` → `50f80690de9b1ed9`; `ASSIST_PINNED` unchanged — Assist cannot run commands)
- **Status:** Kept (offline unit + isolated VS Code webview checks; live model run recommended before release)
- **Failure mode:** `run` approval cards showed the literal command and working folder, forcing the developer to decode unfamiliar flags, pipelines, or scripts by hand before approving.
- **Change & rationale:** Added `explanation` to `RUN.tool` in `src/prompt.js` (marked in `required` alongside `command` so tool-calling models supply one short concrete plain-language sentence including material changes or external effects in the same tool call with no extra round trip; updated `RUN.invalid` wording). Kept `explanation` optional in `validCommand()` (`src/command-runner.js`) so legacy calls and models that omit it keep working without retries, normalized it via `normalizeExplanation()` (control/BiDi stripping, single-paragraph whitespace collapse, 280-char display bound), excluded it from the per-chat Remember key/stamp, passed it per call through `Engine._runCommand` and `SolderPanel.approvalCards`, and rendered it on the `run` approval card (`media/panel.js`, `media/panel.css`) as escaped untrusted plain text prefixed with bold `The model says:` when non-empty (omitted when absent or blank).
- **Predicted vs. measured:** Predicted: ~25 extra schema tokens on `run`-enabled Tool requests (cached on the prefix), zero extra model turns, clearer approval review. Measured offline: unit tests (`test/prompt.test.js`, `test/command-runner.test.js`, `test/command-execution.test.js`, `test/run-command.test.js`, `test/webview.test.js`), full serial Node test suite, and isolated VS Code `node check/run.js` command/webview checks pass. No live model run made yet (recommended against a capable frontier tool-calling model to confirm explanation quality and brevity).
- **Revisit when:** Live model runs produce overly verbose explanations, repeat the raw command verbatim instead of explaining effects, or omit `explanation` despite the required schema field.

### SIM-058 — Verify clean editor edits across timestamp changes (2026-12-23)

**Hypothesis.** A stable file identity and matching raw bytes, checked again after a timestamp change, should let a clean edit complete once. An unreadable or inconsistent disk copy should stop the edit. Naming the file and distinguishing a dirty buffer from an uncertain save should make recovery clearer. Tool result samples changed the prompt fingerprint to `1397807d616b104b`.

**Measured offline.** Scripted Tool and Assist turns in isolated Windows VS Code saved timestamp-only edits once, including a touch during the buffer change. Undo restored the originals. Injected read errors and same-size stale reads stopped before applying. A conflicting writer or file replacement during apply left the editor dirty, preserved disk and showed **Check unsaved edit**. A separate simulation with stale path reads throughout reproduced a missed external edit until the pre-apply comparison read through a checked handle.

**Follow-up.** A stale path read and unchanged timestamps hid a writer during apply. Checking an opened handle again before saving preserved that writer in both lanes. In the isolated editor, a stable zero-ID file saved while a touch on that provider stopped before save. Ordinary Undo completed on a touch and reported the unsaved buffer on a real conflict. One simulated mapped edit went from six content reads and 53 target real-path lookups to five and 41 by reusing the initial digest and resolving editor aliases only when needed.

**Limits.** Local files and simulated share paths only. Consistently stale bytes and metadata across all observations can hide a writer. No live provider ran. Check model recovery on Tool and Assist before release.

### SIM-059 — Mid-batch steering pause, bounded memory rejections, Windows argument/path normalization, PowerShell 5.1 stream guidance, and memory cache diagnostics (2026-12-26)
- **Scope:** Universal guardrail + Windows ergonomics + cache diagnostics
- **Lane:** Both (`PINNED` → `70215d71b7b980c4`, `ASSIST_PINNED` → `9e999a42474b8457`)
- **Status:** Kept (offline unit tests and synthetic gateway measurements; live model run recommended before release)
- **Failure mode:**
  1. Queuing a steer during a multi-call file batch paused `run`, `run_tests`, and `delegate`, but continued executing remaining unstarted `edit_file`/`write_file`/`move_item`/`remove_item` calls, opening new approval cards, and launching lookahead reads in both Tool and Assist.
  2. Under unlimited default Tool rounds (`maxRounds = 0`), repeated rejected `memory_*` operations looped without bound because ephemeral memory pairs do not enter `chat.messages`.
  3. `parseArguments` for `run` and `run_tests` rejected harmless optional `null` fields and equivalent relative Windows test paths (`test\app.test.js`, `./test/app.test.js`), returned generic errors without naming the invalid field or length cutoff, and `RUN.tool` did not note that stdout and stderr are already captured on Windows PowerShell 5.1 (where unnecessary `2>&1` can turn native stderr into exit 1).
  4. `MemoryTurn.learn()` rejected equivalent relative Windows paths (`src\app.ps1`, `./src/app.ps1`, case variants) against verified `read_file` evidence, and `assertion()` rejected clear project rules containing multi-word inline commands in backticks (such as `` `npm test` ``).
  5. Assist `visibleText()` hid ordinary ` ```json ` blocks while streaming and dropped them on mid-stream disconnects; `ChatStore.remove()` refused to delete chats with stale dead-process lockfiles; `_watchCacheDrop` misattributed drops across memory-tool-list changes as unexplained cache drops, while mid-turn steers and active warm-prefix compaction needlessly dropped `MEMORY_TOOLS`.
- **Change & rationale:**
  - `src/engine.js`, `src/prompt.js`: Guarded `startAhead` on `this.steers.length` and skipped unstarted native calls after a steer with `TEXTS.notRunSteered` (plus its first-person `ASSIST_SWAPS` wording), preserving already-started calls, Undo records, settled diagnostics, 1:1 protocol pairing, and distinct Stop (`TEXTS.notRunStopped`).
  - `src/memory.js`, `src/engine.js`, `src/prompt.js`: Added a bounded rejection/step circuit breaker in `MemoryTurn` (suspends after 3 consecutive non-productive rejections or 8 memory steps without new evidence, explains fallback once with `MEMORY.suspended`, withdraws `MEMORY_TOOLS` until fresh workspace tool progress or a steer, and lets the turn finish or stop cleanly); normalized equivalent relative paths in `findSource()` within the verified scope and allowed short single-line inline commands in `assertion()` while keeping fenced blocks, quotes, pastes, shell operators, freshness, and pins enforced.
  - `src/engine.js`, `src/command-runner.js`, `src/test-runner.js`, `src/prompt.js`: Returned `TEXTS.cutOff` on cut-off `run`/`run_tests` calls, stripped harmless optional `null`s (`cwd`, `timeout_seconds`, `explanation`, `scratch`), normalized relative Windows test paths in `testFiles()` while rejecting traversals/absolute/UNC/control chars/duplicates, named the offending field on rejection without altering or guessing `command`, and concisely documented in `RUN.tool` that PowerShell stdout and stderr are already captured (keeping `powerShellScript()` exit semantics conservative with no `$Error` heuristics).
  - `src/assist.js`, `src/engine.js`, `src/store.js`: Taught `visibleText()` and Assist streaming to hold back only ambiguous prefixes and release ordinary JSON/code blocks once non-tool structure is clear while keeping private tool payloads hidden; shared PID-aware `isLockStale()` recovery (never inferring staleness from file age alone while the writer PID is alive) between `acquireFileLock()` and `ChatStore.remove()`.
  - `src/engine.js`, `src/memory.js`: Tracked exact outgoing `memory_*` tool names in `_watchCacheDrop()` so drops across memory-tool changes emit `cache-drop-explained` (`reason: "memory-tools"`) and report separately in `tokenReport()` without inflating unexplained `cacheDrops`; kept all 3 `MEMORY_TOOLS` across mid-turn steers (`learn()` still refuses commits with `MEMORY.steer`) and on warm-prefix compaction only while memory is actively offering native tools (0 memory tools when paused, disabled, read-only, or ineligible); mirrored SIM-023's `!(hasDocs && !p.hasDocs)` rule in `canReusePrefix()` for `hasGit` (`!(hasGit && p.hasGit === false)`) and tracked `changes` in `_watchCacheDrop()` so switching from a non-Git pin to a Git pin exposes `changes` immediately without mid-turn lookups or false cache drops while keeping the warm prefix on Git → non-Git switches.
- **Predicted vs. measured:** Verified offline only (no live provider or billing data):
  - Steering during `[edit_file(a), edit_file(b), write_file(c), remove_item(d)]`: Tool and Assist dropped from 3/3 trailing edits + 1 approval card to 0 trailing edits + 0 approval cards, preserving `a.js` Undo and delivering the steer once.
  - Repeated rejected `memory_commit` under `maxRounds = 0`: stopped at 4 requests (was unbounded) while productive `search` miss → revised `search` → `read` → `commit` and fresh `read_file` recovery succeeded.
  - Windows PowerShell 5.1 real execution confirmed exit 0 with captured stdout+stderr without `2>&1`, exit 2 on native failure, exit 1 on cmdlet failure, exit 1 on a `2>&1` streaming pipeline failure (CE1 not masked), and preserved file redirection.
  - Assist ordinary `tsconfig.json` example increased live streaming/partial visibility from 16/104 chars to 104/104 chars while hiding ` ```tool ` and tool-shaped ` ```json ` payloads.
  - Offline #22 request/prefix measurement across 13 transitions (`plain`, `steered`, `selection`, `/plan`, `attachment`, `resume`, `warm_compact`, `paused`, `disabled_scope`, `readonly_mode`): `plain` → `steered` stabilized at 15 → 15 tools (was 15 → 14), `plain` → `warm_compact` stabilized at 15 → 15 (was 15 → 12), paused/disabled/read-only stayed at 0 memory tools, and cross-turn drops at `selection`/`resume` boundaries moved from unexplained `cacheDrops` to `cache-drop-explained` (`memory-tools`).
- **Revisit when:** Live model runs measure actual provider cache hit rates across `selection`/`/plan`/`attachment`/`resume` boundaries, or show models retrying `memory_commit` after `MEMORY.steer` or misreading the concise `RUN.tool` PowerShell guidance.

**Integration follow-up.** Counting every memory step stopped a scripted comparison after eight distinct rows. Counting steps without new evidence instead let all fourteen through and still paused repeated hits. An approval still waiting for a file change is withdrawn on steering. A late Allow and a write waiting for the folder lock both left their targets untouched in offline tests. Queued follow-ups checked the recipient again before starting. Cache diagnostics distinguish memory schema changes using counts and fixed labels. Only schema flags are saved with usage. Revoking memory before a warm summary dispatched caused a fallback without memory tools. No live provider ran.

### SIM-060 — Search on slow folders (2026-12-26)

**Hypothesis.** A single cancellable fallback can find nested folders on shares where editor search returns nothing. An incomplete scan should report the limit or read failure so the model can narrow its search.

**Measured offline.** With empty editor results, a missing plain name in eight directories took one editor call and eight asynchronous listings, down from two calls and sixteen synchronous listings. Windows fixtures exercised ancestor exclusions, nested exceptions, Stop, folder results and linked files. Search and symbols collect folder instructions nearest first and share directory checks only within one result. No live share or model ran.

### SIM-061 — Command and Git folders (2026-12-26)

**Hypothesis.** Explain where an absolute command folder is valid, include the project's actual working folder in the message and identify the Git folder in multi-root results. This should reduce avoidable refusals and prevent a model from guessing which repository supplied a diff.

**Measured offline.** Previously the second folder was refused for commands and a pathless Git request failed in the non-repository main folder. The command fixture now approves and starts the selected folder only, with a separate permission for the main folder. Local Git fixtures verified a sole repository, ambiguous folders, an explicit path and a pinned non-repository. Check interpretation with a live Tool model before release.

**Integration.** With SIM-059 through SIM-061 combined, the Tool fingerprint is `b29d943d57f00ef7` and the Assist fingerprint is `9e999a42474b8457`. Ordinary and queued messages share the working-folder reminder, including project-only pins. A local Windows PowerShell 5.1 command launched through a junction in the second root reported the same folder as the approval card.

### SIM-062 — Verified-anchor edit fallback and privacy-safe verification diagnostics (2026-12-28)
- **Scope:** Universal guardrail (Windows mapped/UNC share reliability)
- **Lane:** Both (`PINNED` → `24248b8aa861940b`; `ASSIST_PINNED` unchanged)
- **Status:** Kept (offline unit + scripted Tool/Assist + isolated Windows VS Code checks; no live model run)
- **Failure mode:** `editRevision` called bare `fs.realpathSync.native` with no fallback and collapsed every verification refusal into one generic `RESULTS.unverified` string. On Windows mapped drives and shares where `GetFinalPathNameByHandleW` fails (`EACCES`, `EINVAL`, `ENOSYS` on leaf or whole share) while normal file I/O succeeds, creating new files worked (skipping `editRevision`) but every edit to an existing file failed in `approvalStamp` with `"No edit applied"` and the generic unverified message.
- **Change & rationale:**
  - `src/tools.js`: Added `verifiedPathIdentity()` so the normal path still uses one `fs.realpathSync.native` call with zero extra lookups, and only falls back on Windows for allowlisted unsupported/denied native-name errors (`EACCES`, `EPERM`, `EINVAL`, `ENOSYS`, `ENOTSUP`, `UNKNOWN`) by verifying via `lstatSync` that the leaf is a regular non-link file anchored beneath either a natively-resolved parent/ancestor or a verified plain-directory chain up to a live nonzero-ID workspace root (refusing symlink leaves, unresolvable junctions, remaps, zero-ID rootless paths, and identity mismatches). Preserved the base `stat -> verifiedPathIdentity -> reopen fd/fstat/read -> ending stat` order so no network lookup ever follows the final byte and metadata evidence (including on Undo and one-time read-triggered timestamp settling), and threaded privacy-safe stage+field/errno labels through `UnverifiedFile` and `approvalStamp`.
  - `src/panel.js`, `src/prompt.js`: Added an optional privacy-safe `detail` parameter to `RESULTS.unverified(file, detail)` (no paths, file text, secrets, or stack traces) and propagated `approvalStamp`'s refusal detail on `"No edit applied"`.
- **Predicted vs. measured:** Offline reproduction on v0.12.6 confirmed `"No edit applied"` on mapped-drive leaf-only `EACCES`/`EINVAL` and all-mapped `EACCES`, while new files succeeded. After the fix, Tool and Assist edits, recently-created second edits, multi-file edits, encodings/BOMs, dirty-editor approvals, and Undo pass under simulated mapped/UNC leaf-only and whole-share native realpath failures, while symlink leaves, unresolvable/retargeted junctions, drive remaps, path-vs-handle skew, unstable stats, zero-ID touches, genuine writers, Stop, and I/O errors fail closed with distinct privacy-safe diagnostics. Verified in isolated Windows VS Code (`node check/run.js`). No live model run made.
- **Revisit when:** Live Windows share diagnostics report a new distinct refusal label from `RESULTS.unverified`, or if model recovery misreads the parenthesized diagnostic detail.
- **0.12.7 follow-up (`ENOENT` native-name fallback):** Production VPN mapped-drive diagnostics reported `initial stamp: native path check failed (ENOENT)` on existing files while creation worked. Added `ENOENT` to `NATIVE_NAME_FALLBACK` on Windows (requiring fresh non-link `lstat` with matching `dev`/`ino`/`birthtimeNs`, so true disappearance fails closed with `leaf lstat failed (ENOENT)` and `EIO` stays rejected at every level), gated parent/ancestor `realpathSync.native` fallbacks on `NATIVE_NAME_FALLBACK`, and added `sameRevisionIdentity` reconciliation for transient native-lookup `ENOENT` across calls without weakening remap/link/writer/Undo guards (`PINNED` and `ASSIST_PINNED` unchanged).

### SIM-063 — Roll back edit-revision / native-path guard machinery and fix masked save recovery (2026-12-28)
- **Scope:** Universal guardrail (simplification + Windows mapped/VPN share reliability)
- **Lane:** Both (`PINNED` and `ASSIST_PINNED` unchanged; `src/prompt.js` untouched)
- **Status:** Kept (supersedes `SIM-058` and `SIM-062`'s edit-revision / verified-anchor machinery)
- **Failure mode:** After `0.12.8` added native `ENOENT` fallback, mapped VPN share edits still failed with `"Interrupted after a file operation... Compare the editor and disk before retrying or undoing."` Tracing the edit path showed three compounding problems: (1) accumulated `editRevision` / `verifiedPathIdentity` / `directoryAnchor` / `confirm` machinery made dozens of redundant synchronous network syscalls (`realpathSync.native`, `lstatSync` chains, `statSync`/`fstatSync` metadata comparisons) and rejected provider metadata/ID/canonical-name variability; (2) `applyTextEdit` treated an already-clean editor (such as VS Code Auto Save saving during `applyEdit`) as an uncertain failure; (3) `saveOrRevert` + `commitText` masked clean `document.save()` failures into `"Check file"` whenever `targetStamp` changed (including dirty editor version after rollback) and rolled the editor back to stale old text even when a rejected save had already written to disk.
- **Change & rationale:**
  - `src/tools.js`: Removed `editRevision`, `verifiedPathIdentity`, `verifyPlainChain`, `samePathIdentity`, `provePlainMatches`, `sameRevisionIdentity`, `UnverifiedFile`, and `VerificationError`. Replaced them with a small handle-byte comparison helper (`readHandleBytes`) reused across `freshen`, pre-apply, and post-apply in `applyAndSaveText` (with scope/admission checks running before the final disk-byte sample so no slow filesystem walk sits between the final byte check and `document.save()`), plus content-based `approvalStamp`/`targetStamp`/`undoStamp` for routine file edits (no dependence on `mtime`/`ctime`/`birthtime`/`dev`/`ino` or native final paths). Kept a minimal Undo-only `destinationAnchor` / `directoryAnchor` check (compatible with `0.12.8` stored `change.anchor` records, zero overhead on healthy edits and never blocking edits or creates) so remapped shares cannot Undo-overwrite or Undo-delete a different folder's file. Handled Auto Save cleanly without a second write, avoided rolling the editor back to stale text when a failed save may have touched disk, and stopped `commitText` from masking clean `notSaved` rollbacks or pre-apply refusals into `checkSave`.
  - `src/panel.js`, `src/engine.js`: Dropped `editRevision` reconciliation in `panel.js`, skipped redundant pre-lock `approvalStamp` on unapproved direct edits, and reused the locked `resolve()` result in `editFile`/`writeFile`.
- **Predicted vs. measured:** Verified offline via guarded Node unit tests, synthetic mapped/UNC high-latency syscall benchmarks, and isolated Windows VS Code checks (`node check/run.js`). Trade-off: same-byte file replacement without content change is accepted as unchanged on routine edits. No live model run made.
- **Revisit when:** Real-world VPN or VS Code save-provider reports surface any new failure mode on the simplified edit path.

### SIM-064 — Alloy-parity Brain memory, contextual recall, and maintenance loop (2026-12-29)
- **Scope:** Memory subsystem replacement (Tool + Assist lanes)
- **Lane:** Tool (`PINNED` → `74e7df436f0c2373`; `ASSIST_PINNED` unchanged)
- **Status:** Kept (offline unit tests, integration tests, and isolated Windows VS Code checks; live model run recommended before release)
- **Hypothesis:** Replacing the folder-gated SQLite knowledge/memory protocol (`MEMORY_COMMIT` / `memory_search` / `memory_read` / `memory_commit`) with an Alloy-wire-compatible versioned Markdown Brain (`brain_page`, `recall_history`, `queue_brain_maintenance`), automatic mid-chat contextual recall (`<brain_evidence>`), prompt-cache replay with external-edit revalidation, `# The PC` local hostname context, and unbilled Assist maintenance review eliminates workspace-folder path dependencies and protocol friction while staying cache-stable across turns and warm compactions.
- **Change & rationale:**
  - `src/prompt.js`: Retired `MEMORY`, `MEMORY_TOOLS`, and legacy memory/learn prompt texts; added `BRAIN_TOOLS_SPEC` and `brainToolDefinitions(readOnly)` (`brain_page` narrowed to `index`/`search`/`read` in Read-Only mode, `queue_brain_maintenance` omitted in Read-Only, `recall_history` available in both modes), plus optional `brainIntro` and `pcNote` sections in `systemPrompt()` and `assistSetup()`.
  - `src/brain*.js`, `src/brain-service.js`, `src/engine.js`, `src/assist.js`, `src/panel.js`: Wired automatic contextual recall, ephemeral `<brain_evidence>` injection on outbound wire user messages, 256 KiB Tool replay + Assist held-passage tracking, pre-request `recallVersions()` revalidation, in-turn write drops, cache-stable `brainMode` prefix reuse, and unbilled Assist `IdleReview` / manual batch maintenance.
- **Predicted vs. measured:** Verified offline via unit, integration, leak-guard, and isolated Windows VS Code checks (`node check/run.js brain`). No live model run made yet — run a live frontier tool-calling check before release.
- **Revisit when:** Live model runs show unexpected `brain_page` write scope choices, recall noise, or maintenance proposal rejections.

### SIM-065 — Alloy-parity mid-loop clarification question cards (`ask_user`) (2026-12-31)
- **Scope:** Universal UX / mid-loop clarification tool (Tool lane only)
- **Lane:** Tool (`PINNED` → `9cabce7202b505e7`; `ASSIST_PINNED` unchanged)
- **Status:** Kept (offline unit tests, integration tests, and isolated Windows VS Code checks; live frontier tool-calling run recommended before release)
- **Hypothesis:** Exposing the structured `ask_user` tool (exact Alloy 3.2.29 schema, validation, 1..5 sequential batching, duplicate-skip suppression, read-only & `/plan`/`/review` availability, and compact JSON answers) exclusively on live interactive Tool-lane parent chats keeps the KV prefix byte-identical across turns while letting models clarify material blocking decisions cleanly without losing work or triggering file-mutation recovery warnings.
- **Change & rationale:**
  - `src/asks.js`, `src/prompt.js`: Added `ASK` (`ask_user` tool definition matching Alloy 3.2.29 description/schema plus fixed refusal/cancellation/interruption messages, zero `/the user/i` occurrences) outside `TOOLS` so Assist lane and subagents never inherit it.
  - `src/engine.js`: Attached `ask_user` in `executionPrefix()` for interactive Tool-lane parent chats only (read-only and write modes, stripped from non-interactive/subagent prefixes), added strict argument validation in `parseArguments()` while preserving raw `tool_calls` arguments, added `_askBatch()` with sequential 1..5 card presentation, immediate per-card persistence, non-`ask_user` sibling blocking (`"Not run pending your answer."`), per-turn duplicate-skip suppression, Stop/Steer handling, wait-time deduction from `meta.worked`, and compaction/trim protection (`trim()`, `pruneCompacted()`, top-5 high-priority Q&A preservation in `transcriptOf()`).
  - `src/store.js`, `src/panel.js`, `media/panel.{html,js,css}`: Added clean non-mutation reload recovery in `ChatStore.view()`, strict bidirectional cross-kind approval isolation (`decideAsk` vs `decide`), privacy-preserving `"Waiting for your answer"` background banners/notifications, keyed `#ask-dock` with per-card drafts and `Escape` no-op / `Ctrl+Enter` submit, and collapsed `<details class="ask-history">` transcript cards.
- **Predicted vs. measured:** Verified offline via `test/asks.test.js`, full `npm test`, `test/leaks.test.js`, `test/prompt.test.js`, isolated Windows VS Code checks (`node check/run.js`), and deterministic VSIX packaging. No live model run made yet — run a live frontier tool-calling check before release.
- **Review hardening follow-up:** Hardened Assist mixed-batch rejection across separate JSON fences, bare top-level `ask_user` lines, and mixed arrays while restoring strict first-entry admission for ordinary prose-wrapped JSON data lists and ignoring quoted `"ask_user"` strings inside tool arguments; rendered historical Tool-lane `ask_user` turns as plain first-person prose (`Clarifying question asked:` / `My answer to ...`) preserving raw optional notes and full `meta.keep` steer context on Tool-to-Assist carry-over; kept `approval-done` and `ask-ack` behind durable checkpoint persistence with in-place card retry on transient save failure; persisted `askDisposition` (including round-limit `"limit"`) before `beginBatch` save; reserved explicit cold-compaction budget for the 5 latest verbatim decisions; restored per-turn skip suppression on Resume; and used codepoint-safe clipping and `"Waiting for your answer"` chat-menu dots (`PINNED` `9cabce7202b505e7` and `ASSIST_PINNED` `9e999a42474b8457` unchanged).
- **Revisit when:** Live model runs show excessive `ask_user` invocation on routine choices, malformed batches, or unexpected mixed-batch tool calls alongside `ask_user`.

### SIM-066 — Approval notes on Allow/Remember, CRLF-safe regex search, and calibrated negative search guidance (2027-01-01)
- **Scope:** Universal harness reliability (Tool + Assist lanes)
- **Lane:** Both (`PINNED` → `81f52a4016745ea7`; `ASSIST_PINNED` → `2e559376981e6d78`)
- **Status:** Kept (offline unit tests and isolated Windows VS Code checks; live frontier tool-calling re-run recommended)
- **Failure mode:**
  1. **Approval notes dropped on Allow/Remember and cold compaction (`src/engine.js`, `src/panel.js`, `src/assist.js`, `media/panel.js`):** `_runCommand` discarded `answer.note` on Allow/Remember and stored Decline reasons outside `meta.keep`; `_runTests` ignored `answer.note` and its webview card lacked a note input and click serialization; `_runOne` stored Decline notes outside `meta.keep`; `transcriptOf()` treated short results (`<= 1,500` chars) including `meta.keep` as disposable under cold-compaction pressure while duplicating `meta.keep` on large results (`> 1,500` chars); and Assist carry-over (`OWN_LINES` / `ASSIST_SWAPS`) did not rewrite `RUN`/`TESTS` third-person wrappers to first person.
  2. **CRLF regex anchor and explicit-CR misses (`src/tools.js`, `src/worker.js`):** `searchWithRipgrep` invoked `rg` without `--crlf`, so end-of-line regex anchors such as `^same$` matched LF files while silently missing CRLF files across single-file, directory, `context_lines`, and `files_only` searches; `runRegexSearch` left a phantom trailing empty line after EOF newlines and discarded line-ending `\r` even when a regex explicitly required CR (e.g. `same\r`).
  3. **Overconfident negative search guidance (`src/prompt.js`):** `RESULTS.noMatches` ("If you were checking whether something already exists, it probably doesn't: carry on without it rather than searching again with other words") and `RESULTS.docsNoMatches` actively discouraged refining a search after a pattern/scope/filter false negative, and `RESULTS.noFiles` omitted the `.gitignore`/`files.exclude` reminder.
- **Change & rationale:**
  - `src/engine.js`, `src/panel.js`, `src/assist.js`, `media/panel.js`, `src/prompt.js`: Propagated trimmed approval notes via `meta.keep` across `_runCommand` (Allow, Remember, and Decline without content duplication, across exit 0 and failed/error executions), `_runTests` (Allow and Decline), and `_runOne` (Allow and Decline), with `" · with your note"` summaries stripped cleanly in `describeRunOutcome`, `inactiveStep`, and `isRealStepFailure`. Added the optional note input (`data-test-note`) and trimmed `note` click serialization to the `run_tests` approval card alongside updated `data-run-note` labels. Updated `transcriptOf()` to strip the known `meta.keep` suffix from disposable tool output before shortening/discarding and emit `meta.keep` once at user-text priority (`yours: true`), preserving short-result notes under heavy pressure while preventing large-result duplicates. Extended `OWN_LINES` (`src/assist.js`) and `ASSIST_SWAPS` (`src/prompt.js`) to convert `RUN`/`TESTS` wrappers to first person on Assist carry-over.
  - `src/tools.js`, `src/worker.js`: Enabled `--crlf` in `searchWithRipgrep` (covering `search`, `symbols` `wordMatches` fallback, and `move_item` `textLines`) with a single transparent retry without `--crlf` when ripgrep rejects an explicit `\r` literal (`^same\r?$`, `same\r`, `same\x0d`, `same[\r]`), keeping exact line numbers and LF/CRLF disk bytes intact; updated `runRegexSearch` (`splitLines` + `patternMatchesCr`) to drop phantom EOF splits and preserve line-ending CR during explicit-CR regex matching (outside negated classes `[^...]`) across both counts and matches while stripping CR from displayed output.
  - `src/prompt.js`, `test/prompt.test.js`: Replaced the overconfident `RESULTS.noMatches` and `RESULTS.docsNoMatches` wording with concise, calibrated guidance acknowledging pattern, case, scope, and searchable text — qualifying gitignored, binary, and oversized exclusions as folder-search behavior — while discouraging identical retries (and added the `.gitignore`/`files.exclude` note to `RESULTS.noFiles`), with zero `/the user/i` occurrences.
- **Predicted vs. measured:** Verified offline via targeted regression tests (`test/command-execution.test.js` including real uncached `trim()` stubbing, `run` decline `meta.keep` protection, Assist first-person `RUN`/`TESTS` carry-over, and captured `Engine.compactNow` summary request payloads for short/large results under pressure; `test/run-command.test.js`; `test/webview.test.js` driving rendered `run` and `run_tests` cards through click handlers; `test/tools-step1.test.js` across both bundled `rg.exe` and JS fallback including `^same$`, `^same\r?$`, `same\r`, `same\x0d`, `^$`, and `^[^\r\n]+$`; `test/prompt.test.js`; `test/leaks.test.js`), full parallel `node --test --test-timeout=60000` (1,468 passed, 0 failed, 2 skipped) and serial `npm test -- --test-concurrency=1` (1,468 passed, 0 failed, 2 skipped), plus isolated Windows VS Code checks (`commands` 16/16, `edits` 75/75, `panel-ux` 17/17, `responsiveness` 18/18). No live model run was executed in this pass — verify against a live frontier tool-calling model before cutting a release.
- **Revisit when:** Live runs show models either still giving up prematurely after a zero-hit search or over-retrying identical searches, or if ripgrep changes `--crlf` literal-`\r` error behavior.

### SIM-067 — Exact symbol reference counting, scoped diagnostics & rename hints, dirty/mixed-EOL fidelity, multiline search, and range/overlap ergonomics (2027-01-02)
- **Scope:** Universal harness & tool truthfulness (Tool + Assist lanes)
- **Lane:** Both (`PINNED` → `c18cdfab266158e1`; `ASSIST_PINNED` → `c557047a73d2bec8`)
- **Status:** Kept (offline unit tests and isolated Windows VS Code checks; live frontier tool-calling re-run recommended)
- **Failure mode:** Black-box harness probing surfaced 11 tool-truthfulness and ergonomics defects:
  1. `symbols(find: "references")` collapsed hits by `file + line` and filtered declarations by line only, undercounting same-line references (sometimes to 0).
  2. Clean post-edit diagnostics reported bare `"No new problems."`, implying workspace-wide validation even when an edit broke another file.
  3. `move_item` searched bare filename stems (e.g. `move`) across the workspace (spraying `Move-Item`/`shutil.move`/prose) and missed sibling links in external/scratch folders.
  4. `read_file` on dirty editor buffers and approved `edit_file`/`write_file` saves of dirty buffers gave no indication of unsaved editor state or how unsaved edits were handled.
  5. Editing a closed file with mixed line endings normalized unrelated line endings through `openTextDocument`, and open-tab normalization gave no notice.
  6. `symbols(find: "references")` appended whole-workspace text fallback noise even when semantic LSP references succeeded.
  7. `symbols(file, name)` without `line` silently picked one occurrence when `name` appeared on multiple lines without noting the other lines.
  8. `symbols` text fallback on an external file searched only the workspace and reported `"no whole-word text matches either"` even when the target file contained the word.
  9. Multiline literal (`alpha\ncafé`) and regex (`alpha\r?\ncafé`) `search` calls failed in ripgrep (without `-U`) and JS fallback (line-by-line only), surfacing a regex error to `regex: false` callers.
  10. Overlapping same-line matches in `edit_file` (e.g. `aa` in `aaa`) reported `lines 1, 1` and duplicated the identical context snippet twice.
  11. Reversed `read_file` bounds (`end_line < start_line`) were silently clamped to `start_line` instead of rejected.
- **Change & rationale:**
  - `src/prompt.js`: Scoped `RESULTS.noNewProblems(file)` to the checked file (`" No new problems in <file>."`) and tightened `TOOLS.edit_file`/`write_file` descriptions (`"returns its new problems."`); added `RESULTS.readUnsaved`, `RESULTS.savedUnsaved`, `RESULTS.replacedUnsaved` (distinguishing whole-file `write_file` replacement over a dirty buffer from `edit_file`'s partial save), `RESULTS.mixedEolNormalized`, `RESULTS.otherOccurrences`, `RESULTS.moveUnchecked`, `RESULTS.reversedRange`; added optional `scope` to `RESULTS.noLanguageHits`/`noHitsAtAll`; updated `RESULTS.manyMatches` for singular/column-grouped locations (zero `/the user/i` occurrences).
  - `src/tools.js`: Deduplicated and filtered `symbols` references by exact source range (`uri + start..end`) while grouping per-line previews with accurate counts/columns; removed automatic workspace text fallback when LSP references succeed; scoped external/scratch `symbols` misses and `textFallback` to the target file/scratch folder while replacing stale target disk matches with live document matches; reported other matching lines when `symbols(file, name)` omits `line` (including when semantic lookup returns no hit); scoped `move_item` hints with filename/path boundaries (`[^\w$.-]`) so `app.ts` ignores `my-app.ts`/`app.ts.map`, plus bounded non-recursive sibling scans for external/scratch paths (reducing SMB traffic); flagged dirty reads and distinguished dirty `edit_file` vs `write_file` approvals/results at zero extra syscalls; preserved mixed line endings byte-for-byte on closed-file edits using a compact `\r\n`-offset map, exact byte round-trip verification (refusing double-BOM, invalid UTF-8, or truncated UTF-16LE inputs), raw-byte backups (`rawBackup`), consistent `bytesAfter` `undoStatus` and clean-tab `Review -> Undo` byte restoration, and background diagnostic checks for closed mixed-EOL `CODE_FILE`s that explicitly load a current `TextDocument`, start the cold wait timer (`PROBLEMS_COLD_MS`) after load/open finishes, record the exact created VS Code `Tab` instance and close ONLY that exact untouched clean tab (skipping cleanup completely after user reopen, split, edit, or cursor/selection interaction), and withhold clean claims if loading/freshness fails (overriding any earlier event) or an unprimed language server times out silently — while keeping subsequent edits byte-safe and stalling zero closed `.ps1` files; warned when VS Code normalizes an open mixed-EOL tab; grouped same-line `edit_file` ambiguity with 1-based columns and deduplicated `aroundPlaces`; rejected reversed `read_file` bounds before clamping while preserving EOF clipping.
  - `src/tools.js`, `src/worker.js`: Enabled multiline search (`-U` in ripgrep with literal `\r?\n` conversion for `regex: false`, and raw-buffer multiline regex matching with atomic CRLF `^`/`$` boundary anchors that never match inside `\r\n` plus matching-line per-file capping in `runRegexSearch`) across both LF and CRLF files while keeping negated single-line classes (`[^\n]`, `[^\r\n]`) single-line and never surfacing regex errors to literal callers.
- **Predicted vs. measured:** Verified offline via targeted regression tests covering all 11 findings and review follow-ups (`test/tools-harness-fixes.test.js`), updated `test/prompt.test.js`, `test/tools-step1.test.js`, `test/leaks.test.js`, full parallel and serial `npm test`, and isolated Windows VS Code checks (`edits` including closed mixed-EOL `.ts` diagnostics + Review -> Undo, `commands`, `panel-ux`, `responsiveness`, `hardening`, `symbols`). No live model run was executed in this pass — run a live frontier tool-calling check before cutting a release.
- **Revisit when:** Live model runs show models misinterpreting grouped column tags in `symbols`/`edit_file` or needing wider search cues after scoped `symbols` fallback.
