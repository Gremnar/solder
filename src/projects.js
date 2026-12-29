// @ts-check
"use strict";
/**
 * Projects: a folder you work in, with what goes with it kept in the folder itself, so it can be copied, zipped or
 * committed and work the same for someone else:
 *
 *     MyProject\
 *       AGENTS.md              the project's rules (an instruction file, as anywhere)
 *       .solder\
 *         project.json         {"name": "My project", "skills": {"ps_scripts": false}}   its name, and skills switched on or off in it
 *         skills\*.md          skills only this project's chats are offered
 *
 * The folder is the only place a project is kept. Solder itself remembers just which project folders you use
 * (ProjectList: a small JSON file in its own storage), and each chat remembers its project's folder. Chats are not
 * in the folder: they stay in your VS Code profile.
 *
 * A project made by someone else brings instructions written by them (its rules and skills), so one is only used
 * once you've said so: being on your list is that yes. Nothing in a project folder can change a setting; its skill
 * switches say which skills its own chats are offered, and nothing else.
 * No vscode here: tested under node.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { listSkills } = require("./skills.js");
const { filesUnder } = require("./zip.js");

const DIR = ".solder";
const FILE = "project.json";
const SKILLS = "skills";
const MAX_NAME_CHARS = 60;
/** What's read of a project's rules file (as the panel reads a workspace's). */
const MAX_RULES_CHARS = 40_000;
const MAX_PROJECT_FILE_BYTES = 64 * 1024;

/** A project folder as its key: the same folder however it's spelt. @param {string} folder */
function projectKey(folder) {
  return path.resolve(String(folder || "")).replace(/[\\/]+$/, "").toLowerCase();
}

/** Where a project's skills are. @param {string} folder */
function skillsFolder(folder) {
  return path.join(folder, DIR, SKILLS);
}

/** Why a project's name won't do, or "". @param {string} name */
function nameProblem(name) {
  const text = String(name ?? "").trim();
  if (!text) return "Give the project a name.";
  if (text.length > MAX_NAME_CHARS) return `A project's name can be up to ${MAX_NAME_CHARS} characters.`;
  if (/[\u0000-\u001f]/.test(text)) return "A project's name is one line of plain text.";
  return "";
}

/** Resolve links/junctions, falling back to JS realpath when native realpath isn't supported (e.g. virtual/DFS shares). @param {string} target */
function realFolderPath(target) {
  try { return fs.realpathSync.native(target); } catch { return fs.realpathSync(target); }
}

/** A file that really is in the folder (links followed), so a link by a rule file's name can't bring in another file. */
function ownFile(file, folder, maxBytes = Infinity, /** @type {string|undefined} */ checkedHome = undefined, resolve = realFolderPath) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return false;
    const real = resolve(file).toLowerCase();
    const home = (checkedHome ?? resolve(folder)).toLowerCase().replace(/[\\/]+$/, "");
    return real.startsWith(home + path.sep);
  } catch { return false; }
}

/** Async counterpart of `ownFile` for non-blocking prompt context on slow shares. */
async function ownFileAsync(file, folder, maxBytes = Infinity, /** @type {string|undefined} */ checkedHome = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > maxBytes) return false;
    const real = (await realFolderPathAsync(file, signal)).toLowerCase();
    const home = (checkedHome ?? await realFolderPathAsync(folder, signal)).toLowerCase().replace(/[\\/]+$/, "");
    return real.startsWith(home + path.sep);
  } catch { return false; }
}

