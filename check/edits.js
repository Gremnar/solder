// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js edits` (see check/README.md).
// Runs inside a real VS Code extension host: edit_file's indentation shift, misses with the file's lines, and one
// problems check for several edits to a file in a reply; a file with no tab checked in a background tab; an edit and a
// write in one reply settled together, also when VS Code opens the edited file itself during the change.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
// The repo this file is in, and the throwaway folder check/run.js made for this run.
const REPO = path.resolve(__dirname, "..");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "edits.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, detail);

exports.run = async function () {
  fs.writeFileSync(LOG, `=== edits ${new Date().toISOString()}\n`);
  try { await main(); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

async function main() {
  const { WorkspaceTools } = require(path.join(REPO, "src", "tools.js"));
  const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const tools = new WorkspaceTools({ globalStorageUri: vscode.Uri.file(path.join(T, "gs")), subscriptions: [] });
  const chat = { id: "c1", messages: [] };
  // 0. Fresh cold host with all editors closed (TypeScript never primed yet):
  //    - Closed mixed-EOL .ts edit catches the cold line-1 type error (never falsely claiming clean) and closes
  //      the auto-activated diagnostic tab so the editor area stays empty.
  //    - Follow-up closed mixed-EOL .ts edit stays byte-safe (no EOL normalization), confirms clean, and closes tab.
  //    - Review -> two successive Undos restore exact original mixed-EOL bytes.
  //    - Silent closed mixed-EOL .ps1 opens zero tabs and zero documents while preserving exact bytes.
  {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const coldTs = path.join(ws, "cold-mixed.ts");
    const coldOrig = "export const a: number = 1;\r\n// second\n// third\r\n// fourth";
    fs.writeFileSync(coldTs, coldOrig, "utf8");
    const coldBad = await tools.run("edit_file", { path: "cold-mixed.ts", old_text: "= 1;", new_text: '= "type error";' }, { chat, signal: AbortSignal.timeout(30000) });
    const coldBadDisk = fs.readFileSync(coldTs, "utf8");
    const tabsAfterBad = vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
    check("0 (cold empty-editor mixed .ts): catches cold line-1 TS type error, keeps mixed EOLs, and closes diagnostic tab",
      /line 1:.*not assignable/i.test(coldBad.output) && !/No new problems/.test(coldBad.output)
      && coldBadDisk === 'export const a: number = "type error";\r\n// second\n// third\r\n// fourth'
      && tabsAfterBad === 0,
      JSON.stringify({ output: coldBad.output, disk: coldBadDisk, tabsAfterBad }));
    const coldFix = await tools.run("edit_file", { path: "cold-mixed.ts", old_text: '= "type error";', new_text: "= 2;" }, { chat, signal: AbortSignal.timeout(30000) });
    const coldFixDisk = fs.readFileSync(coldTs, "utf8");
    const tabsAfterFix = vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
    check("0 (cold empty-editor mixed .ts): follow-up edit stays byte-safe, confirms clean, and closes diagnostic tab",
      coldFix.output.endsWith(" No new problems in cold-mixed.ts.") && !/normalized mixed line endings/i.test(coldFix.output)
      && coldFixDisk === "export const a: number = 2;\r\n// second\n// third\r\n// fourth"
      && tabsAfterFix === 0,
      JSON.stringify({ output: coldFix.output, disk: coldFixDisk, tabsAfterFix }));
    await tools.review(coldFix.change);
    const revStatus = tools.undoStatus(coldFix.change);
    await tools.undo(coldFix.change);
    await tools.undo(coldBad.change);
    const coldRestored = fs.readFileSync(coldTs, "utf8");
    check("0 (cold empty-editor mixed .ts): Review -> two successive Undos restore exact original bytes",
      revStatus === "" && coldRestored === coldOrig,
      JSON.stringify({ revStatus, disk: coldRestored }));
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const coldPs = path.join(ws, "cold-silent.ps1");
    const psOrig = "Write-Host 1\r\n# second\nWrite-Host 3\r\n";
    fs.writeFileSync(coldPs, psOrig, "utf8");
    const t0 = Date.now();
    const psEdit = await tools.run("edit_file", { path: "cold-silent.ps1", old_text: "Write-Host 3", new_text: "Write-Host 4" }, { chat, signal: AbortSignal.timeout(30000) });
    const psMs = Date.now() - t0;
    const psLoaded = vscode.workspace.textDocuments.some((d) => d.uri.fsPath.toLowerCase() === coldPs.toLowerCase());
    const psTabsNow = vscode.window.tabGroups.all.flatMap((g) => g.tabs).length;
    check("0 (cold silent mixed .ps1): opens zero docs/tabs, stays fast, and preserves mixed EOLs",
      !psEdit.failed && !psLoaded && psTabsNow === 0 && psMs < 500
      && fs.readFileSync(coldPs, "utf8") === "Write-Host 1\r\n# second\nWrite-Host 4\r\n",
      JSON.stringify({ psMs, psLoaded, psTabsNow, output: psEdit.output }));

    // 0b. User interactions during an active diagnostic tab (reopen-closed, split-right, cursor-move-then-switch-away)
    // must NEVER close the user's reopened, split, or interacted-with tab.
    const interactNotes = path.join(ws, "interact-notes.md");
    fs.writeFileSync(interactNotes, "# notes\n", "utf8");
    const runInteractCase = async (label, fileName, action) => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      const target = path.join(ws, fileName);
      fs.writeFileSync(target, "export const v: number = 1;\r\n// second\n// third\r\n// fourth", "utf8");
      let acted = false;
      let actionDone = Promise.resolve();
      const sub = vscode.window.tabGroups.onDidChangeTabs((ev) => {
        if (acted) return;
        if (ev.opened.some((t) => t.input?.uri?.fsPath?.toLowerCase() === target.toLowerCase())) {
          acted = true;
          actionDone = (async () => { await action(target); })();
        }
      });
      try {
        await tools.run("edit_file", { path: fileName, old_text: "= 1;", new_text: "= 2;" }, { chat, signal: AbortSignal.timeout(30000) });
        await actionDone;
      } finally { sub.dispose(); }
      const openTabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs)
        .filter((t) => t.input?.uri?.fsPath?.toLowerCase() === target.toLowerCase());
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      return { acted, count: openTabs.length };
    };
    const rReopen = await runInteractCase("reopen", "interact-reopen.ts", async (target) => {
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(target)), { preview: false });
    });
    check("0b (reopen-closed during diagnostic check): preserves user-reopened tab",
      rReopen.acted && rReopen.count === 1, JSON.stringify(rReopen));
    const rSplit = await runInteractCase("split", "interact-split.ts", async () => {
      await vscode.commands.executeCommand("workbench.action.splitEditorRight");
    });
    check("0b (split-right during diagnostic check): preserves both tabs",
      rSplit.acted && rSplit.count === 2, JSON.stringify(rSplit));
    const rMoveSwitch = await runInteractCase("move-switch", "interact-move.ts", async () => {
      await vscode.commands.executeCommand("cursorDown");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(interactNotes)), { preview: false });
    });
    check("0b (cursor-move then switch-away): preserves interacted-with inactive tab",
      rMoveSwitch.acted && rMoveSwitch.count === 1, JSON.stringify(rMoveSwitch));
    const rSwitchBack = await runInteractCase("switch-back", "interact-switchback.ts", async () => {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(interactNotes)), { preview: false });
      await vscode.commands.executeCommand("workbench.action.previousEditor");
    });
    check("0b (switch to notes and back without cursor move): preserves reselected active tab",
      rSwitchBack.acted && rSwitchBack.count === 1, JSON.stringify(rSwitchBack));
  }
  const lf = path.join(ws, "line-endings.txt");
  fs.writeFileSync(lf, "one\ntwo\n");
  const docLF = await vscode.workspace.openTextDocument(vscode.Uri.file(lf));
  const wrote = await tools.run("write_file", { path: lf, content: "a\rb" }, { chat });
  check("a lone CR in replacement text is saved using the editor's LF", !wrote.failed && !wrote.change?.uncertain
    && !docLF.isDirty && docLF.getText() === "a\nb" && fs.readFileSync(lf, "utf8") === "a\nb", wrote.output);
  if (process.platform === "win32") {
    const full = path.join(ws, "MixedCase.txt");
    const request = path.join(ws, "mixedcase.txt").replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
    fs.writeFileSync(full, "before\n");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
    const write = await tools.run("write_file", { path: request, content: "written\n" }, { chat });
    check("Windows case variants write the existing document", !write.failed && doc.getText() === "written\n"
      && fs.readFileSync(full, "utf8") === "written\n", write.output);
    const edit = await tools.run("edit_file", { path: request, old_text: "written", new_text: "edited" }, { chat });
    check("Windows case variants edit the same document", !edit.failed && doc.getText() === "edited\n"
      && fs.readFileSync(full, "utf8") === "edited\n", edit.output);
    if (edit.change) await tools.undo(edit.change);
    check("Windows case variants undo the edit", doc.getText() === "written\n" && !doc.isDirty);
    if (write.change) await tools.undo(write.change);
    check("Windows case variants undo the write", doc.getText() === "before\n" && !doc.isDirty && fs.readFileSync(full, "utf8") === "before\n");
  }
  {
    const full = path.join(ws, "legacy.txt");
    const original = Buffer.from("caf\xe9\r\n", "latin1");
    fs.writeFileSync(full, original);
    const write = await tools.run("write_file", { path: full, content: "crème\n" }, { chat });
    check("closed legacy write preserves Windows-1252 and CRLF", !write.failed && fs.readFileSync(full).equals(Buffer.from("cr\xe8me\r\n", "latin1")), write.output);
    if (write.change) await tools.undo(write.change);
    check("legacy Undo restores exact original bytes", fs.readFileSync(full).equals(original));
    const bad = await tools.run("write_file", { path: full, content: "snow \u2603" }, { chat });
    check("legacy write refuses unrepresentable data without changing the file", bad.failed && /Windows-1252/.test(bad.output)
      && fs.readFileSync(full).equals(original), bad.output);
  }
  {
    // A document open in Windows-1252: what it can't keep is refused before anything changes.
    const full = path.join(ws, "open-legacy.txt");
    const original = Buffer.from("caf\xe9\r\n", "latin1");
    fs.writeFileSync(full, original);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full), { encoding: "windows1252" });
    const untouched = () => fs.readFileSync(full).equals(original) && doc.getText() === "caf\xe9\r\n" && !doc.isDirty;
    check("open legacy: the document is Windows-1252", doc.encoding === "windows1252", String(doc.encoding));
    const bad = await tools.run("write_file", { path: full, content: "snow \u2603\r\n" }, { chat });
    check("open legacy: a write it can't keep is refused, bytes and buffer untouched", bad.failed && !bad.change
      && /Windows-1252/.test(bad.output) && untouched(), bad.output);
    const badEdit = await tools.run("edit_file", { path: full, old_text: "caf\xe9", new_text: "snow \u2603" }, { chat });
    check("open legacy: an edit it can't keep is refused, bytes and buffer untouched", badEdit.failed && !badEdit.change
      && /Windows-1252/.test(badEdit.output) && untouched(), badEdit.output);
    const good = await tools.run("write_file", { path: full, content: "cr\xe8me \u20ac\r\n" }, { chat });
    check("open legacy: a write it can keep is saved in Windows-1252", !good.failed && !good.change?.uncertain
      && fs.readFileSync(full).equals(Buffer.from("cr\xe8me \x80\r\n", "latin1")), good.output);
    const edit = await tools.run("edit_file", { path: full, old_text: "cr\xe8me", new_text: "caf\xe9" }, { chat });
    check("open legacy: an edit it can keep is saved in Windows-1252", !edit.failed && !edit.change?.uncertain
      && fs.readFileSync(full).equals(Buffer.from("caf\xe9 \x80\r\n", "latin1")), edit.output);
    // Another legacy encoding, with no refusal of its own: the saved bytes are read back, and a loss is one to check.
    const other = path.join(ws, "open-1250.txt");
    fs.writeFileSync(other, "abc\r\n");
    const doc1250 = await vscode.workspace.openTextDocument(vscode.Uri.file(other), { encoding: "windows1250" });
    const lossy = await tools.run("write_file", { path: other, content: "snow \u2603\r\n" }, { chat });
    check("open legacy: a lossy save in another encoding is reported as one to check, backup kept", lossy.failed
      && !!lossy.change?.uncertain && !!lossy.change?.backup && /Check the file/.test(lossy.output)
      && fs.readFileSync(other, "latin1") === "snow ?\r\n", `${doc1250.encoding} ${lossy.output} ${fs.readFileSync(other).toString("hex")}`);
    // A lossy save that writes the very bytes that were there happened all the same.
    const same = path.join(ws, "open-1250-same.txt");
    fs.writeFileSync(same, "snow ?\r\n");
    await vscode.workspace.openTextDocument(vscode.Uri.file(same), { encoding: "windows1250" });
    const sameBytes = await tools.run("edit_file", { path: same, old_text: "snow ?", new_text: "snow \u2603" }, { chat });
    check("open legacy: a lossy save of the same bytes is one to check too, backup kept", sameBytes.failed
      && !!sameBytes.change?.uncertain && !!sameBytes.change?.backup && /Check the file/.test(sameBytes.output)
      && fs.readFileSync(same, "latin1") === "snow ?\r\n", sameBytes.output);
    // Letters outside ASCII are read in the document's own encoding: 0x9c is Windows-1250's s with an acute accent.
    const polish = path.join(ws, "open-1250-letters.txt");
    fs.writeFileSync(polish, Buffer.from([0x9c, 0x0d, 0x0a]));
    const letters = await vscode.workspace.openTextDocument(vscode.Uri.file(polish), { encoding: "windows1250" });
    const accent = await tools.run("edit_file", { path: polish, old_text: "\u015b", new_text: "\u015b\u015b" }, { chat });
    check("open legacy: another encoding's letters outside ASCII are edited and saved in it", letters.getText().startsWith("\u015b")
      && !accent.failed && !accent.change?.uncertain && fs.readFileSync(polish).equals(Buffer.from([0x9c, 0x9c, 0x0d, 0x0a])),
      `${accent.output} ${fs.readFileSync(polish).toString("hex")}`);
  }
  const file = path.join(ws, "calc.ts");
  const start = "export function total(items: number[]): number {\n    let sum = 0;\n    for (const item of items) {\n        if (item > 0) {\n            sum += item;\n        }\n    }\n    return sum;\n}\n";
  fs.writeFileSync(file, start);
  const run = (args, edit) => tools.run("edit_file", { path: "calc.ts", ...args }, { chat, signal: AbortSignal.timeout(30000), edit });
  // Warm TypeScript up on the file (it's checked in a tab).
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });
  await tools.problems({ path: "calc.ts" });

  // A. old_text 4 spaces short throughout; new_text written at the same (wrong) depth.
  let r = await run({ old_text: "    if (item > 0) {\n        sum += item;\n    }", new_text: "    if (item > 0 && item < 100) {\n        sum += item;\n    }" });
  log("A:", r.output);
  const a = fs.readFileSync(file, "utf8");
  check("A: shifted edit applied at the file's depth", !r.failed && a.includes("        if (item > 0 && item < 100) {\n            sum += item;\n        }"), a);
  check("A: says so", /indented 4 spaces less/.test(r.output));
  // Uneven indentation: refused, with the lines.
  r = await run({ old_text: "for (const item of items) {\n  if (item > 0 && item < 100) {", new_text: "x" });
  log("A2:", r.output);
  check("A2: uneven refused with the file's lines", r.failed && /Closest lines \(\d+-\d+/.test(r.output) && /\n3\t    for \(const item of items\) \{/.test(r.output));

  // P. Show diff on an approval card: what it shows is what the edit then makes, and looking changes nothing.
  {
    const own = require("node:module").createRequire(path.join(REPO, "src", "tools.js"))("vscode");
    const real = own.commands.executeCommand;
    const shown = [];
    own.commands.executeCommand = async (id, ...rest) => { if (id === "vscode.diff") { shown.push(rest); return undefined; } return real.call(own.commands, id, ...rest); };
    const text = async (uri) => (await vscode.workspace.openTextDocument(uri)).getText();
    const other = path.join(ws, "preview.ps1");
    const was = "function Get-Total {\r\n    param([int[]]$Items)\r\n    $sum = 0\r\n    foreach ($item in $Items) { $sum += $item }\r\n    return $sum\r\n}\r\n";
    fs.writeFileSync(other, was);
    try {
      // old_text written two spaces short, as a model does: the preview works it out the way the edit will.
      const edit = { path: "preview.ps1", old_text: "  $sum = 0\n  foreach ($item in $Items) { $sum += $item }", new_text: "  $sum = 0\n  foreach ($item in $Items) { if ($item -gt 0) { $sum += $item } }" };
      const why = await tools.previewChange("edit_file", edit);
      const proposed = shown[0] ? await text(shown[0][1]) : "";
      check("P: Show diff opens the file beside the file as the edit would leave it, and changes nothing", why === "" && shown.length === 1 && shown[0][0].fsPath.toLowerCase() === other.toLowerCase()
        && shown[0][1].scheme === "solder-preview" && /now ↔ if you allow this/.test(shown[0][2]) && fs.readFileSync(other, "utf8") === was && proposed.includes("if ($item -gt 0)"), [why, shown.length, proposed.slice(0, 120)]);
      const done = await tools.run("edit_file", edit, { chat, signal: AbortSignal.timeout(30000) });
      check("P: ... and that is exactly what the edit then makes (line endings and depth included)", !done.failed && fs.readFileSync(other, "utf8") === proposed && proposed.includes("\r\n    foreach"), [done.output, JSON.stringify(proposed).slice(0, 160)]);
      const miss = await tools.previewChange("edit_file", { path: "preview.ps1", old_text: "not in the file", new_text: "x" });
      check("P: an edit that wouldn't go through says so, with why, and opens nothing", /wouldn't go through as it stands: /.test(miss) && shown.length === 1, miss.slice(0, 160));
      shown.length = 0;
      const fresh = await tools.previewChange("write_file", { path: "brand-new.ps1", content: "Write-Output 'hi'\n" });
      check("P: a file that would be new is shown against nothing, and isn't made", fresh === "" && shown.length === 1 && await text(shown[0][0]) === "" && await text(shown[0][1]) === "Write-Output 'hi'\n"
        && /\(new ↔ if you allow this\)/.test(shown[0][2]) && !fs.existsSync(path.join(ws, "brand-new.ps1")), shown[0]?.[2]);
      shown.length = 0;
      await tools.previewChange("write_file", { path: "preview.ps1", content: "replaced\n" });
      check("P: a write over a file is shown against the file as it is", shown.length === 1 && shown[0][0].scheme === "file" && await text(shown[0][1]) === "replaced\n" && fs.readFileSync(other, "utf8") === proposed);
      check("P: a move has nothing to show side by side, and says so", /nothing to show side by side/.test(await tools.previewChange("move_item", { from: "preview.ps1", to: "p2.ps1" })));
    } finally {
      own.commands.executeCommand = real;
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });
    }
  }

  // C. Two edits in one reply: the first breaks the file (an undefined name), the second fixes it. Nothing reported.
  let began = Date.now();
  const r1 = await run({ old_text: "    let sum = 0;", new_text: "    let sum = zero;" }, { group: "g1", more: true });
  const r2 = await run({ old_text: "    return sum;", new_text: "    const zero = 0;\n    return sum;" }, { group: "g1", more: false });
  log("C1:", r1.output, "|", r2.output, `(${Date.now() - began} ms)`);
  // `zero` used before it's declared is still an error in TS: so the last edit DOES report it, from the first's change.
  check("C: the first edit didn't wait or report", r1.output.split("\n").length === 1);
  check("C: the last reports the problem the pair left", /New problem|zero/.test(r2.output), r2.output);
  // Now a pair where the second really fixes it.
  fs.writeFileSync(file, start);
  await new Promise((res) => setTimeout(res, 1500));
  began = Date.now();
  const s1 = await run({ old_text: "    let sum = 0;", new_text: "    let sum = start;" }, { group: "g2", more: true });
  const s2 = await run({ old_text: "export function total(items: number[]): number {", new_text: "export function total(items: number[], start = 0): number {" }, { group: "g2", more: false });
  log("C2:", s1.output, "|", s2.output, `(${Date.now() - began} ms)`);
  check("C2: a break the later edit fixes is never reported (clean confirmation only)", !/New problems|Errors in|\bstart\b/.test(s1.output + s2.output) && s2.output.endsWith(" No new problems in calc.ts."), s1.output + " | " + s2.output);
  // A waiting check whose later edit failed: settled.
  fs.writeFileSync(file, start);
  await new Promise((res) => setTimeout(res, 1500));
  const t1 = await run({ old_text: "    let sum = 0;", new_text: "    let sum = missing;" }, { group: "g3", more: true });
  const t2 = await run({ old_text: "not in the file", new_text: "x" }, { group: "g3", more: false });
  const left = await tools.settleEdits("g3");
  log("C3:", t1.output, "|", t2.output, "|", left);
  check("C3: settled after the failed later edit", left.length === 1 && /missing/.test(left[0].text), JSON.stringify(left));
  check("C3: nothing left over", (await tools.settleEdits("g3")).length === 0);

  // D. Edits to several files in one reply: none waits for its own check; all are checked together at the end, and a
  // break one file's edit fixes in another is never reported.
  const other = path.join(ws, "tax.ts");
  fs.writeFileSync(file, start);
  fs.writeFileSync(other, "import { total } from \"./calc\";\nexport function withTax(items: number[]): number {\n    return total(items) * 1.2;\n}\n");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(other), { preview: false });
  await tools.problems({ path: "tax.ts" });
  await new Promise((res) => setTimeout(res, 1500));
  began = Date.now();
  // calc.ts gains a parameter that tax.ts doesn't pass yet (an error in tax.ts), then tax.ts passes it; a third edit leaves a real error.
  const d1 = await tools.run("edit_file", { path: "calc.ts", old_text: "export function total(items: number[]): number {", new_text: "export function total(items: number[], rate: number): number {" }, { chat, signal: AbortSignal.timeout(30000), edit: { group: "g4", more: true } });
  const d2 = await tools.run("edit_file", { path: "tax.ts", old_text: "    return total(items) * 1.2;", new_text: "    return total(items, 1.2) * nope;" }, { chat, signal: AbortSignal.timeout(30000), edit: { group: "g4", more: true } });
  const waited = Date.now() - began;
  const both = await tools.settleEdits("g4");
  log("D:", d1.output, "|", d2.output, "|", JSON.stringify(both), `(edits ${waited} ms, all ${Date.now() - began} ms)`);
  check("D: neither edit waited for its own check or reported anything", d1.output.split("\n").length === 1 && d2.output.split("\n").length === 1 && waited < 2000, `${waited} ms`);
  const dCalc = both.find((b) => b.path === "calc.ts");
  const dTax = both.find((b) => b.path === "tax.ts");
  check("D: the files are checked together at the end: clean file confirmed, error found in its file", both.length === 2 && dCalc?.text === " No new problems in calc.ts." && dCalc?.summary === "" && !!dTax && /nope/.test(dTax.text), JSON.stringify(both));
  check("D: ... and the break the second edit fixed (a missing argument) isn't reported", !/Expected 2 arguments/.test(JSON.stringify(both)), JSON.stringify(both));

  // Tabs, told apart by file. Which ones a problems check opened is told from the tabs at settlement (checkChanged's
  // start, when Solder samples what's already open), not from the tabs before the change: VS Code itself opens a
  // hidden file that stays unsaved past its dirty-file delay (inactive and pinned), and Solder leaves a tab it didn't
  // open. Such a tab is logged as a NOTE and closed here, so the next check starts from the same tabs.
  const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);
  const tabKey = (t) => { const uri = t.input?.uri ?? t.input?.modified; return uri?.scheme === "file" ? uri.fsPath.toLowerCase() : "tab:" + t.label; };
  const tabKeys = () => tabs().map(tabKey);
  const shortName = (key) => key.startsWith("tab:") ? key.slice(4) : path.basename(key);
  /** A change and its problems check: the check's own tabs must close, and the tabs open before it stay. */
  async function checkTabs(name, change) {
    const before = tabKeys();
    let settled = null;
    const checkChanged = tools.checkChanged;
    tools.checkChanged = function (entries) { settled ??= tabKeys(); return checkChanged.call(this, entries); };
    let result;
    try { result = await change(); } finally { tools.checkChanged = checkChanged; }
    const after = tabKeys();
    const byVsCode = (settled || []).filter((key) => !before.includes(key));
    check(`${name}: the problems check ran`, settled !== null);
    check(`${name}: ... the tabs it opened are closed again`, after.every((key) => (settled || before).includes(key)), JSON.stringify({ settled, after }));
    check(`${name}: ... and the tabs open before the change are still open`, before.every((key) => after.includes(key)), JSON.stringify({ before, after }));
    if (byVsCode.length) {
      log("NOTE", `${name}: VS Code opened ${byVsCode.map(shortName).join(", ")} itself during the change (unsaved past its dirty-file delay); ` +
        `${byVsCode.some((key) => after.includes(key)) ? "Solder left that tab, as it didn't open it" : "it was closed by the end"}.`);
      const stray = tabs().filter((t) => byVsCode.includes(tabKey(t)) && !t.isDirty);
      if (stray.length) await vscode.window.tabGroups.close(stray, true);
    }
    return { result, byVsCode };
  }

  // E. A file with no tab: TypeScript checks only files in one, so the check opens it in a background tab, says the
  // errors as found now (nothing checked it before the change), and closes the tab again.
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });
  const closed = path.join(ws, "closed.ts");
  fs.writeFileSync(closed, "export const c: number = 1;\n");
  began = Date.now();
  const { result: e1 } = await checkTabs("E", () => tools.run("edit_file", { path: "closed.ts", old_text: "= 1;", new_text: "= notDefinedAnywhere;" }, { chat, signal: AbortSignal.timeout(30000) }));
  log("E:", e1.output, `(${Date.now() - began} ms)`);
  check("E: an edit that breaks a .ts file with no tab is reported", /notDefinedAnywhere/.test(e1.output) && /wasn't checked before your change/.test(e1.output), e1.output);
  check("E: ... and the editor in view is still the one that was", vscode.window.activeTextEditor?.document.fileName.toLowerCase() === file.toLowerCase(), vscode.window.activeTextEditor?.document.fileName);

  // E2. A closed mixed-EOL .ts file edited directly on disk: loads its TextDocument for TypeScript diagnostics,
  // reports a real line-1 type error (never falsely claiming clean), keeps mixed EOLs byte-for-byte across edits,
  // and Review -> Undo restores exact original bytes.
  const mixedTs = path.join(ws, "mixed-closed.ts");
  const mixedOrig = "export const a: number = 1;\r\n// second\n// third\r\n// fourth";
  fs.writeFileSync(mixedTs, mixedOrig, "utf8");
  const { result: e2Bad } = await checkTabs("E2", () => tools.run("edit_file", { path: "mixed-closed.ts", old_text: "= 1;", new_text: '= "type error";' }, { chat, signal: AbortSignal.timeout(30000) }));
  const mixedAfterBad = fs.readFileSync(mixedTs, "utf8");
  check("E2: closed mixed-EOL .ts edit reports line-1 TS type error and preserves mixed EOLs",
    /line 1:.*not assignable/i.test(e2Bad.output) && !/No new problems/.test(e2Bad.output)
    && mixedAfterBad === 'export const a: number = "type error";\r\n// second\n// third\r\n// fourth',
    JSON.stringify({ output: e2Bad.output, disk: mixedAfterBad }));
  const { result: e2Fix } = await checkTabs("E2b", () => tools.run("edit_file", { path: "mixed-closed.ts", old_text: '= "type error";', new_text: "= 2;" }, { chat, signal: AbortSignal.timeout(30000) }));
  const mixedAfterFix = fs.readFileSync(mixedTs, "utf8");
  check("E2: follow-up closed mixed-EOL .ts edit reports clean and preserves mixed EOLs",
    e2Fix.output.endsWith(" No new problems in mixed-closed.ts.")
    && mixedAfterFix === "export const a: number = 2;\r\n// second\n// third\r\n// fourth",
    JSON.stringify({ output: e2Fix.output, disk: mixedAfterFix }));
  await tools.review(e2Fix.change);
  const reviewStatus = tools.undoStatus(e2Fix.change);
  await tools.undo(e2Fix.change);
  await tools.undo(e2Bad.change);
  const mixedRestored = fs.readFileSync(mixedTs, "utf8");
  check("E2: Review -> Undo restores exact original mixed-EOL bytes",
    reviewStatus === "" && mixedRestored === mixedOrig,
    JSON.stringify({ reviewStatus, disk: mixedRestored }));
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file), { preview: false });

  // F. One reply that edits a file and writes another: neither waits for its own check; the reply's check settles
  // both once, in background tabs that are closed again.
  fs.writeFileSync(path.join(ws, "f1.ts"), "export const f: number = 1;\n");
  began = Date.now();
  let f1, f2, quick;
  const { result: mixed } = await checkTabs("F", async () => {
    f1 = await tools.run("edit_file", { path: "f1.ts", old_text: "= 1;", new_text: "= missingOne;" }, { chat, signal: AbortSignal.timeout(30000), edit: { group: "g5", more: true } });
    f2 = await tools.run("write_file", { path: "f2.ts", content: "export const g: number = missingTwo;\n" }, { chat, signal: AbortSignal.timeout(30000), edit: { group: "g5", more: true } });
    quick = Date.now() - began;
    return tools.settleEdits("g5");
  });
  log("F:", f1.output, "|", f2.output, "|", JSON.stringify(mixed), `(changes ${quick} ms, all ${Date.now() - began} ms)`);
  check("F: neither change waited for its own check", f1.output.split("\n").length === 1 && f2.output.split("\n").length === 1 && quick < 2000, `${quick} ms`);
  check("F: the reply's check found both files' errors", mixed.length === 2 && /missingOne/.test(mixed.find((m) => m.path === "f1.ts")?.text || "")
    && /missingTwo/.test(mixed.find((m) => m.path === "f2.ts")?.text || ""), JSON.stringify(mixed));
  check("F: ... once", (await tools.settleEdits("g5")).length === 0);

  // F240 and F950: F again, with VS Code made to open the edited file itself during the change, or not. The edit is
  // held 950 ms after VS Code applies it and a save participant takes 350 ms, so the file stays unsaved past VS Code's
  // 800 ms dirty-file delay; 240 ms keeps it under. These timings failed F's old "no tab left open" 5 of 5 times and
  // passed it 5 of 5 (reliability audit R9). Either way the check's own tabs close and both errors are found.
  {
    const own = require("node:module").createRequire(path.join(REPO, "src", "tools.js"))("vscode");
    for (const delay of [240, 950]) {
      const one = `held_${delay}.ts`, two = `written_${delay}.ts`, group = `held${delay}`;
      fs.writeFileSync(path.join(ws, one), "export const f: number = 1;\n");
      const { result: found, byVsCode } = await checkTabs(`F${delay}`, async () => {
        const applyEdit = own.workspace.applyEdit;
        own.workspace.applyEdit = async function (...args) {
          const applied = await applyEdit.apply(this, args);
          await new Promise((res) => setTimeout(res, delay));
          return applied;
        };
        const saving = vscode.workspace.onWillSaveTextDocument((e) => {
          if (path.basename(e.document.fileName) === one) e.waitUntil(new Promise((res) => setTimeout(() => res([]), 350)));
        });
        try {
          await tools.run("edit_file", { path: one, old_text: "= 1;", new_text: "= missingOne;" }, { chat, signal: AbortSignal.timeout(30000), edit: { group, more: true } });
        } finally {
          own.workspace.applyEdit = applyEdit;
          saving.dispose();
        }
        await tools.run("write_file", { path: two, content: "export const g: number = missingTwo;\n" }, { chat, signal: AbortSignal.timeout(30000), edit: { group, more: true } });
        return tools.settleEdits(group);
      });
      log(`F${delay}:`, JSON.stringify(found), "| opened by VS Code:", JSON.stringify(byVsCode.map(shortName)));
      check(`F${delay}: both files' errors found`, found.length === 2 && /missingOne/.test(found.find((m) => m.path === one)?.text || "")
        && /missingTwo/.test(found.find((m) => m.path === two)?.text || ""), JSON.stringify(found));
      if (delay === 950 && !byVsCode.some((key) => shortName(key) === one)) {
        log("NOTE", `F950: VS Code didn't open ${one} itself during the change here, so the race this timing makes wasn't shown.`);
      }
    }
  }

  // G. read_file of a wrong folder (VS Code's own findFiles): the one file of that name is read; two of them, the error.
  fs.mkdirSync(path.join(ws, "g", "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "g", "src", "greetOnly.js"), "function greet() {}\n");
  const g1 = await tools.run("read_file", { path: "greetOnly.js" }, { chat, signal: AbortSignal.timeout(30000) });
  log("G:", g1.output.split("\n")[0], "|", g1.summary);
  check("G: the one file of that name is read, and said so", !g1.failed && /^greetOnly\.js isn't at that path; this is g\/src\/greetOnly\.js/.test(g1.output) && /^Read g\/src\/greetOnly\.js/.test(g1.summary), g1.output);
  fs.mkdirSync(path.join(ws, "g", "lib"), { recursive: true });
  fs.writeFileSync(path.join(ws, "g", "lib", "greetOnly.js"), "x\n");
  const g2 = await tools.run("read_file", { path: "greetOnly.js" }, { chat, signal: AbortSignal.timeout(30000) });
  check("G: two of that name: the error, with both suggested", g2.failed && /doesn't exist/.test(g2.output) && /g\/lib\/greetOnly\.js/.test(g2.output), g2.output);

  // H. A subfolder's AGENTS.md: a search (VS Code's ripgrep) brings it; an edit there in the same reply waits; the next reply's goes through.
  fs.mkdirSync(path.join(ws, "h", "plant"), { recursive: true });
  fs.writeFileSync(path.join(ws, "h", "plant", "AGENTS.md"), "Every new function gets `// Owner: plant-ops` above it.\n");
  fs.writeFileSync(path.join(ws, "h", "plant", "pumpH.js"), "function startPumpH(id) {\n  return id;\n}\n");
  const hChat = { id: "c-h", messages: [{ role: "user", content: "go" }, { role: "assistant", content: "" }] };
  const h1 = await tools.run("search", { query: "startPumpH" }, { chat: hChat, signal: AbortSignal.timeout(30000) });
  check("H: a search brings the folder's rules", /Owner: plant-ops/.test(h1.keep || ""), JSON.stringify(h1));
  const hEdit = { path: "h/plant/pumpH.js", old_text: "  return id;", new_text: "  return id + 1;" };
  const h2 = await tools.run("edit_file", hEdit, { chat: hChat, signal: AbortSignal.timeout(30000) });
  check("H: an edit in the same reply waits", h2.failed && /hadn't seen them/.test(h2.output) && /return id;/.test(fs.readFileSync(path.join(ws, "h", "plant", "pumpH.js"), "utf8")), h2.output);
  hChat.messages.push({ role: "tool", content: "…" }, { role: "assistant", content: "" });
  const h3 = await tools.run("edit_file", hEdit, { chat: hChat, signal: AbortSignal.timeout(30000) });
  check("H: the next reply's goes through", !h3.failed && /return id \+ 1;/.test(fs.readFileSync(path.join(ws, "h", "plant", "pumpH.js"), "utf8")), h3.output);
  // The problems checks after these saves, timed per language for Copy diagnostics (measured only: the waits are as before).
  const times = tools.diagnosticsTimes();
  check("S5: problems checks after saves are timed per language, with no file names", /\btypescript \d+ checks?, \d+ to the full wait \(\d+ ms\)/.test(times)
    && !/[\\/]|\.ts\b/.test(times), times);
  log("NOTE", "problems checks after saves: " + times);

  // N. Real VS Code edit/save/Undo under Windows native realpath ENOENT/EACCES, nested ../ paths,
  // Auto Save during applyEdit, failed/rejected saves, and late same-size external writers (Tool & Assist).
  if (process.platform === "win32") {
    const { SolderPanel } = require(path.join(REPO, "src", "panel.js"));
    const { PathLock } = require(path.join(REPO, "src", "runs.js"));
    const { Engine } = require(path.join(REPO, "src", "engine.js"));
    const own = require("node:module").createRequire(path.join(REPO, "src", "tools.js"))("vscode");
    const host = Object.assign(Object.create(SolderPanel.prototype), {
      tools, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
    }).host();
    const origReal = fs.realpathSync.native;
    const origApply = own.workspace.applyEdit;
    const solderCfg = vscode.workspace.getConfiguration("solder");
    const prevReadOnly = solderCfg.get("readOnly");
    await solderCfg.update("readOnly", false, vscode.ConfigurationTarget.Global);
    try {
      for (const mode of ["leaf-enoent", "all-enoent", "transient-enoent", "leaf-eacces"]) {
        const psName = `share-${mode}.ps1`;
        const psFile = path.join(ws, psName);
        fs.writeFileSync(psFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Write-Host 'one'\r\n")]));
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(psFile));
        let leafHits = 0;
        fs.realpathSync.native = (p) => {
          const low = String(p).toLowerCase();
          if (mode === "all-enoent" && (low === ws.toLowerCase() || low.startsWith(ws.toLowerCase() + "\\"))) {
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }
          if (low === psFile.toLowerCase()) {
            leafHits++;
            if (mode === "leaf-eacces") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
            if (mode === "leaf-enoent" || (mode === "transient-enoent" && leafHits % 2 === 1)) {
              throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
          }
          return origReal(p);
        };
        const args = { path: psName, old_text: "'one'", new_text: "'two'" };
        const res = await host.runTool("edit_file", args, { chat, reason: null, signal: AbortSignal.timeout(30000) });
        const diskAfter = fs.readFileSync(psFile);
        const editedOk = !res.failed && !doc.isDirty && diskAfter[0] === 0xef && diskAfter[1] === 0xbb && diskAfter[2] === 0xbf
          && diskAfter.subarray(3).toString("utf8") === "Write-Host 'two'\r\n";
        check(`N (${mode}): real VS Code edit saves BOM+CRLF .ps1`, editedOk, res.output);
        if (res.change) await tools.undo(res.change);
        const diskUndo = fs.readFileSync(psFile);
        check(`N (${mode}): real VS Code Undo restores original .ps1`, !doc.isDirty
          && diskUndo.subarray(3).toString("utf8") === "Write-Host 'one'\r\n", diskUndo.toString("utf8"));
      }
      // Full Tool & Assist ../ nested edit -> repeated edit -> overwrite -> read-back -> Undo roundtrip under native ENOENT.
      const subDir = path.join(ws, "nested");
      fs.mkdirSync(subDir, { recursive: true });
      for (const lane of ["tool", "assist"]) {
        const psName = `enoent-${lane}.ps1`;
        const psFull = path.join(ws, psName);
        fs.writeFileSync(psFull, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("Write-Output 'v1'\r\n")]));
        const scoped = tools.forChat({ folder: "nested" });
        const scopedHost = Object.assign(Object.create(SolderPanel.prototype), {
          tools: scoped, pathLock: new PathLock(), previewRootsFor: () => [], preview: { onFileChanged: async () => false },
        }).host();
        fs.realpathSync.native = (p) => String(p).toLowerCase() === psFull.toLowerCase()
          ? (() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); })() : origReal(p);
        const rel = `../${psName}`;
        const script = lane === "tool" ? [
          { calls: [{ id: "e1", name: "edit_file", arguments: JSON.stringify({ path: rel, old_text: "'v1'", new_text: "'v2'" }) }] },
          { calls: [{ id: "e2", name: "edit_file", arguments: JSON.stringify({ path: rel, old_text: "'v2'", new_text: "'v3'" }) }] },
          { calls: [{ id: "e3", name: "write_file", arguments: JSON.stringify({ path: rel, content: "Write-Output 'v4'\r\n" }) }] },
          { calls: [{ id: "e4", name: "read_file", arguments: JSON.stringify({ path: rel }) }] },
          { content: "Done." },
        ] : [
          { content: "```tool\n" + JSON.stringify({ tool: "edit_file", path: rel, old_text: "'v1'", new_text: "'v2'" }) + "\n```" },
          { content: "```tool\n" + JSON.stringify({ tool: "edit_file", path: rel, old_text: "'v2'", new_text: "'v3'" }) + "\n```" },
          { content: "```tool\n" + JSON.stringify({ tool: "write_file", path: rel, content: "Write-Output 'v4'\r\n" }) + "\n```" },
          { content: "```tool\n" + JSON.stringify({ tool: "read_file", path: rel }) + "\n```" },
          { content: "Done." },
        ];
        const eng = new Engine({
          client: { async reply() { return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...(script.shift() || { content: "Done." }) }; } },
          host: { ...scopedHost, systemPrompt: async () => "sys", assistContext: async () => ({ workspace: ws }), save: async () => {} },
          retryDelays: [0, 0],
          settings: () => ({ model: "model-a", assistModels: lane === "assist" ? ["model-a"] : [], compactAt: 100_000, maxRounds: 8 }),
          onEvent: () => {},
        });
        const c = Engine.newChat();
        await eng.ask(c, "nested roundtrip");
        const steps = c.messages.filter((m) => m.role === "tool");
        const readOut = steps[3]?.content || "";
        const rawAfter = fs.readFileSync(psFull);
        const okRound = steps.length === 4 && steps.every((s) => !s.meta?.failed)
          && rawAfter[0] === 0xef && rawAfter[1] === 0xbb && rawAfter[2] === 0xbf
          && rawAfter.subarray(3).toString("utf8") === "Write-Output 'v4'\r\n" && /'v4'/.test(readOut);
        check(`N (${lane} ../ ENOENT roundtrip): real VS Code edit -> edit -> write -> read_file succeeds with BOM+CRLF`, okRound,
          JSON.stringify(steps.map((s) => s.meta?.summary)));
        if (steps[2]?.meta?.change) await scoped.undo(steps[2].meta.change);
        if (steps[1]?.meta?.change) await scoped.undo(steps[1].meta.change);
        if (steps[0]?.meta?.change) await scoped.undo(steps[0].meta.change);
        const rawUndo = fs.readFileSync(psFull);
        check(`N (${lane} ../ ENOENT roundtrip): real VS Code Undo chain restores BOM+CRLF v1`,
          rawUndo[0] === 0xef && rawUndo[1] === 0xbb && rawUndo[2] === 0xbf
          && rawUndo.subarray(3).toString("utf8") === "Write-Output 'v1'\r\n", rawUndo.toString("utf8"));
      }
      // Real VS Code Auto Save / save-during-apply must succeed cleanly without a second write or Check file error.
      {
        const autoName = "autosave-apply.ps1";
        const autoFull = path.join(ws, autoName);
        fs.writeFileSync(autoFull, "Write-Output 'before'\r\n");
        const autoDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(autoFull));
        fs.realpathSync.native = (p) => String(p).toLowerCase() === autoFull.toLowerCase()
          ? (() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); })() : origReal(p);
        let saveEvents = 0;
        const onSave = vscode.workspace.onDidSaveTextDocument((d) => {
          if (d.uri.fsPath.toLowerCase() === autoFull.toLowerCase()) saveEvents++;
        });
        own.workspace.applyEdit = async function (...args) {
          const ok = await origApply.apply(this, args);
          if (ok && autoDoc.isDirty) await autoDoc.save();
          return ok;
        };
        try {
          const res = await host.runTool("edit_file", { path: autoName, old_text: "'before'", new_text: "'after'" },
            { chat, reason: null, signal: AbortSignal.timeout(30000) });
          check("N (autosave during apply): succeeds cleanly with one save and no uncertain flag",
            !res.failed && !res.change?.uncertain && !autoDoc.isDirty && saveEvents === 1
            && fs.readFileSync(autoFull, "utf8") === "Write-Output 'after'\r\n",
            JSON.stringify({ failed: res.failed, uncertain: res.change?.uncertain, dirty: autoDoc.isDirty, saveEvents, output: res.output }));
          own.workspace.applyEdit = origApply;
          if (res.change) await tools.undo(res.change);
          check("N (autosave during apply): Undo cleanly restores before",
            !autoDoc.isDirty && fs.readFileSync(autoFull, "utf8") === "Write-Output 'before'\r\n");
        } finally {
          own.workspace.applyEdit = origApply;
          onSave.dispose();
        }
      }
      // Late same-size external writer (preserving mtime) during applyEdit MUST be caught before save in both Tool and Assist, and on Undo.
      const fixedTime = new Date(1750840200000);
      for (const lane of ["tool", "assist"]) {
        const name = `writer-${lane}-late.ps1`;
        const full = path.join(ws, name);
        fs.writeFileSync(full, 'Write-Output "old"\r\n');
        fs.utimesSync(full, fixedTime, fixedTime);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(full));
        fs.realpathSync.native = (p) => String(p).toLowerCase() === full.toLowerCase()
          ? (() => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); })() : origReal(p);
        let injected = false;
        own.workspace.applyEdit = async function (...args) {
          const ok = await origApply.apply(this, args);
          if (!injected && doc.isDirty) {
            injected = true;
            fs.writeFileSync(full, 'Write-Output "EXT"\r\n');
            fs.utimesSync(full, fixedTime, fixedTime);
          }
          return ok;
        };
        const script = lane === "tool"
          ? [{ calls: [{ id: "c1", name: "edit_file", arguments: JSON.stringify({ path: name, old_text: '"old"', new_text: '"new"' }) }] }, { content: "Done." }]
          : [{ content: "```tool\n" + JSON.stringify({ tool: "edit_file", path: name, old_text: '"old"', new_text: '"new"' }) + "\n```" }, { content: "Done." }];
        const engine = new Engine({
          client: { async reply() { return { content: "", calls: [], finishReason: "stop", usage: { total_tokens: 10 }, credits: null, ...(script.shift() || { content: "Done." }) }; } },
          host: { ...host, systemPrompt: async () => "sys", assistContext: async () => ({ workspace: ws }), save: async () => {} },
          retryDelays: [0, 0],
          settings: () => ({ model: "model-a", assistModels: lane === "assist" ? ["model-a"] : [], compactAt: 100_000, maxRounds: 4 }),
          onEvent: () => {},
        });
        const c = Engine.newChat();
        await engine.ask(c, "edit");
        own.workspace.applyEdit = origApply;
        fs.realpathSync.native = origReal;
        const step = c.messages.find((m) => m.role === "tool");
        const disk = fs.readFileSync(full, "utf8");
        const ok = injected && doc.isDirty && disk === 'Write-Output "EXT"\r\n'
          && doc.getText() === 'Write-Output "new"\r\n'
          && step?.meta?.summary === `Check unsaved edit: ${name}` && !!step?.meta?.change?.uncertain;
        check(`N (${lane} late writer): real VS Code catches same-size writer during applyEdit`, ok,
          JSON.stringify({ injected, dirty: doc.isDirty, disk, summary: step?.meta?.summary, uncertain: step?.meta?.change?.uncertain }));
        await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
        await vscode.commands.executeCommand("workbench.action.files.revert").then(() => {}, () => {});
      }
      // Undo catches a late external writer during applyEdit.
      {
        const undoName = "writer-undo-late.ps1";
        const undoFull = path.join(ws, undoName);
        fs.writeFileSync(undoFull, 'Write-Output "old"\r\n');
        const undoDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(undoFull));
        const args = { path: undoName, old_text: '"old"', new_text: '"new"' };
        const ed = await host.runTool("edit_file", args, { chat, reason: null, signal: AbortSignal.timeout(30000) });
        fs.utimesSync(undoFull, fixedTime, fixedTime);
        let injected = false;
        own.workspace.applyEdit = async function (...a) {
          const ok = await origApply.apply(this, a);
          if (!injected && undoDoc.isDirty) {
            injected = true;
            fs.writeFileSync(undoFull, 'Write-Output "EXT"\r\n');
            fs.utimesSync(undoFull, fixedTime, fixedTime);
          }
          return ok;
        };
        let undoErr = "";
        try { await tools.undo(ed.change); } catch (e) { undoErr = String(e?.message || e); }
        own.workspace.applyEdit = origApply;
        check("N (undo late writer): real VS Code Undo catches late writer during applyEdit",
          injected && undoDoc.isDirty && /unsaved changes/.test(undoErr) && fs.readFileSync(undoFull, "utf8") === 'Write-Output "EXT"\r\n',
          JSON.stringify({ injected, dirty: undoDoc.isDirty, undoErr, disk: fs.readFileSync(undoFull, "utf8") }));
        await vscode.window.showTextDocument(undoDoc, { preview: false, preserveFocus: true });
        await vscode.commands.executeCommand("workbench.action.files.revert").then(() => {}, () => {});
      }
    } finally {
      own.workspace.applyEdit = origApply;
      fs.realpathSync.native = origReal;
      await solderCfg.update("readOnly", prevReadOnly, vscode.ConfigurationTarget.Global);
    }
  }
}
