// @ts-check
"use strict";
/**
 * A workspace on disk for live tests: Solder's own engine, prompt and edit matching, with the tools that need
 * VS Code stood in for by plain file work. JavaScript files get a real syntax check (problems, and new problems
 * after an edit), so a broken edit shows up as it would in the editor.
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");

/** Solder's src folder, with the vscode module stood in for (only its pure helpers are used here). @param {string} src */
function solder(src) {
  const load = /** @type {any} */ (Module)._load;
  /** @type {any} */ (Module)._load = function (/** @type {string} */ request, /** @type {any[]} */ ...rest) {
    if (request === "vscode") {
      return { languages: { onDidChangeDiagnostics: () => ({ dispose() {} }) }, Uri: { file: (/** @type {string} */ fsPath) => ({ fsPath, scheme: "file" }) },
        workspace: {}, window: {}, commands: {}, FileType: { File: 1, Directory: 2 }, SymbolKind: {}, Position: class {}, Range: class {} };
    }
    return load.call(this, request, ...rest);
  };
  return {
    ...require(path.join(src, "engine.js")),
    ...require(path.join(src, "gateway.js")),
    prompt: require(path.join(src, "prompt.js")),
    tools: require(path.join(src, "tools.js")),
    // An older src (a baseline) has no skills.
    skills: fs.existsSync(path.join(src, "skills.js")) ? require(path.join(src, "skills.js")) : null,
    // And none has images.
    images: fs.existsSync(path.join(src, "images.js")) ? require(path.join(src, "images.js")) : null,
  };
}

const READ_LINES = 2000;
const OUTPUT_CHARS = 30_000;
const LONG_LINE = 2000;
const LONG_SHOWN = 1000;
const SEARCH_LINES = 200;

/**
 * @param {string} root the workspace @param {any} S Solder's modules (solder())
 * @param {{beforeEdit?: (ws: Workspace, args: any) => void, overrides?: Record<string, (args: any) => any>}} [hooks]
 * @param {string} [skillsFolder] a skills folder (outside the workspace), offered as Solder offers the user's
 * @param {boolean} [readOnly] Solder's read-only mode
 */
function workspaceHost(root, S, hooks = {}, skillsFolder = "", readOnly = false) {
  const ws = new Workspace(root, S, hooks, skillsFolder);
  const context = () => {
    if (!skillsFolder) return { workspace: root, ...(readOnly ? { readOnly } : {}) };
    const skills = S.skills.listSkills([skillsFolder]).filter(S.skills.offered ?? ((/** @type {any} */ s) => s.text)).map(({ name, path: file, when }) => ({ name, path: file, when }));
    return { workspace: root, skills, skillsFolder, ...(readOnly ? { readOnly } : {}) };
  };
  return { ws, host: {
    async systemPrompt() { return S.prompt.systemPrompt(context()); },
    async assistContext() { return context(); },
    needsApproval: () => null,
    async save() {},
    async runTool(/** @type {string} */ name, /** @type {any} */ args, /** @type {any} */ ctx) { return ws.run(name, args, ctx); },
    // Images a scenario attaches are kept beside the workspace, as Solder keeps them in its storage.
    imageUrl: (/** @type {any} */ image) => (S.images ? S.images.imageUrl(root + "-images", image?.file) : null),
  } };
}

class Workspace {
  /** @param {string} root @param {any} S @param {any} hooks @param {string} skillsFolder */
  constructor(root, S, hooks, skillsFolder) {
    this.root = root;
    this.S = S;
    this.R = S.prompt.RESULTS;
    this.hooks = hooks;
    this.skillsFolder = skillsFolder;
    /** @type {{name: string, args: any, failed: boolean}[]} */
    this.calls = [];
    this.edits = 0;
    /** The file the last read_file read (another than asked, when the path was wrong and one file has that name). */
    this.lastRead = "";
    /** The files as the scenario set them up: what `changes` compares with (as git would with the last commit). */
    this.start = new Map(this.files().map((f) => [f, fs.readFileSync(f, "utf8")]));
  }