/** Refuse to traverse or write `.solder` metadata if `.solder` or `project.json` is a symlink/junction escaping `folder`. */
function assertSafeProjectDir(/** @type {string} */ folder) {
  const home = realFolderPath(folder).toLowerCase().replace(/[\\/]+$/, "");
  const dir = path.join(folder, DIR);
  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) throw new Error("Refusing to write project metadata through a link or file.");
    const realDir = realFolderPath(dir).toLowerCase().replace(/[\\/]+$/, "");
    if (!realDir.startsWith(home + path.sep)) throw new Error("Refusing to write project metadata outside the selected folder.");
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== "ENOENT") throw error;
  }
  const file = path.join(dir, FILE);
  try {
    const flst = fs.lstatSync(file);
    if (flst.isSymbolicLink() || !flst.isFile()) throw new Error("Refusing to write project.json through a link or non-file.");
    const realFile = realFolderPath(file).toLowerCase();
    if (!realFile.startsWith(home + path.sep)) throw new Error("Refusing to write project.json outside the selected folder.");
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== "ENOENT") throw error;
  }
}

/** Whether a folder is a project (it has a readable .solder\project.json). @param {string} folder */
function isProject(folder, resolve = realFolderPath) {
  return readData(folder, undefined, resolve) !== null;
}

/** As with realFolderPath, some mapped folders need the JS fallback.
 * @param {string} file */
async function realFolderPathAsync(file, /** @type {AbortSignal|undefined} */ signal = undefined) {
  signal?.throwIfAborted();
  try { return await fs.promises.realpath(file); }
  catch { signal?.throwIfAborted(); return promisify(fs.realpath)(file); }
}

/** Async version of readName: returns the project's name or null without blocking on slow network shares. @param {string} folder @returns {Promise<string | null>} */
async function readNameAsync(folder) {
  const file = path.join(folder, DIR, FILE);
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_PROJECT_FILE_BYTES) return null;
    const [real, home] = await Promise.all([realFolderPathAsync(file), realFolderPathAsync(folder)]);
    if (!real.toLowerCase().startsWith(home.toLowerCase().replace(/[\\/]+$/, "") + path.sep)) return null;
    const raw = await fs.promises.readFile(file, "utf8");
    const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return label(folder, data);
  } catch { return null; }
}

/** @param {string} folder @param {Record<string, any>} data */
function label(folder, data) {
  const name = typeof data.name === "string" ? data.name.replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, MAX_NAME_CHARS) : "";
  return name || path.basename(path.resolve(folder)) || "Project";
}

/** A project's name from its file: null when the folder isn't a project. @param {string} folder @returns {string | null} */
function readName(folder) {
  const data = readData(folder);
  return data && label(folder, data);
}

/**
 * A project, read from its folder: its name, its rules (the instruction files at its top) and its skills.
 * @param {string} folder @param {string[]} [ruleNames] the instruction file names looked for (plain names)
 * @returns {{path: string, name: string, rules: {name: string, text: string, cut: boolean}[], skills: import("./skills.js").Skill[],
 *            switches: Record<string, boolean>, skillsFolder: string} | null} null when the folder isn't a project (any more)
 */
function readProject(folder, ruleNames = ["AGENTS.md"]) {
  const full = path.resolve(folder);
  let home;
  try { home = realFolderPath(full); } catch { return null; }
  const project = projectPrompt(full, ruleNames, home);
  if (!project) return null;
  const skillsAt = skillsFolder(full);
  let skills = [];
  // Only a skills folder that's really the project's: a junction or link there to somewhere else lists nothing.
  try {
    if (fs.statSync(skillsAt).isDirectory() && realFolderPath(skillsAt).toLowerCase().startsWith(home.toLowerCase().replace(/[\\/]+$/, "") + path.sep)) {
      skills = listSkills([skillsAt]);
    }
  } catch { /* none yet */ }
  return { ...project, skills, skillsFolder: skillsAt };
}

/** Prompt construction lists skills via its scoped tools. Read only the
 * metadata and rules it needs, once per check, including skill switches.
 * @param {string} folder @param {string[]} names */
function projectPrompt(folder, names, /** @type {string|undefined} */ home = undefined) {
  const full = path.resolve(folder);
  const data = readData(full, home);
  return data && { path: full, name: label(full, data), switches: switchesFrom(data.skills), rules: projectRules(full, names, home) };
}

