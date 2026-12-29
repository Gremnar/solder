// @ts-check
"use strict";
// Project exports can enclose the extension profile even when the workspace
// doesn't. Keep the boundary independent of particular storage filenames.
const fs = require("node:fs").promises;
const path = require("node:path");

const UNSAFE = "Couldn't verify the project and Solder storage folders. Check their locations and try again.";
const OVERLAP = "Choose a project and a ZIP destination outside Solder's private storage.";

/** @param {import("node:fs").BigIntStats} stat */
function identity(stat) {
  if (!stat.ino) throw new Error(UNSAFE);
  return stat.dev + ":" + stat.ino;
}

/** @param {string} name */
async function location(name, allowFile = false) {
  const real = await fs.realpath(name);
  const stat = await fs.stat(name, { bigint: true });
  if (!stat.isDirectory() && !(allowFile && stat.isFile())) throw new Error(UNSAFE);
  if (identity(stat) !== identity(await fs.stat(real, { bigint: true }))) throw new Error(UNSAFE);
  return { real, id: identity(stat) };
}

/** A workspace store or a configured scratch folder may not exist yet.
 * A dangling junction or a failed lookup of an existing folder is unsafe.
 * @param {string} folder */
async function optionalDirectory(folder) {
  let at = folder;
  for (;;) {
    try { await fs.lstat(at); break; }
    catch (error) {
      if (/** @type {any} */ (error).code !== "ENOENT" || path.dirname(at) === at) throw error;
      at = path.dirname(at);
    }
  }
  const parent = await location(at);
  return at === folder ? parent : null;
}

/** @param {string} root @param {string} name */
function inside(root, name) {
  return root === name || name.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Resolve the source, output parent and private roots before listing. Use
 * physical directory IDs too, so an alternate spelling or drive can neither
 * bypass pruning nor merge unrelated case-sensitive siblings.
 * @param {string} folder @param {string} target @param {string} storage
 * @param {{workspace?:string, scratch?:string, brain?:string}} [options]
 */
async function exportGuard(folder, target, storage, options = {}) {
  const { brain, ...pathOptions } = options;
  if (![folder, target, storage, ...Object.values(pathOptions)].every((p) => p && path.isAbsolute(p))) throw new Error(UNSAFE);
  const root = path.resolve(folder);
  const brainRoot = brain && path.isAbsolute(brain) ? path.resolve(brain) : "";
  const isBrainProtected = (/** @type {string} */ candidate) => {
    if (!brainRoot) return false;
    const rel = path.relative(brainRoot, path.resolve(candidate));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    const parts = rel.split(path.sep);
    const top = parts[0].toLowerCase();
    if (top === "wiki" || top === "facts" || top === "sessions") return true;
    if (parts.length === 1 && /^aboutme.*\.md$/i.test(parts[0])) return true;
    return false;
  };
  const snapshot = async () => {
    try {
      const source = await location(root);
      const output = await location(path.dirname(target));
      const stores = [await location(storage)];
      const workspace = options.workspace && await optionalDirectory(options.workspace);
      if (workspace) stores.push(workspace);
      // The profile itself can live elsewhere while its chats or backups
      // are junctions into this project. Resolve only direct storage links.
      for (const home of stores.slice()) {
        const children = await fs.readdir(home.real, { withFileTypes: true });
        for (const name of children.filter((d) => d.isSymbolicLink()).map((d) => d.name).sort())
          stores.push(await location(path.join(home.real, name), true));
      }
      const scratch = options.scratch && await optionalDirectory(options.scratch);
      if (scratch) stores.push(scratch);
      return { source, output, stores };
    } catch { throw new Error(UNSAFE); }
  };
  const initial = await snapshot();
  const output = path.join(initial.output.real, path.basename(target));
  const ids = new Set(initial.stores.map((s) => s.id));
  const privatePath = (/** @type {string} */ file) => initial.stores.some((s) => inside(s.real, file));
  for (const dir of [initial.source, initial.output]) {
    for (let at = dir.real; ; at = path.dirname(at)) {
      if (ids.has(identity(await fs.stat(at, { bigint: true })))) throw new Error(OVERLAP);
      if (at === path.dirname(at)) break;
    }
  }

  return {
    // A previous archive can be in the project under a different root alias.
    output,
    sourcePath: (/** @type {string} */ file) => path.join(initial.source.real, path.relative(root, file)),

    /** Prune before reading names or counting files against the export limit.
     * @param {string} at */
    async exclude(at) {
      if (at === root) return false; // the listed root itself can be an alias
      if (isBrainProtected(at)) return true;
      const stat = await fs.lstat(at, { bigint: true });
      return !stat.isDirectory() || ids.has(identity(stat));
    },

    /** Pin the file we checked. A hard link could also be a private file.
     * Never follow a substituted parent into storage between list and read.
     * @param {string} file @param {number} limit */
    async read(file, limit) {
      if (isBrainProtected(file)) throw new Error(UNSAFE);
      const before = await fs.lstat(file, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > limit || ids.has(identity(before))) throw new Error(UNSAFE);
      const real = await fs.realpath(file);
      if (!inside(initial.source.real, real) || privatePath(real) || isBrainProtected(real)) throw new Error(UNSAFE);
      const handle = await fs.open(file, "r");
      try {
        const stat = await handle.stat({ bigint: true });
        if (identity(stat) !== identity(before) || stat.nlink !== 1n || stat.size > limit ||
            await fs.realpath(file) !== real) throw new Error(UNSAFE);
        return { data: await handle.readFile(), when: stat.mtime };
      } finally { await handle.close(); }
    },

    /** Do not publish if an alias or a storage location changed mid-export. */
    async validate() {
      if (JSON.stringify(await snapshot()) !== JSON.stringify(initial)) throw new Error(UNSAFE);
      let previous;
      try { previous = await fs.lstat(output, { bigint: true }); }
      catch (error) { if (/** @type {any} */ (error).code !== "ENOENT") throw new Error(UNSAFE); }
      if (previous && (!previous.isFile() || previous.nlink !== 1n || ids.has(identity(previous)))) throw new Error(UNSAFE);
    },
  };
}

module.exports = { exportGuard };