  /** What's changed since the start, as Solder's changes tool says it: the files, then a diff of each. */
  changes(/** @type {any} */ args) {
    const under = args.path ? this.full(args.path) : this.root;
    const now = this.files().filter((f) => f.startsWith(under));
    const changed = now.filter((f) => this.start.has(f) && this.start.get(f) !== fs.readFileSync(f, "utf8"));
    const added = now.filter((f) => !this.start.has(f) && !f.endsWith(".expect.json"));
    if (!changed.length && !added.length) return { output: this.R.noChanges(args.path ? this.shown(under) : ""), summary: "No changes" };
    const diffs = changed.map((f) => {
      const before = String(this.start.get(f)).split("\n");
      const after = fs.readFileSync(f, "utf8").split("\n");
      const gone = before.filter((l) => !after.includes(l)).map((l) => "-" + l);
      const fresh = after.filter((l) => !before.includes(l)).map((l) => "+" + l);
      return `--- a/${this.shown(f)}\n+++ b/${this.shown(f)}\n${[...gone, ...fresh].slice(0, 200).join("\n")}`;
    });
    return { output: this.R.changedFiles(changed.length, true) + "\n" + changed.map((f) => this.shown(f)).join("\n") + "\n\n" + diffs.join("\n\n") +
      (added.length ? "\n\n" + this.R.newFiles(added.map((f) => this.shown(f))) : ""), summary: `${changed.length + added.length} changed` };
  }