/** @param {string} full @param {string[]} ruleNames */
function projectRules(full, ruleNames, /** @type {string|undefined} */ home = undefined) {
  const rules = [];
  for (const rule of ruleNames) {
    if (!/^[^\\/:]+$/.test(rule) || rule === "." || rule === "..") continue;
    const file = path.join(full, rule);
    if (!ownFile(file, full, Infinity, home)) continue;
    try {
      const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      if (text.trim()) rules.push({ name: rule, text: text.slice(0, MAX_RULES_CHARS), cut: text.length > MAX_RULES_CHARS });
    } catch { /* unreadable: left out */ }
  }
  return rules;
}

/** Async counterpart of `projectRules`, preserving exact ruleNames order with low concurrency.
 * @param {string} full @param {string[]} ruleNames @param {string} [home] */
async function projectRulesAsync(full, ruleNames, home = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
  const valid = ruleNames.filter((rule) => /^[^\\/:]+$/.test(rule) && rule !== "." && rule !== "..");
  if (!valid.length) return [];
  /** @type {({name: string, text: string, cut: boolean} | null)[]} */
  const out = new Array(valid.length).fill(null);
  let cursor = 0;
  const workers = Math.min(4, valid.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < valid.length) {
      signal?.throwIfAborted();
      const i = cursor++;
      const rule = valid[i];
      const file = path.join(full, rule);
      if (!(await ownFileAsync(file, full, Infinity, home, signal))) continue;
      signal?.throwIfAborted();
      try {
        const text = (await fs.promises.readFile(file, "utf8")).replace(/^\uFEFF/, "");
        if (text.trim()) out[i] = { name: rule, text: text.slice(0, MAX_RULES_CHARS), cut: text.length > MAX_RULES_CHARS };
      } catch { /* unreadable: left out */ }
    }
  }));
  return /** @type {{name: string, text: string, cut: boolean}[]} */ (out.filter(Boolean));
}

/** Async counterpart of `projectPrompt`: reads metadata and rules concurrently using the verified folder realpath.
 * @param {string} folder @param {string[]} names @param {string} [home] */
async function projectPromptAsync(folder, names, home = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
  const full = path.resolve(folder);
  let resolvedHome = home;
  if (!resolvedHome) {
    try { resolvedHome = await realFolderPathAsync(full); } catch { return null; }
  }
  signal?.throwIfAborted();
  const [data, rules] = await Promise.all([readDataAsync(full, resolvedHome, signal), projectRulesAsync(full, names, resolvedHome, signal)]);
  return data && { path: full, name: label(full, data), switches: switchesFrom(data.skills), rules };
}

/**
 * A project's skills folder when it's really the project's own (links followed, as the model's tools see it): inside
 * the project's folder, or not made yet where .solder is the project's own. null when it, or .solder, is a junction or
 * link that leads somewhere else, or it can't be told. @param {string} folder @returns {string | null}
 */
function ownSkillsFolder(folder) {
  const full = path.resolve(folder);
  const at = skillsFolder(full);
  try {
    const home = realFolderPath(full).toLowerCase().replace(/[\\/]+$/, "");
    const inside = (/** @type {string} */ place) => realFolderPath(place).toLowerCase().startsWith(home + path.sep);
    if (fs.existsSync(at)) return inside(at) ? at : null;
    // Not made yet: made inside .solder, so that must be the project's own.
    const dir = path.dirname(at);
    return fs.existsSync(dir) && inside(dir) ? at : null;
  } catch { return null; }
}

/**
 * Make a folder a project (its .solder folder, with its name and a place for skills). A folder that's one already
 * is left exactly as it is. @param {string} folder @param {string} [name] the folder's own name when not given
 * @returns {{path: string, name: string, existed: boolean}}
 */
function createProject(folder, name) {
  const full = path.resolve(folder);
  if (!fs.statSync(full).isDirectory()) throw new Error("That isn't a folder.");
  const existingData = readData(full);
  if (existingData !== null) {
    const existingId = typeof existingData.id === "string" && existingData.id.trim() ? existingData.id.trim() : "";
    return { path: full, name: label(full, existingData), ...(existingId ? { id: existingId } : {}), existed: true };
  }
  assertSafeProjectDir(full);
  const existingMeta = path.join(full, DIR, FILE);
  let metaExists = false;
  try { fs.lstatSync(existingMeta); metaExists = true; } catch (error) {
    if (/** @type {any} */ (error)?.code !== "ENOENT") throw error;
  }
  if (metaExists) throw new Error("This folder already has a .solder/project.json file that couldn't be read.");
  const explicit = name !== undefined && String(name).trim() !== "";
  const given = explicit ? String(name).trim() : (path.basename(full) || "Project").slice(0, MAX_NAME_CHARS).trim() || "Project";
  const problem = nameProblem(given);
  if (problem) throw new Error(problem);
  fs.mkdirSync(skillsFolder(full), { recursive: true });
  const id = crypto.randomUUID();
  writeFile(full, { id, name: given });
  return { path: full, name: given, id, existed: false };
}

/** @param {string} folder @param {string} name */
function renameProject(folder, name) {
  const full = path.resolve(folder);
  // Read once, and only the name changed on what was read: a read that fails stops it, rather than writing the name
  // alone over the skill switches and whatever else the file holds.
  const data = readData(full);
  if (!data) throw new Error("That folder isn't a project any more.");
  const problem = nameProblem(name);
  if (problem) throw new Error(problem);
  writeFile(full, { ...data, name: String(name).trim() });
}