  full(/** @type {string} */ p) { return path.resolve(this.root, String(p || "").replace(/\\/g, "/")); }
  shown(/** @type {string} */ full) { return path.relative(this.root, full).split(path.sep).join("/"); }
  files() {
    /** @type {string[]} */
    const out = [];
    const walk = (/** @type {string} */ dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const f = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(f); else out.push(f);
      }
    };
    walk(this.root);
    return out.sort();
  }

  /** @param {string} name @param {any} args @param {any} [ctx] the engine's (its chat) */
  async run(name, args, ctx) {
    let result;
    try {
      const own = this.hooks.overrides?.[name];
      // A skill's file goes through Solder's own read (whole, kept, not twice), as it does in VS Code.
      const skill = name === "read_file" && this.skillsFolder && args?.path
        ? this.S.tools.WorkspaceTools.prototype.readSkill.call({ skillsFolders: () => [this.skillsFolder] }, this.full(args.path), ctx?.chat) : null;
      // A change in a folder whose rules the model hadn't seen waits for them, as with Solder's own tools.
      const wait = skill ? null : this.rulesFirst(name, args, ctx?.chat);
      result = skill ?? wait ?? (own ? await own.call(this, args) : await this.tool(name, args));
      if (!result.failed && !skill) result = this.withRules(name, args, ctx?.chat, result);
    } catch (error) {
      const e = /** @type {any} */ (error);
      result = e instanceof this.S.tools.ToolError
        ? { output: this.R.error(e.message) + (e.detail ? "\n" + e.detail : ""), summary: `${name}: ${e.message}`, failed: true }
        : { output: "Error: " + (e?.message || String(e)), summary: name, failed: true };
    }
    this.calls.push({ name, args, failed: !!result.failed });
    return result;
  }

  /** @param {string} name @param {any} args */
  async tool(name, args) {
    switch (name) {
      case "read_file": return this.readFile(args);
      case "search": return this.search(args);
      case "find_files": return this.findFiles(args);
      case "edit_file": return this.editFile(args);
      case "write_file": return this.writeFile(args);
      case "problems": return this.problems(args);
      case "symbols": return this.symbols(args);
      case "changes": return this.changes(args);
      default: return { output: this.R.error(`${name} isn't available in this test.`), summary: name, failed: true };
    }
  }

  /** A path that must be a file: as Solder says when it isn't (with the files most like it). */
  mustBeFile(/** @type {string} */ given) {
    const full = this.full(given);
    const shown = this.shown(full);
    let stat;
    try { stat = fs.statSync(full); } catch {
      throw new this.S.tools.ToolError(this.R.missing(shown), this.nearby(full));
    }
    if (stat.isDirectory()) throw new this.S.tools.ToolError(this.R.readFolder(shown), this.S.tools.folderEntries(full));
    return { full, shown };
  }

  nearby(/** @type {string} */ full) {
    const name = path.basename(full).toLowerCase();
    const all = this.files();
    let found = all.filter((f) => path.basename(f).toLowerCase() === name);
    let same = true;
    const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : "";
    if (!found.length && stem) { found = all.filter((f) => path.basename(f).toLowerCase().startsWith(stem + ".")); same = false; }
    if (!found.length) return "";
    return this.R.nearby(this.S.tools.rankNearby(full, found).slice(0, 6).map((f) => this.shown(f)), same);
  }

  /** A path that isn't there, and the workspace has one file of that name: that file (as Solder's read_file takes it). */
  onlyOfName(/** @type {string} */ given) {
    const full = this.full(given);
    if (!this.R.readInstead || fs.existsSync(full) || this.shown(full).startsWith("..")) return null;
    const name = path.basename(full).toLowerCase();
    const found = this.files().filter((f) => path.basename(f).toLowerCase() === name);
    return found.length === 1 ? found[0] : null;
  }

  /** The folder rules (a subfolder's AGENTS.md) for a path, as Solder's tools find them, when this src has them. @param {string} full */
  rulesOf(full) {
    const T = this.S.tools;
    return T.folderRules && T.giveRules ? T.folderRules(full, this.root, ["AGENTS.md"]) : [];
  }

  /** Before edit_file or write_file: Solder's rulesFirst. @param {string} name @param {any} args @param {any} chat */
  rulesFirst(name, args, chat) {
    const target = name === "edit_file" || name === "write_file" ? args?.path : null; // no move_item here
    if (!chat || !target || !this.S.tools.giveRules || !this.R.rulesFirst) return null;
    const full = this.full(target);
    if (name === "edit_file" && !fs.existsSync(full)) return null; // the edit's own error first
    const rules = this.rulesOf(full).filter((/** @type {any} */ rule) => rule.key !== full.toLowerCase());
    const { notes, fresh, pending } = this.S.tools.giveRules(rules, chat);
    if (!fresh.length && !pending.length) return null;
    return { output: this.R.error(this.R.rulesFirst(this.shown(full), [...fresh, ...pending], fresh.length > 0, pending.length > 0)),
      summary: `Not changed yet: ${this.shown(full)}`, failed: true, ...(notes ? { keep: notes } : {}) };
  }

  /** A read's, search's or symbols' result with the folder rules it brings (two at most for a search or symbols). @param {string} name @param {any} args @param {any} chat @param {any} result */
  withRules(name, args, chat, result) {
    if (!chat || !this.S.tools.giveRules) return result;
    /** @type {any[]} */
    let rules = [];
    let max = Infinity;
    if (name === "read_file") { rules = this.rulesOf(this.lastRead || this.full(args.path)); this.lastRead = ""; }
    else if (name === "search" || name === "symbols") {
      max = 2;
      const seen = new Set();
      for (const given of [...(args?.path ? [String(args.path)] : []), ...this.S.tools.namedPaths(String(result.output ?? ""))]) {
        const full = this.full(given);
        if (this.shown(full).startsWith("..") || !fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
        for (const rule of this.rulesOf(full)) if (!seen.has(rule.key)) { seen.add(rule.key); rules.push(rule); }
      }
    } else return result;
    const { notes } = this.S.tools.giveRules(rules, chat, max);
    return notes ? { ...result, keep: [result.keep, notes].filter(Boolean).join("\n\n") } : result;
  }

  readFile(/** @type {any} */ args) {
    const instead = this.onlyOfName(args.path);
    const { full, shown } = this.mustBeFile(instead ?? args.path);
    this.lastRead = full;
    const head = instead ? this.R.readInstead(path.basename(String(args.path)), shown) + "\n" : "";
    const read = this.readWhole(full, shown, args);
    return head ? { ...read, output: head + read.output } : read;
  }

  /** @param {string} full @param {string} shown @param {any} args */
  readWhole(full, shown, args) {
    const lines = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    if (args.start_line > total) return { output: this.R.pastEnd(shown, total), summary: "past the end" };
    const start = Math.max(1, Math.min(args.start_line || 1, total));
    let end = Math.min(total, args.end_line || start + READ_LINES - 1, start + READ_LINES - 1);
    const narrow = !!args.start_line && !!args.end_line && end - start <= 2;
    const out = [];
    let size = 0;
    for (let n = start; n <= end; n++) {
      const raw = lines[n - 1];
      const text = raw.length > LONG_LINE && !narrow ? `${n}\t${raw.slice(0, LONG_SHOWN)}…\n${this.R.longLine(n, raw.length, raw.length < OUTPUT_CHARS - 100)}` : `${n}\t${raw}`;
      if (size + text.length > OUTPUT_CHARS) {
        if (out.length) { end = n - 1; break; }
        out.push(text.slice(0, OUTPUT_CHARS) + "\n" + this.R.longLine(n, raw.length, false));
        end = n;
        break;
      }
      out.push(text);
      size += text.length + 1;
    }
    const partial = start > 1 || end < total;
    // The summary says which lines came back, as Solder's own does: the engine goes by it to tell a read that covers an
    // earlier one from a read of other lines. (Without it every read here counted as the whole file, so reading lines
    // 400 to 900 cut the earlier copy of lines 1 to 617 as "read again".)
    return { output: (partial ? this.R.readPart(start, end, total) + "\n" : "") + out.join("\n"),
      summary: `Read ${shown}` + (partial ? ` · lines ${start}–${end} of ${total}` : ` · ${total} lines`) };
  }

  search(/** @type {any} */ args) {
    const query = String(args.query ?? "");
    let re;
    try {
      const sensitive = /[A-Z]/.test(query);
      re = new RegExp(args.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), sensitive ? "" : "i");
    } catch { throw new this.S.tools.ToolError(this.R.badRegex); }
    const glob = args.glob ? String(args.glob).trim().replace(/\\/g, "/").replace(/^\.\//, "") : "";
    const pattern = glob ? this.S.tools.globPattern(glob.includes("/") ? glob : "**/" + glob) : null;
    const hits = [];
    // One file or folder (path), as Solder's own search takes it: a file outside the workspace (an attached log) too.
    let files = this.files();
    if (args.path) {
      const at = this.full(args.path);
      if (!fs.existsSync(at)) throw new this.S.tools.ToolError(this.R.missing(String(args.path)));
      if (fs.statSync(at).isDirectory()) {
        const inside = at.toLowerCase() + path.sep;
        files = files.filter((file) => file.toLowerCase().startsWith(inside));
      } else files = [at];
    }
    const counts = new Map();
    for (const f of files) {
      const rel = this.shown(f).startsWith("..") ? f : this.shown(f);
      if (pattern && !pattern.test(rel) && !(glob && !/[*?[\]{}]/.test(glob) && rel.toLowerCase().startsWith(glob.replace(/\/+$/, "").toLowerCase() + "/"))) continue;
      const text = fs.readFileSync(f, "utf8");
      if (text.includes("\0")) continue;
      text.replace(/\r\n/g, "\n").split("\n").forEach((line, i) => {
        if (re.test(line)) { hits.push(`${rel}:${i + 1}:${line.length > 300 ? this.S.tools.around(line, re) : line}`); counts.set(rel, (counts.get(rel) || 0) + 1); }
      });
    }
    if (!hits.length) return { output: this.R.noMatches(query, args.glob || ""), summary: "no matches" };
    if (args.files_only === true || args.files_only === "true") {
      const listed = [...counts].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 300).map(([file, n]) => `${file} (${n})`);
      return { output: listed.join("\n"), summary: `${counts.size} files` };
    }
    // With the lines around each match, as Solder's own search gives them (when this src has it).
    const around = Math.min(5, Math.max(0, Math.round(Number(args.context_lines) || 0)));
    if (around && this.S.tools.withContext) {
      const shown = this.S.tools.withContext(hits.slice(0, SEARCH_LINES), (/** @type {string} */ file) => fs.readFileSync(this.full(file), "utf8").split(/\r\n|\r|\n/), around, SEARCH_LINES);
      return { output: shown + (hits.length > SEARCH_LINES ? "\n\n" + this.R.searchCapped(SEARCH_LINES) : ""), summary: `${hits.length} matches` };
    }
    return { output: hits.slice(0, SEARCH_LINES).join("\n") + (hits.length > SEARCH_LINES ? "\n\n" + this.R.searchCapped(SEARCH_LINES) : ""), summary: `${hits.length} lines` };
  }

  findFiles(/** @type {any} */ args) {
    const glob = String(args.glob ?? "*").trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const pattern = this.S.tools.globPattern(glob.includes("/") ? glob : "**/" + glob);
    let found = this.files().map((f) => this.shown(f)).filter((rel) => pattern.test(rel));
    if (!found.length && !/[*?[\]{}]/.test(glob)) {
      const folder = glob.replace(/\/+$/, "").toLowerCase();
      found = this.files().map((f) => this.shown(f)).filter((rel) => rel.toLowerCase().startsWith(folder + "/") || rel.toLowerCase().includes("/" + folder + "/"));
    }
    if (!found.length) return { output: this.R.noFiles(args.glob), summary: "none" };
    return { output: found.slice(0, 300).join("\n") + (found.length > 300 ? "\n\n" + this.R.filesCapped(300) : ""), summary: `${found.length} files` };
  }

  editFile(/** @type {any} */ args) {
    const { full, shown } = this.mustBeFile(args.path);
    this.hooks.beforeEdit?.(this, args);
    const raw = fs.readFileSync(full, "utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const toEol = (/** @type {string} */ t) => String(t).replace(/\r\n/g, "\n").replace(/\n/g, eol);
    const old = toEol(args.old_text);
    const replacement = toEol(args.new_text);
    const T = this.S.tools;
    if (!old) throw new T.ToolError(this.R.emptyOldText);
    if (old === replacement) throw new T.ToolError(this.R.sameText);
    // Solder's own working-out of an edit, when this src has it in one place (replace_all included).
    let found = T.planEdit ? T.planEdit(shown, raw, args, eol).found : T.locate(shown, raw, old, replacement, eol);
    if (!found) {
      const plain = T.withoutLineNumbers(old, eol);
      const newPlain = plain === null ? null : T.withoutLineNumbers(replacement, eol) !== null ? true : replacement.split(eol).some((l) => /^\d+\t/.test(l)) ? false : null;
      if (plain !== null && newPlain === false) throw new T.ToolError(this.R.numberedNewText);
      const again = plain === null ? null : T.locate(shown, raw, plain, newPlain === true ? T.withoutLineNumbers(replacement, eol) : replacement, eol);
      if (again) found = { ...again, note: " " + this.R.numbersLeftOut + again.note };
    }
    if (!found) throw T.notFound(shown, raw, old, eol);
    const before = this.syntaxProblems(full, raw);
    const text = raw.slice(0, found.start) + found.replaced + raw.slice(found.start + found.length);
    fs.writeFileSync(full, text);
    this.edits++;
    const lineAt = raw.slice(0, found.start).split(eol).length;
    const removed = old.split(eol).length - (old.endsWith(eol) ? 1 : 0);
    const added = found.replaced ? found.replaced.split(eol).length - (found.replaced.endsWith(eol) ? 1 : 0) : 0;
    const said = found.places ? this.R.editedAll(shown, found.places.length, found.places.slice(0, 12)) : this.R.edited(shown, removed, added, lineAt) + found.note;
    return { output: said + this.newProblems(full, shown, before), summary: `Edited ${shown}` };
  }

  writeFile(/** @type {any} */ args) {
    const full = this.full(args.path);
    const shown = this.shown(full);
    const existed = fs.existsSync(full);
    if (existed && fs.statSync(full).isDirectory()) throw new this.S.tools.ToolError(this.R.isFolder(shown));
    const before = existed ? this.syntaxProblems(full, fs.readFileSync(full, "utf8")) : [];
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const content = String(args.content ?? "");
    fs.writeFileSync(full, content);
    this.edits++;
    return { output: this.R.written(existed, shown, content.split("\n").length) + this.newProblems(full, shown, before), summary: `Wrote ${shown}` };
  }

  /** A JavaScript file's syntax error, as a problems line. @param {string} full @param {string} text @returns {string[]} */
  syntaxProblems(full, text) {
    if (!/\.(c|m)?js$/i.test(full)) return [];
    try {
      new vm.Script("(function (exports, require, module, __filename, __dirname) {" + text.replace(/^#!.*/, "") + "\n})", { filename: full });
      return [];
    } catch (error) {
      const e = /** @type {any} */ (error);
      const line = /:(\d+)\s*$/m.exec(String(e.stack || "").split("\n")[0])?.[1];
      return [`- line ${line || "?"}: ${e.message} (js)`];
    }
  }

  newProblems(/** @type {string} */ full, /** @type {string} */ shown, /** @type {string[]} */ before) {
    if (!/\.(c|m)?js$/i.test(full)) return "";
    const now = this.syntaxProblems(full, fs.readFileSync(full, "utf8")).filter((p) => !before.includes(p));
    return now.length ? this.R.newProblems(shown, now, 0) : (this.R.noNewProblems || "");
  }

  problems(/** @type {any} */ args) {
    const targets = args.path ? [this.mustBeFile(args.path).full] : this.files().filter((f) => /\.(c|m)?js$/i.test(f));
    const lines = [];
    for (const f of targets) {
      for (const p of this.syntaxProblems(f, fs.readFileSync(f, "utf8"))) lines.push(`${this.shown(f)}:${p.replace(/^- line (\S+): (.*) \(js\)$/, "$1:1 error: $2 (js)")}`);
    }
    if (!lines.length) return { output: this.R.noProblems(args.path || ""), summary: "Problems · none" };
    return { output: lines.join("\n"), summary: `Problems · ${lines.length}` };
  }

  /**
   * Definitions and uses for JavaScript, by declaration patterns (a stand-in for a language server). Other files have
   * no language support here, as in a VS Code without it: Solder's own outline by their text, as the real tool gives.
   */
  symbols(/** @type {any} */ args) {
    // A path that isn't there, with one file of that name in the workspace: looked at instead, as Solder's own symbols
    // does (when the Solder under test does it).
    if (args.path && String(this.S.tools.WorkspaceTools?.prototype?.symbols ?? "").includes("onlyOfName")) {
      const instead = this.onlyOfName(args.path);
      if (instead) {
        const done = this.symbols({ ...args, path: this.shown(instead) });
        return { ...done, output: this.R.readInstead(path.basename(String(args.path)), this.shown(instead)) + "\n" + done.output };
      }
    }
    const all = this.files().filter((f) => /\.(c|m)?js$/i.test(f));
    // Solder's text outline (src/outline.js), when the Solder under test has it.
    const own = this.R.textOutlineHead && fs.existsSync(path.join(__dirname, "..", "src", "outline.js")) ? require(path.join(__dirname, "..", "src", "outline.js")) : null;
    if (own && !args.name && args.path && !/\.(c|m)?js$/i.test(args.path)) {
      const { full, shown } = this.mustBeFile(args.path);
      const text = fs.readFileSync(full, "utf8");
      const lines = own.outlineLines(own.textOutline(text, full) ?? []);
      const count = text.split(/\r\n|\r|\n/).length - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0);
      if (!lines.length) return { output: this.R.noOutline(shown, count), summary: "Outline · none" };
      return { output: this.R.textOutlineHead(shown, count) + "\n" + lines.slice(0, 400).join("\n"), summary: `Outline of ${shown} (by text)` };
    }
    if (own && args.name && (args.find ?? "definition") === "definition") {
      const name = this.S.tools.plainName(String(args.name));
      const places = args.path ? [this.mustBeFile(args.path).full] : this.files().filter((f) => own.textKind(f));
      const blocks = [];
      for (const f of places) {
        const text = fs.readFileSync(f, "utf8");
        const lines = text.split(/\r\n|\r|\n/);
        for (const { entry, last } of own.definedIn(own.textOutline(text, f) ?? [], name, f, lines.length)) {
          if (blocks.length >= 5) break;
          const end = Math.min(last, entry.start + 79);
          blocks.push(`${this.shown(f)} ${entry.start}–${last}:\n` + lines.slice(entry.start - 1, end).map((l, k) => `${entry.start + k}\t${l}`).join("\n")
            + (end < last ? "\n" + this.R.definitionCut : ""));
        }
      }
      if (blocks.length) return { output: this.R.textDefinitions(name, blocks.length) + "\n\n" + blocks.join("\n\n"), summary: `Definition of ${name} (by text)` };
    }
    if (!args.name) {
      const { full, shown } = this.mustBeFile(args.path);
      const lines = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n").split("\n");
      const entries = [];
      lines.forEach((line, i) => {
        const m = /^\s*(?:export\s+)?(?:async\s+)?(function|class)\s+([\w$]+)/.exec(line) || /^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(line);
        if (!m) return;
        const kind = m.length === 3 ? m[1] : "function";
        const name = m.length === 3 ? m[2] : m[1];
        entries.push(`${kind} ${name} ${i + 1}–${blockEnd(lines, i) + 1}`);
      });
      if (!entries.length) return { output: this.R.noOutline(shown, lines.length), summary: "Outline · none" };
      return { output: this.R.outlineHead(shown, lines.length) + "\n" + entries.join("\n"), summary: `Outline of ${shown}` };
    }
    const name = this.S.tools.plainName(String(args.name));
    const decl = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function\\s+${esc(name)}\\b|class\\s+${esc(name)}\\b|(?:const|let|var)\\s+${esc(name)}\\s*=|${esc(name)}\\s*\\([^)]*\\)\\s*\\{)`);
    const word = new RegExp(`(?<![\\w$])${esc(name)}(?![\\w$])`);
    let note = "";
    if (args.path) {
      const { full, shown } = this.mustBeFile(args.path);
      if (!word.test(fs.readFileSync(full, "utf8"))) note = this.R.notInFile(name, shown) + "\n\n";
    }
    if ((args.find ?? "definition") === "references") {
      const uses = [];
      for (const f of all) fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n").split("\n").forEach((line, i) => { if (word.test(line)) uses.push(`${this.shown(f)}:${i + 1}: ${line.trim()}`); });
      if (!uses.length) return { output: note + this.R.noHitsAtAll(name), summary: "no uses" };
      const files = new Set(uses.map((u) => u.split(":")[0])).size;
      return { output: note + this.R.references(name, uses.length, files) + "\n" + uses.join("\n"), summary: `Uses of ${name}` };
    }
    const blocks = [];
    for (const f of all) {
      const lines = fs.readFileSync(f, "utf8").replace(/\r\n/g, "\n").split("\n");
      lines.forEach((line, i) => {
        if (!decl.test(line) || blocks.length >= 5) return;
        const end = Math.min(blockEnd(lines, i), i + 149);
        blocks.push(`${this.shown(f)} ${i + 1}–${end + 1}:\n` + lines.slice(i, end + 1).map((l, k) => `${i + k + 1}\t${l}`).join("\n"));
      });
    }
    if (!blocks.length) return { output: note + this.R.noHitsAtAll(name), summary: "not found" };
    return { output: note + this.R.definitions(name, blocks.length) + "\n\n" + blocks.join("\n\n"), summary: `Definition of ${name}` };
  }
}

function esc(/** @type {string} */ s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** Where the block that opens on line i ends (by counting braces; i itself when there's none). */
function blockEnd(/** @type {string[]} */ lines, /** @type {number} */ i) {
  let depth = 0;
  let opened = false;
  for (let k = i; k < lines.length; k++) {
    for (const ch of lines[k].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "")) {
      if (ch === "{") { depth++; opened = true; } else if (ch === "}") depth--;
    }
    if (opened && depth <= 0) return k;
    if (!opened && k > i + 2) return i;
  }
  return lines.length - 1;
}

module.exports = { solder, workspaceHost };