/** Written whole to a temporary file first, so a crash never leaves half a project file. */
function writeFile(folder, data) {
  assertSafeProjectDir(folder);
  const file = path.join(folder, DIR, FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertSafeProjectDir(folder);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  try { fs.renameSync(tmp, file); } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * The project a folder is in: the folder itself or the nearest one above it that's a project ("" for none).
 * @param {string} folder @returns {string}
 */
function nearestProject(folder) {
  let at = path.resolve(folder);
  for (let depth = 0; depth < 64; depth++) {
    if (isProject(at)) return at;
    const up = path.dirname(at);
    if (up === at) return "";
    at = up;
  }
  return "";
}

/**
 * Projects in or just under these folders (a window's): each folder itself or the nearest project above it, and the
 * folders directly inside it. Looked for without holding anything up: every step is asynchronous, a few at a time, and
 * it gives up at `ms`. On a network drive, hundreds of folders are hundreds of round trips; done in one go, as this
 * was, that froze the Projects screen for seconds as it opened.
 * @param {string[]} folders @param {{ms?: number, signal?: AbortSignal}} [options] @returns {Promise<{path: string, name: string}[]>}
 */
async function findProjects(folders, options = {}) {
  const until = Date.now() + (options.ms ?? 15_000);
  const over = () => Date.now() > until || !!options.signal?.aborted;
  const marked = async (/** @type {string} */ folder) => {
    try { return (await fs.promises.stat(path.join(folder, DIR, FILE))).isFile(); } catch { return false; }
  };
  /** @type {string[]} */
  const candidates = [];
  for (const folder of folders) {
    if (!folder || over()) continue;
    // The folder, or the nearest one above it that's a project.
    let at = path.resolve(folder);
    for (let depth = 0; depth < 64 && !over(); depth++) {
      if (await marked(at)) { candidates.push(at); break; }
      const up = path.dirname(at);
      if (up === at) break;
      at = up;
    }
    let inside = [];
    try {
      inside = (await fs.promises.readdir(folder, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules").slice(0, 300).map((entry) => path.join(folder, entry.name));
    } catch { inside = []; }
    for (let index = 0; index < inside.length && !over(); index += 16) {
      const batch = inside.slice(index, index + 16);
      const hits = await Promise.all(batch.map(marked));
      batch.forEach((dir, n) => { if (hits[n]) candidates.push(dir); });
    }
  }
  /** @type {{path: string, name: string}[]} */
  const found = [];
  const seenKeys = new Set();
  const uniqueCandidates = candidates.filter((folder) => {
    const key = projectKey(folder);
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    return true;
  });
  for (let i = 0; i < uniqueCandidates.length && !over(); i += 8) {
    const batch = uniqueCandidates.slice(i, i + 8);
    const names = await Promise.all(batch.map((folder) => readNameAsync(folder)));
    if (over()) break;
    batch.forEach((folder, n) => {
      if (names[n] !== null) found.push({ path: path.resolve(folder), name: /** @type {string} */ (names[n]) });
    });
  }
  return found;
}

/** Folders left out of a whole-folder export: git's own store and installed packages, which are big and remade elsewhere. */
const EXPORT_SKIP = new Set([".git", "node_modules"]);

/**
 * What goes in a project's export, as entries for a zip, all under the folder's own name (so unzipping gives the
 * folder back). "own": the project's own files alone, its rules (the instruction files at its top) and its .solder
 * folder. "all": everything in the folder but git's store and node_modules. Links and junctions are never followed.
 * @param {string} folder @param {"own" | "all"} what @param {string[]} [ruleNames]
 * @param {{limit?: number, signal?: AbortSignal, exclude?: (at: string) => Promise<boolean>}} [options]
 * @returns {Promise<{entries: {name: string, file: string}[], tooMany: boolean, top: string}>}
 */
async function exportEntries(folder, what, ruleNames = ["AGENTS.md"], options = {}) {
  const full = path.resolve(folder);
  if (options.exclude && await options.exclude(path.join(full, DIR)))
    throw new Error("The project's .solder folder is linked or private. Choose a different project.");
  if (readName(full) === null) throw new Error("That folder isn't a project any more.");
  const top = path.basename(full).replace(/[\\/:*?"<>|]/g, "_") || "project";
  if (what === "all") {
    const listed = await filesUnder(full, top, { ...options, skip: (name) => EXPORT_SKIP.has(name.toLowerCase()) });
    return { ...listed, top };
  }
  /** @type {{name: string, file: string}[]} */
  const entries = [];
  for (const rule of ruleNames) {
    if (!/^[^\\/:]+$/.test(rule) || rule === "." || rule === "..") continue;
    const file = path.join(full, rule);
    if (ownFile(file, full)) entries.push({ name: `${top}/${rule}`, file });
  }
  const own = await filesUnder(path.join(full, DIR), `${top}/${DIR}`, options);
  return { entries: [...entries, ...own.entries], tooMany: own.tooMany, top };
}

/**
 * The project folders you use, in the order added: a small JSON file in Solder's own storage. Being on it is your yes
 * to a project's rules and skills. A file that can't be read is an empty list; saving can fail quietly (the list
 * lives on in memory).
 *
 * Every VS Code window has its own copy of this, over the one file. So the file is the list: it's looked at again
 * before the list is used (at most once a second) and always just before it's changed, and a change is made to the
 * list as the file has it then. A window that only held the list it started with would put back a project another
 * window had removed, and with it your yes to that project's rules, the next time it saved anything.
 */
class ProjectList {
  /** @param {string} file @param {{every?: number}} [options] every: how long, in ms, a look at the file holds good */
  constructor(file, options = {}) {
    this.file = file;
    this.every = options.every ?? 1000;
    /** @type {{path: string, added: number, id?: string}[]} */
    this.items = [];
    /** Local normalized-path -> logical project UUID map persisted in `projects.json` across remove/re-add. @type {Record<string, string>} */
    this.knownIds = Object.create(null);
    /** The file's text as last read or written: the list is read again when it differs. @type {string | null} */
    this.text = null;
    this.looked = 0;
    this._sync(true);
  }

  /** The list as the file has it now, if it changed since this window read or wrote it. @param {boolean} [now] look whatever the time */
  _sync(now = false) {
    if (!now && Date.now() - this.looked < this.every) return;
    this.looked = Date.now();
    let text;
    // Not there (nothing saved yet), or it can't be read just now: the list stays as this window has it.
    try { text = fs.readFileSync(this.file, "utf8"); } catch { return; }
    if (text === this.text) return;
    try {
      const data = JSON.parse(text);
      const seen = new Set();
      /** @type {Record<string, string>} */
      const known = Object.create(null);
      if (data?.knownIds && typeof data.knownIds === "object" && !Array.isArray(data.knownIds)) {
        for (const [k, v] of Object.entries(data.knownIds)) {
          if (typeof v === "string" && v.trim()) known[String(k).toLowerCase()] = v.trim();
        }
      }
      this.items = (Array.isArray(data?.projects) ? data.projects : [])
        .filter((/** @type {any} */ item) => item && typeof item.path === "string" && item.path.trim() && path.isAbsolute(item.path))
        .map((/** @type {any} */ item) => {
          const resolved = path.resolve(item.path);
          const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
          if (id) known[projectKey(resolved)] = id;
          return {
            path: resolved,
            added: Number(item.added) || 0,
            ...(id ? { id } : {}),
          };
        })
        .filter((/** @type {any} */ item) => !seen.has(projectKey(item.path)) && seen.add(projectKey(item.path)));
      this.knownIds = known;
      this.text = text;
    } catch { /* not a list: as this window has it */ }
  }

  /** Acquire a lightweight recoverable lockfile around read-modify-write so two windows never clobber updates. */
  _withLock(/** @type {() => any} */ fn) {
    const lock = `${this.file}.lock`;
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let locked = false;
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); } catch { /* handled below */ }
    const waitBuf = typeof SharedArrayBuffer === "function" && typeof Atomics?.wait === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const fd = fs.openSync(lock, "wx");
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), "utf8"); } finally { fs.closeSync(fd); }
        locked = true;
        break;
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== "EEXIST") throw error;
        let stale = false;
        let prevRaw = "";
        try {
          const st = fs.statSync(lock);
          const age = Date.now() - st.mtimeMs;
          if (age > 15_000) stale = true;
          else {
            prevRaw = fs.readFileSync(lock, "utf8");
            if (!prevRaw.trim()) {
              if (age > 2_000) stale = true; // allow creator time to write payload after open("wx")
            } else {
              const info = JSON.parse(prevRaw);
              const pid = Number(info?.pid);
              if (pid && pid !== process.pid) {
                try { process.kill(pid, 0); } catch (e) { if (/** @type {any} */ (e)?.code === "ESRCH") stale = true; }
              }
            }
          }
        } catch (e) {
          if (/** @type {any} */ (e)?.code === "ENOENT") continue;
          try { if (Date.now() - fs.statSync(lock).mtimeMs > 2_000) stale = true; } catch { continue; }
        }
        if (stale) {
          try {
            if (!prevRaw || fs.readFileSync(lock, "utf8") === prevRaw) fs.rmSync(lock, { force: true });
          } catch { /* ignore */ }
          continue;
        }
        if (waitBuf) Atomics.wait(waitBuf, 0, 0, 20);
      }
    }
    if (!locked) throw new Error("Solder's project list is busy in another window; try again.");
    try { return fn(); } finally {
      if (locked) {
        try {
          const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
          if (cur?.token === token) fs.rmSync(lock, { force: true });
        } catch { /* gone */ }
      }
    }
  }

  /** Persist `items` (and retained `knownIds`) to disk atomically; returns true on disk replace. */
  _saveItems(/** @type {{path: string, added: number, id?: string}[]} */ nextItems, /** @type {Record<string, string>} */ nextKnown = this.knownIds) {
    const payload = Object.keys(nextKnown).length ? { projects: nextItems, knownIds: nextKnown } : { projects: nextItems };
    const text = JSON.stringify(payload, null, 2);
    // A temporary file of this window's own: two windows saving at once don't write into each other's.
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, text, "utf8");
      fs.renameSync(temporary, this.file);
      this.items = nextItems;
      this.knownIds = nextKnown;
      this.text = text;
      return true;
    } catch {
      try { fs.rmSync(temporary, { force: true }); } catch { /* left */ }
      this.items = nextItems;
      this.knownIds = nextKnown;
      return false;
    }
  }

  /** @param {string} folder */
  has(folder) {
    if (!folder) return false;
    this._sync();
    const key = projectKey(folder);
    return this.items.some((item) => projectKey(item.path) === key);
  }

  /** The folders, in the order added. */
  paths() { this._sync(); return this.items.map((item) => item.path); }

  /** @param {string} folder @param {string} [explicitId] @returns {boolean} whether it was new */
  add(folder, explicitId = "") {
    return this._withLock(() => {
      this._sync(true);
      const key = projectKey(folder);
      if (!folder || this.items.some((item) => projectKey(item.path) === key)) return false;
      const chosenId = (typeof explicitId === "string" && explicitId.trim())
        || this.knownIds[key]
        || crypto.randomUUID();
      const nextKnown = { ...this.knownIds, [key]: chosenId };
      const next = [...this.items, { path: path.resolve(folder), added: Date.now(), id: chosenId }];
      this._saveItems(next, nextKnown);
      return true;
    });
  }

  /**
   * Read-only logical identity for a project folder strictly from local `projects.json` metadata.
   * Performs ZERO workspace filesystem I/O and NEVER writes on inspection.
   * @param {string} folder @returns {{id: string, title: string} | null}
   */
  identity(folder) {
    if (typeof folder !== "string" || !folder.trim()) return null;
    this._sync();
    const full = path.resolve(folder);
    const key = projectKey(full);
    const entry = /** @type {any} */ (this.items.find((item) => projectKey(item.path) === key));
    const title = path.basename(full) || "Project";
    if (entry && typeof entry.id === "string" && entry.id.trim()) {
      return { id: entry.id.trim(), title };
    }
    if (this.knownIds[key]) {
      return { id: this.knownIds[key], title };
    }
    return { id: deterministicProjectId(full), title };
  }

  /** Off the list (the folder and its files are left as they are, and `knownIds` preserves the logical ID for re-add). @param {string} folder */
  remove(folder) {
    this._withLock(() => {
      this._sync(true);
      const key = projectKey(folder);
      const removed = this.items.find((item) => projectKey(item.path) === key);
      const effectiveId = removed
        ? ((typeof removed.id === "string" && removed.id.trim()) || this.knownIds[key] || deterministicProjectId(removed.path))
        : "";
      const nextKnown = effectiveId ? { ...this.knownIds, [key]: effectiveId } : { ...this.knownIds };
      const next = this.items.filter((item) => projectKey(item.path) !== key);
      if (next.length !== this.items.length && !this._saveItems(next, nextKnown))
        throw new Error("Couldn't save the project list. Removal applies only in this window until you retry.");
    });
  }
}

const MAX_SWITCHES = 500;
const MAX_SWITCH_NAME = 200;
/**
 * What's in a project's file, as an object: null when the folder isn't a project (no file, not the folder's own, too
 * big, or not an object). @param {string} folder @returns {Record<string, any> | null}
 */
function readData(folder, /** @type {string|undefined} */ home = undefined, resolve = realFolderPath) {
  const file = path.join(folder, DIR, FILE);
  try {
    if (!ownFile(file, folder, MAX_PROJECT_FILE_BYTES, home, resolve)) return null;
    const text = fs.readFileSync(file, "utf8");
    const data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

/** Async counterpart of `readData`. @param {string} folder @returns {Promise<Record<string, any> | null>} */
async function readDataAsync(folder, /** @type {string|undefined} */ home = undefined, /** @type {AbortSignal|undefined} */ signal = undefined) {
  const file = path.join(folder, DIR, FILE);
  try {
    if (!(await ownFileAsync(file, folder, MAX_PROJECT_FILE_BYTES, home, signal))) return null;
    signal?.throwIfAborted();
    const text = await fs.promises.readFile(file, "utf8");
    const data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

/**
 * A project's skill switches: skills switched on or off in this project's chats, whatever they are everywhere else.
 * They're in the project's file, so they travel with it. All they decide is which skills this project's chats are
 * offered: they can't change a setting, and the organization's skills stay on whatever they say.
 * @param {string} folder @returns {Record<string, boolean>} by lower-case skill name ({} when there are none, or it isn't a project)
 */
function projectSwitches(folder) {
  return switchesFrom(readData(path.resolve(folder))?.skills);
}

/**
 * Set a skill's switch in a project, or take it away (null: the skill is as it is everywhere). The rest of the file is
 * kept as it is. @param {string} folder @param {string} name @param {boolean | null} on
 */
function setProjectSwitch(folder, name, on) {
  const full = path.resolve(folder);
  const data = readData(full);
  const skill = String(name).trim().toLowerCase();
  if (!data) throw new Error("That folder isn't a project any more.");
  if (!skill || skill.length > MAX_SWITCH_NAME) return;
  const switches = { ...switchesFrom(data.skills) };
  if (on === null) delete switches[skill];
  else if (Object.keys(switches).length < MAX_SWITCHES || skill in switches) switches[skill] = !!on;
  const next = { ...data };
  if (Object.keys(switches).length) next.skills = switches; else delete next.skills;
  writeFile(full, next);
}

/** The switches in a project's file: names with true or false, nothing else. @param {unknown} value @returns {Record<string, boolean>} */
function switchesFrom(value) {
  /** @type {Record<string, boolean>} */
  const out = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [name, on] of Object.entries(value).slice(0, MAX_SWITCHES)) {
    const key = name.trim().toLowerCase();
    if (key && key.length <= MAX_SWITCH_NAME && typeof on === "boolean") out[key] = on;
  }
  return out;
}

/** Deterministic logical ID fallback for a project path (zero workspace filesystem I/O). @param {string} folder */
function deterministicProjectId(folder) {
  return crypto.createHash("sha256").update("project:" + projectKey(folder)).digest("hex").slice(0, 32);
}

/**
 * Stable logical project UUID from `.solder/project.json` (read-only by default; never writes on inspection).
 * Pure JSON metadata — zero `realpathSync` or mapped-drive/SMB checks.
 * @param {string} folder @param {{write?: boolean}} [opts] @returns {{id: string, title: string} | null}
 */
function logicalProject(folder, opts = {}) {
  if (typeof folder !== "string" || !folder.trim()) return null;
  const full = path.resolve(folder);
  const file = path.join(full, DIR, FILE);
  let data;
  try {
    const raw = fs.readFileSync(file, "utf8");
    data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  } catch { return null; }
  const title = label(full, data);
  if (typeof data.id === "string" && data.id.trim()) {
    return { id: data.id.trim(), title };
  }
  if (!opts.write) {
    return { id: deterministicProjectId(full), title };
  }
  const id = crypto.randomUUID();
  try {
    const next = { ...data, id };
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    try { fs.renameSync(tmp, file); } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  } catch {
    return { id: deterministicProjectId(full), title };
  }
  return { id, title };
}

module.exports = { ProjectList, projectSwitches, setProjectSwitch, findProjects, exportEntries, projectLabel: readName, projectLabelAsync: readNameAsync, readProject, createProject, renameProject, nearestProject, isProject, nameProblem, projectKey, skillsFolder,
  projectPrompt, projectPromptAsync, ownSkillsFolder, logicalProject, deterministicProjectId, DIR, MAX_NAME_CHARS };
