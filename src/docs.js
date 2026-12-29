// @ts-check
"use strict";
/**
 * Keyword search over the user's own docs folders, in a local SQLite full-text index (node:sqlite,
 * which VS Code's runtime ships, with FTS5: BM25 ranking and stemming, so "schematics" finds
 * "schematic"). Ported from Alloy's docsearch. Nothing here talks to the network: the model only sees
 * the passages a search returns, as it would with read_file.
 *
 * What it reads: any plain text (Markdown, HTML, XML, JSON, CSV, logs, code, headers…, in UTF-8 or
 * UTF-16 with a BOM) and Word, Excel and PowerPoint files (.docx, .xlsx, .pptx: zips of XML, read with
 * node:zlib). Not PDFs, images, scans or the old binary .doc/.xls/.ppt.
 *
 * Files are split into sections of about SECTION_CHARS, each located by its lines (as read_file numbers
 * them, Office files included) and the heading above it, and read again only when their time or size
 * changes. No `vscode` here: tested under plain node.
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const SECTION_CHARS = 1_400;
const MAX_FOLDER_FILES = 20_000;
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_OFFICE_BYTES = 40 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;
const MAX_LINE_CHARS = 4_000;
const MAX_SHEET_ROWS = 20_000;
const RESULT_COUNT = 5;
/** The index's layout: a lower one (passages cut the old way) is rebuilt once. 2: "#" is a heading only in Markdown and Office. */
const INDEX_VERSION = 2;
/** Files whose "# " lines are headings (Office files are converted to Markdown). */
const MARKDOWN = new Set([".md", ".markdown", ".mdx", ".mdown"]);
/** A folder no longer listed keeps its index this long (so a settings mishap doesn't cost a rebuild and its tokens). */
const UNLISTED_KEPT_MS = 14 * 24 * 60 * 60 * 1000;
/** How many files are left out of the index in one transaction, with a pause after each batch. */
const FORGET_BATCH = 200;
/** An embedding run of this many passages or more asks first, with its estimated cost. */
const CONFIRM_PASSAGES = 300;
/** The longest wait between two batches when pacing to a rate (a rate set absurdly low doesn't hang the run). */
const PACE_MAX_MS = 5 * 60_000;

/** Wait so long, or until stopped. @param {number} ms @param {AbortSignal} [signal] @returns {Promise<void>} */
function paused(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The shared embeddings folder is asked again for what it didn't have, and gone over again with nothing changed, this often. */
const SHARED_AGAIN_MS = 10 * 60 * 1000;
/** Passages sent to the embeddings model at once (and max total chars per batch so long-line passages stay well under gateway limits). */
const EMBED_BATCH = 32;
const EMBED_BATCH_CHARS = 24_000;
/** How old a cross-window embed.lock file must be before another window treats it as stale. */
const EMBED_LEASE_MS = 90_000;
/** How many each search takes from the keyword ranking and from the meaning ranking before they're merged. */
const CANDIDATES = 50;
/**
 * How near in meaning a passage must be to a question to count (unit vectors' dot product). Without a floor, a
 * question about nothing in the docs still brings back its nearest passages, which are noise. Measured with real
 * questions against real docs: related passages scored 0.61 and up but for one outlier, the best unrelated 0.545 at
 * most, so 0.58 keeps the related and lets none of the unrelated through. Embeddings models score on their own
 * scales, so another model may want another floor: the log shows each search's best similarity, to tune by, and the
 * meaningFloor setting overrides this.
 */
const MEANING_FLOOR = 0.58;

/**
 * The floor in use. @param {unknown} [setting] the meaningFloor setting: a number above 0 and up to 1 is the floor,
 * anything else (0, the default) leaves MEANING_FLOOR @returns {number}
 */
function meaningFloor(setting) {
  const own = Number(setting);
  return Number.isFinite(own) && own > 0 && own <= 1 ? own : MEANING_FLOOR;
}

/** Reciprocal rank fusion's constant: a passage high in either ranking does well; one high in both, best. */
const FUSION_K = 60;
const SKIP_FOLDERS = new Set([".git", ".svn", ".hg", "node_modules", "__pycache__", ".venv", "venv",
  "$recycle.bin", "system volume information"]);
const OFFICE = new Set([".docx", ".docm", ".dotx", ".xlsx", ".xlsm", ".pptx", ".pptm"]);
/**
 * Never text (the NUL check would skip most of these anyway; this saves reading them). The folder walk leaves them out
 * too: not looked at, not kept in the index's file list, and not counted toward a folder's file limit (a build's
 * output could fill it before the documents were reached).
 */
const BINARY = new Set([".pdf", ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".tif", ".tiff", ".webp", ".heic",
  ".zip", ".7z", ".rar", ".gz", ".tgz", ".bz2", ".xz", ".cab", ".msi", ".exe", ".dll", ".sys", ".so", ".dylib",
  ".bin", ".obj", ".o", ".lib", ".a", ".pdb", ".class", ".jar", ".pyc", ".doc", ".xls", ".ppt", ".msg", ".pst",
  ".mp3", ".mp4", ".wav", ".avi", ".mov", ".mkv", ".ttf", ".otf", ".woff", ".woff2", ".iso", ".img", ".vhd",
  ".vhdx", ".vsix", ".nupkg", ".db", ".sqlite", ".mdb", ".accdb", ".psd", ".dwg",
  // Build output and other machine files (2026-11-27: a docs folder held a Rust build's).
  ".rlib", ".rmeta", ".pch", ".ipch", ".idb", ".ilk", ".exp", ".node", ".wasm", ".dmp", ".lnk", ".pak", ".map"]);
/** Generated lockfiles and minified bundles that waste index space and embedding tokens without holding docs. */
const SKIP_FILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "composer.lock", "poetry.lock", "gemfile.lock"]);
const MINIFIED_FILE = /\.min\.(?:js|css)$/i;
/** A folder holding this file is a cache (the Cache Directory Tagging convention: Rust's target folder, among others). */
const CACHE_TAG = "cachedir.tag";

/** Whether this runtime has node:sqlite with FTS5 (VS Code's does; very old ones don't). */
function available() {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
    db.close();
    return true;
  } catch { return false; }
}

// ------------------------------------------------------------------ reading files --

/** Errors that permanently mark an Office file unsupported (not transient half-saved zip corruption). */
const PERMANENT_OFFICE_ERROR = /an encrypted file|zip64 isn't supported|too large unpacked/i;

/**
 * Extract text from raw Office zip bytes (also called inside `src/worker.js`).
 * Returns `null` only for permanently unsupported Office files; throws on truncated/damaged zips
 * so `DocsIndex._refresh()` preserves existing passages and paid vectors while Word/Excel finishes saving.
 * @param {Buffer | Uint8Array} data @param {string} ext @returns {string | null}
 */
function extractOfficeBytes(data, ext) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  try {
    return officeText(buf, ext);
  } catch (error) {
    if (PERMANENT_OFFICE_ERROR.test(String(/** @type {any} */ (error)?.message || error))) return null;
    throw error;
  }
}

/**
 * A file's text as Solder reads it: plain text decoded, an Office file converted (headings, sheets and
 * slides as Markdown headings). null when it isn't text Solder can read. A file that can't be read at all (in use,
 * a share that dropped, or a half-saved truncated Office zip) throws: that says nothing about what's in it.
 * When `options.offload` is true, Office zip/XML extraction runs off the Extension Host via `node:worker_threads`.
 * @param {string} full @param {{offload?: boolean, signal?: AbortSignal}} [options] @returns {Promise<string | null>}
 */
async function documentText(full, options = {}) {
  const ext = path.extname(full).toLowerCase();
  const stat = await fs.promises.stat(full);
  if (OFFICE.has(ext)) {
    if (stat.size > MAX_OFFICE_BYTES) return null;
    const data = await fs.promises.readFile(full);
    if (options.offload) {
      const { runWorkerTask } = require("./worker.js");
      return runWorkerTask("extractOffice", { ext, data }, { timeoutMs: 20_000, signal: options.signal });
    }
    return extractOfficeBytes(data, ext);
  }
  if (BINARY.has(ext) || stat.size > MAX_TEXT_BYTES) return null;
  return withoutSignatures(decodeText(await fs.promises.readFile(full)));
}

/**
 * Code-signing blocks (Authenticode), as PowerShell (.ps1/.ps1xml), VBScript and JScript files carry them:
 * a begin line, about 100 to 200 lines of base64, an end line. Several thousand tokens the model can do nothing with.
 */
const SIGNATURE_BEGIN = /^\s*(?:(#|''|\/\/) SIG \1 Begin signature block|<!--\s*SIG # Begin signature block\s*-->)\s*$/i;
const SIGNATURE_END = /^\s*(?:(#|''|\/\/) SIG \1 End signature block|<!--\s*SIG # End signature block\s*-->)\s*$/i;
/** A quick test before looking line by line. */
const SIGNED = /SIG (?:#|''|\/\/) Begin signature block/i;

/**
 * The signature blocks' contents, between their begin and end lines: [first, last] line indexes (0-based).
 * @param {string[]} lines @returns {[number, number][]}
 */
function signatureBlocks(lines) {
  /** @type {[number, number][]} */
  const blocks = [];
  let open = -1;
  for (let index = 0; index < lines.length; index++) {
    if (open < 0) { if (SIGNATURE_BEGIN.test(lines[index])) open = index; }
    else if (SIGNATURE_END.test(lines[index])) { if (index - open > 1) blocks.push([open + 1, index - 1]); open = -1; }
  }
  return blocks;
}

/** Text with each signature's contents taken out (its begin and end lines stay). @param {string} text */
function withoutSignatures(text) {
  if (!SIGNED.test(text)) return text;
  const lines = text.split(/\r\n|\r|\n/);
  for (const [first, last] of signatureBlocks(lines).reverse()) lines.splice(first, last - first + 1);
  return lines.join("\n");
}

/** Whether read_file should go through documentText (an Office file). @param {string} full */
function isOffice(full) {
  return OFFICE.has(path.extname(full).toLowerCase());
}

/** SQLite 3 magic header (16 bytes). */
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_SAMPLE_ROWS = 5;
const SQLITE_MAX_TABLES = 60;
const SQLITE_MAX_CELL_CHARS = 200;

/** Whether `full` begins with the SQLite 3 magic header (independent of extension). @param {string} full @param {Buffer} [bytes] */
function isSqlite(full, bytes) {
  if (bytes) return bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER);
  let fd = -1;
  try {
    fd = fs.openSync(full, "r");
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return n === SQLITE_HEADER.length && head.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/** @param {string} name */
const quoteSqliteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** @param {unknown} value */
function formatSqliteCell(value) {
  if (value === null || value === undefined) return "NULL";
  if (value instanceof Uint8Array) return `<${value.length.toLocaleString("en-US")} bytes>`;
  const text = String(value).replace(/[\r\n]+/g, " ");
  return text.length <= SQLITE_MAX_CELL_CHARS ? text : text.slice(0, SQLITE_MAX_CELL_CHARS) + "…";
}

const SQLITE_COUNT_CAP = 10_000;
const SQLITE_CELL_MAX = 120;

/**
 * Read-only overview of a SQLite 3 database: tables, views, schemas, bounded row counts, and sample rows.
 * Views show their CREATE VIEW definition without executing them (an expensive or recursive view can't stall
 * inspection). Table counts cap at SQLITE_COUNT_CAP+ and text/blob cells are truncated in SQL before materializing.
 * Uses Node's built-in `node:sqlite` opened read-only (`query_only = ON`, falling back to `?mode=ro&immutable=1`
 * for WAL files on read-only shares). Returns null when `node:sqlite` is unavailable or the file cannot be opened.
 * @param {string} full @returns {string | null}
 */
function sqliteOverview(full) {
  if (!available()) return null;
  const { DatabaseSync } = require("node:sqlite");
  /** @type {any} */
  let db = null;
  const uri = pathToFileURL(path.resolve(full)).href + "?mode=ro&immutable=1";
  // Immutable first, so nothing beside the file (a -wal or -shm someone left there) is read or locked; the plain path
  // only for a file that won't open that way. Its schema isn't trusted to run functions while it's looked at.
  for (const target of [uri, full]) {
    try {
      db = new DatabaseSync(target, { readOnly: true });
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 250; PRAGMA query_only = ON;");
      db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
      break;
    } catch {
      if (db) try { db.close(); } catch { /* ignore */ }
      db = null;
    }
  }
  if (!db) return null;
  try {
    const objects = /** @type {{type: string, name: string, sql: string | null}[]} */ (
      db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    );
    if (!objects.length) return "The database has no tables.";
    const shown = objects.slice(0, SQLITE_MAX_TABLES);
    const parts = [`The database has ${objects.length} table${objects.length === 1 ? "" : "s"}/view${objects.length === 1 ? "" : "s"} (read-only):`];
    for (const obj of shown) {
      if (obj.type === "view") {
        // Never execute arbitrary views (recursive CTEs or cross joins can stall indefinitely).
        parts.push(`\n## view ${obj.name} · view`);
        if (obj.sql) parts.push(String(obj.sql).trim());
        continue;
      }
      if (/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(obj.sql || ""))) {
        // Nor virtual tables: reading one runs its module's code over whatever the file holds. Shown as views are.
        parts.push(`\n## table ${obj.name} · virtual table`);
        parts.push(String(obj.sql).trim());
        continue;
      }
      const ident = quoteSqliteIdent(obj.name);
      let size = "";
      /** @type {string[]} */
      let sample = [];
      try {
        const row = /** @type {any} */ (db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM ${ident} LIMIT ${SQLITE_COUNT_CAP + 1})`).get());
        const rawCount = Number(row?.n) || 0;
        const cappedCount = rawCount > SQLITE_COUNT_CAP;
        size = cappedCount
          ? `${SQLITE_COUNT_CAP.toLocaleString("en-US")}+ rows`
          : `${rawCount.toLocaleString("en-US")} row${rawCount === 1 ? "" : "s"}`;
        if (rawCount > 0) {
          let infoCols = /** @type {{name: string}[]} */ ([]);
          try { infoCols = /** @type {any[]} */ (db.prepare(`PRAGMA table_info(${ident})`).all()); } catch { /* virtual table */ }
          const selectExpr = infoCols.length
            ? infoCols.map((col) => {
                const c = quoteSqliteIdent(String(col.name));
                return `CASE WHEN typeof(${c}) = 'blob' THEN '<' || length(${c}) || ' bytes>' `
                  + `WHEN typeof(${c}) = 'text' AND length(${c}) > ${SQLITE_CELL_MAX} THEN substr(${c}, 1, ${SQLITE_CELL_MAX}) || '…' `
                  + `ELSE ${c} END AS ${c}`;
              }).join(", ")
            : "*";
          const stmt = db.prepare(`SELECT ${selectExpr} FROM ${ident} LIMIT ${SQLITE_SAMPLE_ROWS}`);
          const rows = /** @type {Record<string, unknown>[]} */ (stmt.all());
          const cols = infoCols.length
            ? infoCols.map((c) => String(c.name))
            : (typeof stmt.columns === "function"
              ? stmt.columns().map((/** @type {any} */ c) => String(c.name))
              : (rows[0] ? Object.keys(rows[0]) : []));
          if (cols.length) {
            sample = [
              `First ${Math.min(rawCount, rows.length)}:`,
              cols.join(" | "),
              ...rows.map((r) => cols.map((c) => formatSqliteCell(r[c])).join(" | ")),
            ];
          }
        }
      } catch (error) {
        size = `can't be read here (${error instanceof Error ? error.message : String(error)})`;
      }
      parts.push(`\n## ${obj.type} ${obj.name} · ${size}`);
      if (obj.sql) parts.push(String(obj.sql).trim());
      if (sample.length) parts.push(...sample);
    }
    if (objects.length > shown.length) {
      parts.push(`\n… and ${objects.length - shown.length} more table(s)/view(s) not shown.`);
    }
    return parts.join("\n");
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** Windows-1252 mapping for bytes 0x80-0x9F (0x00-0x7F and 0xA0-0xFF match Unicode 1:1; the 5 undefined gaps keep their code point). */
const CP1252_HIGH = "\u20AC\x81\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\x8D\u017D\x8F\x90\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\x9D\u017E\u0178";
/** @type {Map<number, number>} */
const CP1252_REVERSE = new Map(Array.from(CP1252_HIGH, (ch, i) => [ch.charCodeAt(0), 0x80 + i]));

/** Decode raw bytes as Windows-1252 without ICU dependency (lossless round-trip for legacy ANSI files). @param {Buffer} data */
function decodeWindows1252(data) {
  let out = "";
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    out += b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : String.fromCharCode(b);
  }
  return out;
}

/** Encode text as Windows-1252, or return null if any character cannot be represented in Windows-1252. @param {string} text */
function encodeWindows1252(text) {
  const bytes = Buffer.allocUnsafe(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f || (code >= 0xa0 && code <= 0xff)) { bytes[i] = code; continue; }
    const mapped = CP1252_REVERSE.get(code);
    if (mapped === undefined) return null;
    bytes[i] = mapped;
  }
  return bytes;
}

/** Whether raw bytes are legacy single-byte Windows-1252 (not UTF-16, not binary, and invalid UTF-8). @param {Buffer} data */
function isWindows1252(data) {
  if (!data || !data.length) return false;
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) return false;
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return false;
  if (data.subarray(0, 8192).includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(data); return false; } catch { return true; }
}

/** Bytes as text: UTF-16 with a BOM, else strict UTF-8, else Windows-1252; null for binary (a NUL early on). @param {Buffer} data */
function decodeText(data) {
  try {
    if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
    if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  } catch { return null; }
  if (data.subarray(0, 8192).includes(0)) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    return decodeWindows1252(data);
  }
}

/**
 * The entries of a zip whose names pass `wanted`, unpacked (stored or deflated; no zip64, no encryption: those
 * throw). What they unpack to in all may not pass `max`: counted as they really unpack, not as their headers claim.
 * @param {Buffer} data @param {(name: string) => boolean} wanted @param {number} [max] @returns {Map<string, Buffer>}
 */
function unzip(data, wanted, max = MAX_UNZIPPED_BYTES) {
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 65_557); at--) {
    if (data.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Error("not a zip file");
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  if (at === 0xffffffff || count === 0xffff) throw new Error("zip64 isn't supported");
  /** @type {Map<string, Buffer>} */
  const out = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new Error("a damaged zip file");
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const packed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const extraLength = data.readUInt16LE(at + 30);
    const commentLength = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (!wanted(name)) continue;
    if (flags & 1) throw new Error("an encrypted file");
    if (total + size > max) throw new Error("too large unpacked"); // what it claims, before unpacking any of it
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error("a damaged zip file");
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const body = data.subarray(start, start + packed);
    let unpacked;
    if (method === 0) unpacked = body;
    else if (method === 8) {
      // Never past what's left of the allowance, however little the entry claims.
      const left = max - total;
      const limit = Math.min(Math.max(size, 1) + 1024, left + 1);
      try { unpacked = zlib.inflateRawSync(body, { maxOutputLength: Math.max(limit, 1) }); } catch (error) {
        if (limit > left && /** @type {any} */ (error)?.code === "ERR_BUFFER_TOO_LARGE") throw new Error("too large unpacked");
        throw error;
      }
    } else continue;
    total += unpacked.length;
    if (total > max) throw new Error("too large unpacked");
    out.set(name, unpacked);
  }
  return out;
}

/** XML text with its entities decoded. @param {string} text */
function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return "\"";
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    try { return String.fromCodePoint(code); } catch { return whole; }
  });
}

/** A tag's attributes, whatever their order. @param {string} tag @returns {Record<string, string>} */
function attributes(tag) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*"([^"<>]*)"/g)) out[match[1]] = decode(match[2]);
  return out;
}

/** The text of every <tag>…</tag> in `xml`, joined. @param {string} xml @param {string} tag */
function textsOf(xml, tag) {
  const pattern = new RegExp(`<${tag}(?:\\s[^<>]*)?>([^<]*)</${tag}>`, "g");
  return [...xml.matchAll(pattern)].map((match) => decode(match[1])).join("");
}

/**
 * Each top-level <name …>…</name> in `xml`, in order: [the whole element, what's inside it]. Depth-aware (so a
 * textbox `<w:txbxContent><w:p>…</w:p></w:txbxContent>` inside a Word paragraph never cuts the outer paragraph short)
 * and linear time (stops cleanly on unclosed tags). @param {string} xml @param {string} name such as w:p
 * @returns {Generator<[string, string]>}
 */
function* elements(xml, name) {
  const open = "<" + name;
  const close = "</" + name + ">";
  const isDelim = (/** @type {string | undefined} */ ch) => ch === ">" || ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "/";
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start < 0) return;
    if (!isDelim(xml[start + open.length])) { at = start + open.length; continue; }
    const headEnd = xml.indexOf(">", start);
    if (headEnd < 0) return;
    if (xml[headEnd - 1] === "/") { at = headEnd + 1; continue; } // self-closing <w:p/>
    let depth = 1;
    let scan = headEnd + 1;
    while (depth > 0) {
      const nextOpen = xml.indexOf(open, scan);
      const nextClose = xml.indexOf(close, scan);
      if (nextClose < 0) return;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isDelim(xml[nextOpen + open.length])) {
          const innerEnd = xml.indexOf(">", nextOpen);
          if (innerEnd < 0) return;
          if (xml[innerEnd - 1] !== "/") depth++;
          scan = innerEnd + 1;
        } else {
          scan = nextOpen + open.length;
        }
      } else {
        depth--;
        if (depth === 0) {
          yield [xml.slice(start, nextClose + close.length), xml.slice(headEnd + 1, nextClose)];
          at = nextClose + close.length;
          break;
        }
        scan = nextClose + close.length;
      }
    }
  }
}

/** A .docx, .xlsx or .pptx as text. @param {Buffer} data @param {string} ext */
function officeText(data, ext) {
  if (ext.startsWith(".doc")) return wordText(unzip(data, (name) => name === "word/document.xml"));
  if (ext.startsWith(".xls")) return excelText(unzip(data, (name) => name.startsWith("xl/") && name.endsWith(".xml") || name.endsWith(".rels")));
  return slidesText(unzip(data, (name) => /^ppt\/(?:slides\/slide\d+\.xml|notesSlides\/notesSlide\d+\.xml|slides\/_rels\/slide\d+\.xml\.rels)$/.test(name)));
}

/** Word: one line per paragraph, headings as Markdown headings, tabs kept. @param {Map<string, Buffer>} files */
function wordText(files) {
  const entry = files.get("word/document.xml");
  if (!entry) throw new Error("Incomplete Word archive: missing word/document.xml.");
  const xml = entry.toString("utf8");
  const lines = [];
  for (const [paragraph] of elements(xml, "w:p")) {
    const style = /<w:pStyle\s+w:val="([^"<>]+)"/.exec(paragraph)?.[1] ?? "";
    const level = /^heading\s?(\d)$/i.exec(style)?.[1] ?? (/^title$/i.test(style) ? "1" : "");
    let text = "";
    for (const match of paragraph.matchAll(/<w:t(?:\s[^<>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\/>/g)) {
      text += match[1] !== undefined ? decode(match[1]) : match[0].startsWith("<w:tab") ? "\t" : " ";
    }
    text = text.replace(/[  ]+$/, "");
    if (text.trim()) lines.push(level ? "#".repeat(Number(level)) + " " + text.trim() : text);
  }
  return lines.join("\n");
}

/** Excel column letters from a cell ref ("D2" → 3, "AA5" → 26), or -1 if absent/invalid. @param {string} ref */
function cellCol(ref) {
  const letters = /^([A-Z]+)\d+$/i.exec(ref)?.[1];
  if (!letters) return -1;
  let col = 0;
  for (const ch of letters.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return col - 1;
}

/** Excel: "## Sheet: name", then one line per row, cells separated by " | ". @param {Map<string, Buffer>} files */
function excelText(files) {
  const read = (/** @type {string} */ name) => files.get(name)?.toString("utf8") ?? "";
  // Strip <rPh> phonetic ruby runs so CJK shared strings don't concatenate readings onto the cell text.
  const shared = [...elements(read("xl/sharedStrings.xml"), "si")].map(([, inside]) => textsOf(inside.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, ""), "t"));
  /** @type {Map<string, string>} */
  const targets = new Map();
  for (const [tag] of read("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\s[^<>]*>/g)) {
    const a = attributes(tag);
    if (a.Id && a.Target) targets.set(a.Id, a.Target.startsWith("/") ? a.Target.slice(1) : "xl/" + a.Target.replace(/^\.\//, ""));
  }
  const out = [];
  for (const [tag] of read("xl/workbook.xml").matchAll(/<sheet\s[^<>]*>/g)) {
    const a = attributes(tag);
    const target = targets.get(a["r:id"] ?? "");
    const xml = target ? read(target) : "";
    if (!xml) continue;
    out.push(`## Sheet: ${a.name ?? "?"}`);
    let rows = 0;
    for (const [, row] of elements(xml, "row")) {
      if (++rows > MAX_SHEET_ROWS) break;
      /** @type {string[]} */
      const cells = [];
      for (const [head, body] of cellsOf(row)) {
        const attr = attributes(head);
        const type = attr.t ?? "";
        const value = decode(/<v>([^<]*)<\/v>/.exec(body)?.[1] ?? "");
        const text = type === "s" ? shared[Number(value)] ?? "" : type === "inlineStr" ? textsOf(body, "t")
          : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value;
        const col = attr.r ? cellCol(attr.r) : -1;
        if (col >= 0 && col < 500) {
          while (cells.length < col) cells.push("");
          cells[col] = text;
        } else {
          cells.push(text);
        }
      }
      while (cells.length && !cells[cells.length - 1].trim()) cells.pop();
      if (cells.some((cell) => cell.trim())) out.push(cells.join(" | ").replace(/\s*\n\s*/g, " "));
    }
  }
  return out.join("\n");
}

/**
 * A sheet row's cells: [their attributes, what's inside] for <c …>…</c> and <c …/>. Linear, as elements().
 * @param {string} row @returns {Generator<[string, string]>}
 */
function* cellsOf(row) {
  let at = 0;
  for (;;) {
    const start = row.indexOf("<c", at);
    if (start < 0) return;
    const next = row[start + 2];
    if (next !== ">" && next !== " " && next !== "/" && next !== "\t" && next !== "\r" && next !== "\n") { at = start + 2; continue; }
    const headEnd = row.indexOf(">", start);
    if (headEnd < 0) return;
    const head = row.slice(start + 2, headEnd);
    if (head.endsWith("/")) { yield [head.slice(0, -1), ""]; at = headEnd + 1; continue; }
    const end = row.indexOf("</c>", headEnd);
    if (end < 0) return;
    yield [head, row.slice(headEnd + 1, end)];
    at = end + 4;
  }
}

/** PowerPoint: "## Slide n", then one line per paragraph, plus speaker notes when present. @param {Map<string, Buffer>} files */
function slidesText(files) {
  const names = [...files.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1]));
  const out = [];
  for (const name of names) {
    const num = /(\d+)\.xml$/.exec(name)?.[1] ?? "";
    out.push(`## Slide ${num}`);
    const xml = files.get(name)?.toString("utf8") ?? "";
    for (const [paragraph] of elements(xml, "a:p")) {
      const text = textsOf(paragraph, "a:t").trim();
      if (text) out.push(text);
    }
    // Speaker notes: resolved via slide's .rels when present, else matching notesSlide<n>.xml.
    let notesPath = "";
    const rels = files.get(`ppt/slides/_rels/slide${num}.xml.rels`)?.toString("utf8") ?? "";
    for (const [tag] of rels.matchAll(/<Relationship\s[^<>]*>/g)) {
      const a = attributes(tag);
      if (/notesSlide/i.test(a.Type || "") && a.Target) {
        const clean = a.Target.replace(/^\.\.\//, "ppt/").replace(/^\//, "");
        notesPath = clean.startsWith("ppt/") ? clean : "ppt/slides/" + clean;
        break;
      }
    }
    if (!notesPath && files.has(`ppt/notesSlides/notesSlide${num}.xml`)) notesPath = `ppt/notesSlides/notesSlide${num}.xml`;
    const notesXml = notesPath ? files.get(notesPath)?.toString("utf8") ?? "" : "";
    if (notesXml) {
      const notes = [];
      for (const [paragraph] of elements(notesXml, "a:p")) {
        const text = textsOf(paragraph, "a:t").trim();
        // Skip bare slide-number placeholders on notes slides.
        if (text && text !== num) notes.push(text);
      }
      if (notes.length) out.push("Notes: " + notes.join(" "));
    }
  }
  return out.join("\n");
}

/**
 * Pieces of about SECTION_CHARS, each with where it is ("lines 12–40", as read_file numbers them) and
 * the heading above it. With `headings` (Markdown, and Office files, which are converted to it), a "# " line starts
 * a new piece; anywhere else it's a comment. A piece over 40% full ends at a blank line, so code tends to break
 * between functions rather than inside one.
 * @param {string} text @param {boolean} [headings] @returns {{location: string, heading: string, body: string}[]}
 */
function sections(text, headings = true) {
  const lines = text.split(/\r\n|\r|\n/);
  /** @type {{location: string, heading: string, body: string}[]} */
  const out = [];
  let current = [];
  let size = 0;
  let start = 1;
  let heading = "";
  let pieceHeading = "";
  const flush = (/** @type {number} */ end) => {
    const body = current.join("\n").trim();
    if (body) out.push({ location: end > start ? `lines ${start}–${end}` : `line ${start}`, heading: pieceHeading, body });
    current = [];
    size = 0;
  };
  lines.forEach((raw, index) => {
    let line = raw.length > MAX_LINE_CHARS ? raw.slice(0, MAX_LINE_CHARS) : raw;
    // Never leave a lone trailing UTF-16 high surrogate at the cut boundary (breaks JSON/embedding encoders).
    if (line.length === MAX_LINE_CHARS && line.charCodeAt(line.length - 1) >= 0xd800 && line.charCodeAt(line.length - 1) <= 0xdbff) {
      line = line.slice(0, -1);
    }
    const title = headings ? /^#{1,6}\s+(.+)$/.exec(line)?.[1] : undefined;
    if ((title && size > 0) || size + line.length > SECTION_CHARS) flush(index);
    else if (!line.trim() && size > SECTION_CHARS * 0.4) { flush(index); return; } // a blank line ends a well-filled piece
    if (!current.length) { start = index + 1; pieceHeading = title ? title.trim() : heading; }
    if (title) heading = title.trim();
    current.push(line);
    size += line.length + 1;
  });
  flush(lines.length);
  return out;
}

// ------------------------------------------------------------------------ queries --

/** A search's words and quoted phrases as FTS5 strings; null when combined by hand with AND/OR/NOT. @param {string} text */
function queryTerms(text) {
  const trimmed = text.trim();
  if (/\b(AND|OR|NOT)\b/.test(trimmed)) return null;
  /** @type {string[]} */
  const terms = [];
  // Words in any language (\p{L}, \p{N}): \w is ASCII only, which cut "Übersicht" to "bersicht" and dropped "東京".
  for (const [, phrase, word] of trimmed.matchAll(/"([^"]*)"|([\p{L}\p{N}_$][\p{L}\p{N}_$.\-\\:]*)/gu)) {
    const term = phrase !== undefined ? (phrase.match(/[\p{L}\p{N}_$][\p{L}\p{N}_$.\-\\:]*/gu) ?? []).join(" ") : word;
    const quoted = `"${term}"`;
    if (term && !terms.includes(quoted)) terms.push(quoted);
  }
  return terms;
}

/** A search as typed, as an FTS5 query: any of its words or phrases may match (more of them rank first). @param {string} text */
function matchQuery(text) {
  const terms = queryTerms(text);
  return terms === null ? text.trim() : terms.join(" OR ");
}

// -------------------------------------------------------------------------- index --

class DocsIndex {
  /** @param {string} file where the index lives */
  constructor(file) {
    this.file = file;
    /** @type {any} */
    this.db = null;
    /**
     * The refresh that's running, if any: only one at a time. Searches never wait for it: each file is
     * written in one synchronous transaction, so between files the index is always whole.
     * @type {Promise<any> | null}
     */
    this.active = null;
    /** What the running refresh has done so far (for the settings screen). */
    this.progress = { indexed: 0, changed: 0 };
    /** @type {Map<string, number>} when each folder was last looked at (walked, in full or as far as allowed) */
    this.walked = new Map();
    /** What embedding has done: this run, and in all (tokens are the gateway's count). */
    this.embedding = { done: 0, tokens: 0, runTokens: 0, error: "", paused: false, reused: 0, given: 0, sharedProblem: "" };
    /**
     * Models whose vectors came back another size than their stored ones, with what was said: nothing more is sent for
     * them by itself (the next refresh would pay for the same batch, and fail the same way), until you choose Try
     * again (WorkspaceTools.startEmbedding), use another model, or reload. @type {Map<string, string>}
     */
    this.resized = new Map();
    /** The shared embeddings folder: the last pass that got through everything, and what it didn't have (asked again later). */
    this.sharedPass = /** @type {{mark: string, at: number} | null} */ (null);
    /** @type {Map<string, number>} */
    this.sharedMisses = new Map();
    /** The last search by meaning: its best similarity, the floor, and how many passages were at or above it. @type {{best: number, floor: number, kept: number} | null} */
    this.lastNearest = null;
    /**
     * The vectors in memory for searching, until they change (here, or in another window: `shared` is the connection's data_version).
     * @type {{model: string, version: number, shared: number, ids: number[], dims: number, all: Float32Array} | null}
     */
    this.loaded = null;
    this.version = 0;
    /** @type {string[] | null} the folders listed now (their keys): searches and counts cover only these */
    this.listed = null;
  }

  /** The folders listed now: searches, counts and embedding cover only these. @param {string[]} roots */
  setRoots(roots) {
    const keys = roots.map((root) => keyOf(root));
    if (this.listed?.join("\n") !== keys.join("\n")) this.version++;
    this.listed = keys;
  }

  /** SQL that keeps a query to the listed folders' files, and its values. @param {string} column a column holding file keys */
  _inListed(column) {
    if (!this.listed) return { sql: "1", values: [] };
    if (!this.listed.length) return { sql: "0", values: [] };
    return { sql: `${column} IN (SELECT key FROM files WHERE root IN (${this.listed.map(() => "?").join(",")}))`, values: this.listed };
  }

  _open() {
    if (this.db) return this.db;
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const create = () => {
      const db = new DatabaseSync(this.file);
      try {
        // Short synchronous busy_timeout (250 ms) so multi-window writes never stall the extension host for 5 seconds;
        // write transactions use async backoff/retry via `_writeTx`.
        db.exec(`PRAGMA busy_timeout = 250;
          PRAGMA journal_mode = WAL;
          CREATE TABLE IF NOT EXISTS files(key TEXT PRIMARY KEY, root TEXT NOT NULL, stamp TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS files_root ON files(root);
          CREATE VIRTUAL TABLE IF NOT EXISTS sections USING fts5(key UNINDEXED, path UNINDEXED, location UNINDEXED,
            heading, body, tokenize = 'porter unicode61');
          CREATE TABLE IF NOT EXISTS vectors(sid INTEGER PRIMARY KEY, key TEXT NOT NULL, model TEXT NOT NULL, vec BLOB NOT NULL);
          CREATE INDEX IF NOT EXISTS vectors_key ON vectors(key);
          CREATE TABLE IF NOT EXISTS roots(root TEXT PRIMARY KEY, seen INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS shared(key TEXT NOT NULL, model TEXT NOT NULL, folder TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(key, model, folder));
          CREATE TABLE IF NOT EXISTS owners(sid INTEGER PRIMARY KEY, key TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS owners_key ON owners(key);
          CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
        // Each file's commit doesn't wait for the disk: with WAL a power cut can lose the last few commits (the index
        // reads those files again) but never spoil the file. Only with WAL: without it, it could.
        if (String(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase() === "wal") db.exec("PRAGMA synchronous = NORMAL;");
        // Serialize owners backfill and user_version migrations in one BEGIN IMMEDIATE transaction.
        db.exec("BEGIN IMMEDIATE");
        try {
          if (!db.prepare("SELECT 1 FROM owners LIMIT 1").get() && db.prepare("SELECT 1 FROM sections LIMIT 1").get()) {
            db.exec("INSERT OR IGNORE INTO owners (sid, key) SELECT rowid, key FROM sections;");
          }
          if (Number(db.prepare("PRAGMA user_version").get().user_version) < INDEX_VERSION) {
            db.exec(`DELETE FROM vectors; DELETE FROM sections; DELETE FROM owners; DELETE FROM files;
              INSERT OR REPLACE INTO meta (key, value) VALUES ('vec_gen', CAST(coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'vec_gen'), 0) + 1 AS TEXT));
              PRAGMA user_version = ${INDEX_VERSION};`);
          }
          db.exec("COMMIT");
        } catch (txErr) {
          try { db.exec("ROLLBACK"); } catch { /* ignore */ }
          throw txErr;
        }
        return db;
      } catch (initErr) {
        try { db.close(); } catch { /* prevent leaked DatabaseSync handle on startup failure */ }
        throw initErr;
      }
    };
    const isCorrupt = (/** @type {any} */ err) => {
      const msg = String(err?.message || err || "");
      const code = String(err?.errstr || err?.code || "");
      return /SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database|file is encrypted|corrupt/i.test(msg + " " + code);
    };
    try {
      this.db = create();
    } catch (error) {
      // Only wipe the cache when SQLite actually reports corruption: transient SQLITE_BUSY from another window must
      // never destroy paid embeddings.
      if (!isCorrupt(error)) throw error;
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(this.file + suffix, { force: true });
      this.db = create();
    }
    return this.db;
  }

  /** Current vector-specific generation counter (never bumped by root bookkeeping). @param {any} db */
  _vectorGen(db) {
    try { return Number(db.prepare("SELECT value FROM meta WHERE key = 'vec_gen'").get()?.value) || 0; }
    catch { return 0; }
  }

  /** Increment vector generation inside an active write transaction whenever vectors are written or removed. @param {any} db */
  _bumpVectorGen(db) {
    db.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('vec_gen', CAST(coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'vec_gen'), 0) + 1 AS TEXT));");
    this.version++;
  }

  /**
   * Execute a synchronous SQLite write transaction (`BEGIN IMMEDIATE ... COMMIT`) with async backoff on transient
   * `SQLITE_BUSY` contention so multi-window writes never block the extension host for seconds.
   * @template T @param {any} db @param {() => T} fn @param {AbortSignal} [signal] @returns {Promise<T>}
   */
  async _writeTx(db, fn, signal) {
    const waits = [25, 50, 100, 150, 250, 400];
    for (let attempt = 0; ; attempt++) {
      let begun = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        begun = true;
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        if (begun) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
        const msg = String(/** @type {any} */ (error)?.message || error || "");
        const busy = /SQLITE_BUSY|database is locked/i.test(msg);
        if (!busy || attempt >= waits.length || signal?.aborted) throw error;
        await paused(waits[attempt], signal);
      }
    }
  }

  close() {
    try { this.db?.close(); } catch { /* already closed */ }
    this.db = null;
    this.loaded = null; // its data_version belonged to that connection
  }

  /** How many files the index holds. */
  count() {
    const listed = this._inListed("key");
    return Number(this._open().prepare(`SELECT count(*) AS n FROM files WHERE ${listed.sql}`).get(...listed.values).n);
  }

  /**
   * Bring the index up to date for these folders, for at most `ms` (what's left is done next time).
   * Folders no longer listed are forgotten. Yields between files, so the extension host stays responsive.
   * @param {string[]} roots @param {{ms?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<{files: number, changed: number, unfinished: boolean, truncated: boolean, unread?: number}>}
   *   `unread`: files that couldn't be read or looked for this time, kept as the index has them
   */
  refresh(roots, { ms = 60_000, signal, embed } = {}) {
    // Already running: say so at once instead of waiting (a search goes on with what's indexed).
    if (this.active) return Promise.resolve({ files: this.count(), changed: 0, unfinished: true, truncated: false, busy: true });
    this.progress = { indexed: 0, changed: 0 };
    const stop = Date.now() + ms;
    this.active = this._refresh(roots, ms, signal)
      .then(async (result) => {
        // Then the passages' vectors, when meaning search is on: in the same turn, so nothing changes under it.
        if (embed && !signal?.aborted) await this._embed(embed, stop, signal);
        return result;
      })
      .finally(() => { this.active = null; });
    return this.active;
  }

  /**
   * Vectors for the passages that have none (or another model's): from the shared embeddings folder where it has
   * them (no tokens), then from the gateway; and what this PC has embedded is put in the shared folder for the rest.
   * @param {{model: string, fn: (texts: string[], signal?: AbortSignal) => Promise<{vectors: number[][], tokens: number}>,
   *          confirm?: (passages: number, tokens: number) => Promise<boolean>, cache?: EmbedCache | null,
   *          onBatch?: (done: number, tokens: number) => void, left?: () => number, spend?: (tokens: number) => void, perMinute?: () => number}} embed
   *   left: today's embedding budget still to spend (none: no budget); spend: counts what a batch used;
   *   perMinute: the most tokens to send in a minute (0 or none: as fast as it goes) @param {number} stop @param {AbortSignal} [signal]
   */
  /**
   * Acquire a lightweight cross-window lease beside docs.sqlite so two VS Code windows never send duplicate
   * /embeddings batches for the same unembedded rows. Returns a release/touch handle, or null if another live window holds it.
   */
  /**
   * Acquire a cross-window lease beside docs.sqlite with unique owner token, PID liveness checks, background
   * heartbeat (so 120 s requests and 5 m pacing sleeps are never stolen), owner-checked release, and fail-closed I/O.
   */
  _acquireEmbedLease() {
    if (!this.file || this.file === ":memory:") return { touch() {}, alive() { return true; }, release() {} };
    const lock = path.join(path.dirname(this.file), "embed.lock");
    const owner = crypto.randomBytes(8).toString("hex");
    const tryCreate = () => {
      const fd = fs.openSync(lock, "wx");
      try { fs.writeFileSync(fd, JSON.stringify({ owner, pid: process.pid, at: Date.now() }), "utf8"); } finally { fs.closeSync(fd); }
    };
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      tryCreate();
    } catch (error) {
      // Fail closed on non-EEXIST lock I/O errors so we never double-embed on permissions/disk glitches.
      if (/** @type {any} */ (error)?.code !== "EEXIST") return null;
      let stale = false;
      let prevOwner = "";
      try {
        const stat = fs.statSync(lock);
        const age = Date.now() - stat.mtimeMs;
        const raw = fs.readFileSync(lock, "utf8");
        if (!raw.trim()) {
          if (age > 2_000) stale = true; // allow creator time to write payload after open("wx")
        } else {
          const info = JSON.parse(raw);
          prevOwner = typeof info?.owner === "string" ? info.owner : "";
          const pid = Number(info?.pid);
          let deadPid = false;
          if (pid && pid !== process.pid) {
            try { process.kill(pid, 0); } catch (e) { if (/** @type {any} */ (e)?.code === "ESRCH") deadPid = true; }
          }
          if (deadPid || age > EMBED_LEASE_MS) {
            stale = true;
          }
        }
      } catch (e) {
        if (/** @type {any} */ (e)?.code === "ENOENT") stale = true;
        else { try { if (Date.now() - fs.statSync(lock).mtimeMs > 2_000) stale = true; } catch { stale = true; } }
      }
      if (!stale) return null;
      try {
        // Re-check owner before stealing so two contenders don't unlink each other's fresh lock.
        if (prevOwner) {
          const check = JSON.parse(fs.readFileSync(lock, "utf8"));
          if (check?.owner && check.owner !== prevOwner) return null;
        }
        fs.rmSync(lock, { force: true });
        tryCreate();
      } catch { return null; }
    }
    let lost = false;
    const touch = () => {
      if (lost) return;
      try {
        const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
        if (cur?.owner !== owner) { lost = true; return; }
        const now = new Date();
        fs.utimesSync(lock, now, now);
      } catch (error) {
        if (/** @type {any} */ (error)?.code === "ENOENT") lost = true;
      }
    };
    const alive = () => { if (!lost) touch(); return !lost; };
    // Heartbeat every 25 s so 120 s gateway requests and 5 m TPM pacing sleeps never expire the 90 s lease.
    const heartbeat = setInterval(touch, 25_000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    return {
      touch,
      alive,
      release() {
        clearInterval(heartbeat);
        try {
          const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
          if (cur?.owner === owner) fs.rmSync(lock, { force: true });
        } catch { /* already gone */ }
      },
    };
  }

  async _embed(embed, stop, signal) {
    const cache = embed.cache || null;
    this.embedding.sharedProblem = "";
    if (cache) {
      cache.again();
      await this._share(cache, embed.model, stop, signal);
    }
    const lease = this._acquireEmbedLease();
    if (!lease) return; // another VS Code window is actively embedding the shared index
    const embeddedKeys = new Set();
    try {
      await this._embedMissing(embed, stop, signal, lease, embeddedKeys);
    } finally {
      lease.release();
      // Upload only the files that actually received new vectors in this run instead of re-hashing the whole DB.
      if (cache && embeddedKeys.size > 0 && !signal?.aborted) {
        await this._share(cache, embed.model, Math.max(stop, Date.now() + 20_000), signal, embeddedKeys);
      }
      if (cache) this.embedding.sharedProblem = cache.off ? cache.problem || "it can't be used" : "";
    }
  }

  /**
   * The shared embeddings folder, both ways, a file at a time: a file with passages that have no vector takes the
   * folder's, if it has them for exactly these passages; a file whose passages all have one is put there, unless it's
   * there. Nothing here throws or takes long over one file: the folder is a convenience, never needed.
   * @param {EmbedCache} cache @param {string} model @param {number} stop @param {AbortSignal} [signal]
   * @param {Set<string> | null} [onlyKeys] when set, only process these file keys (fast post-embed upload)
   */
  async _share(cache, model, stop, signal, onlyKeys = null) {
    try {
      const db = this._open();
      const listed = this._inListed("key");
      // Nothing changed since a pass that got through everything (and not long ago): nothing to do.
      const shape = db.prepare("SELECT count(*) AS n, coalesce(max(sid), 0) AS top FROM owners").get();
      const mark = [cache.folder, model, this.version, shape.n, shape.top, listed.values.join("|")].join("\n");
      if (!onlyKeys && this.sharedPass && this.sharedPass.mark === mark && Date.now() - this.sharedPass.at < SHARED_AGAIN_MS) return;
      // One pass over the passages, in pages: each file's ids, and the hash of its passages' text.
      /** @type {Map<string, {hash: PassagesHash, sids: number[]}>} */
      const files = new Map();
      if (onlyKeys) {
        const byKey = db.prepare("SELECT s.rowid AS sid, s.key, s.path, s.heading, s.body FROM owners o JOIN sections s ON s.rowid = o.sid WHERE o.key = ? ORDER BY o.sid");
        for (const key of onlyKeys) {
          if (Date.now() > stop || signal?.aborted) return;
          const rows = byKey.all(key);
          if (!rows.length) continue;
          const file = { hash: new PassagesHash(model), sids: /** @type {number[]} */ ([]) };
          for (const row of rows) { file.hash.add(passageText(row)); file.sids.push(Number(row.sid)); }
          files.set(key, file);
        }
      } else {
        const page = db.prepare(`SELECT rowid AS sid, key, path, heading, body FROM sections WHERE rowid > ? AND ${listed.sql} ORDER BY rowid LIMIT 500`);
        for (let after = 0; ;) {
          if (Date.now() > stop || signal?.aborted) return;
          const rows = page.all(after, ...listed.values);
          if (!rows.length) break;
          for (const row of rows) {
            const key = String(row.key);
            let file = files.get(key);
            if (!file) files.set(key, file = { hash: new PassagesHash(model), sids: [] });
            file.hash.add(passageText(row));
            file.sids.push(Number(row.sid));
          }
          after = Number(rows[rows.length - 1].sid);
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      const have = new Map(db.prepare("SELECT key, count(*) AS n FROM vectors WHERE model = ? GROUP BY key").all(model).map((row) => [String(row.key), Number(row.n)]));
      const known = new Map(db.prepare("SELECT key, hash FROM shared WHERE model = ? AND folder = ?").all(model, cache.folder).map((row) => [String(row.key), String(row.hash)]));
      const some = db.prepare("SELECT length(vec) AS bytes FROM vectors WHERE model = ? LIMIT 1").get(model);
      let dims = some ? Number(some.bytes) / 4 : 0;
      const vectorOf = db.prepare("SELECT vec FROM vectors WHERE sid = ? AND model = ?");
      const add = db.prepare("INSERT OR REPLACE INTO vectors (sid, key, model, vec) VALUES (?, ?, ?, ?)");
      const note = db.prepare("INSERT OR REPLACE INTO shared (key, model, folder, hash) VALUES (?, ?, ?, ?)");
      let finished = true;
      for (const [key, file] of files) {
        if (Date.now() > stop || signal?.aborted || cache.off) { finished = false; break; }
        const hash = file.hash.hex();
        if ((have.get(key) || 0) >= file.sids.length) {
          // Every passage has its vector: validate existing shared blob before skipping upload so corrupt shared files get repaired.
          if (known.get(key) === hash) continue;
          const validExisting = await cache.valid(model, hash, file.sids.length, dims);
          if (!validExisting) {
            const vectors = file.sids.map((sid) => vectorOf.get(sid, model)?.vec).filter(Boolean).map((vec) => Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
            if (vectors.length !== file.sids.length || !await cache.write(model, hash, vectors, true)) { finished = finished && !cache.off; continue; }
            this.embedding.given += file.sids.length;
          }
          await this._writeTx(db, () => { note.run(key, model, cache.folder, hash); }, signal);
          continue;
        }
        // Some passages have none: asked for once in a while, not at every pass.
        if (Date.now() - (this.sharedMisses.get(hash) ?? 0) < SHARED_AGAIN_MS) continue;
        const vectors = await cache.read(model, hash, file.sids.length, dims);
        if (!vectors) { if (!cache.off) this.sharedMisses.set(hash, Date.now()); continue; }
        const verifyRows = db.prepare("SELECT rowid AS sid, key, path, heading, body FROM sections WHERE key = ? ORDER BY rowid");
        let imported = false;
        await this._writeTx(db, () => {
          // Re-verify ordered passage IDs and content hash inside the write transaction so concurrent re-indexing cannot attach stale vectors to reused rowids.
          const curRows = verifyRows.all(key);
          if (curRows.length !== file.sids.length) return;
          const rehash = new PassagesHash(model);
          for (let i = 0; i < curRows.length; i++) {
            if (Number(curRows[i].sid) !== file.sids[i]) return;
            rehash.add(passageText(curRows[i]));
          }
          if (rehash.hex() !== hash) return;
          file.sids.forEach((sid, index) => add.run(sid, key, model, vectors[index]));
          note.run(key, model, cache.folder, hash);
          this._bumpVectorGen(db);
          imported = true;
        }, signal);
        if (imported) {
          dims ||= vectors[0].byteLength / 4;
          this.embedding.reused += file.sids.length;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (this.sharedMisses.size > 50_000) this.sharedMisses.clear();
      if (finished && !onlyKeys) {
        const now = db.prepare("SELECT count(*) AS n, coalesce(max(sid), 0) AS top FROM owners").get();
        this.sharedPass = { mark: [cache.folder, model, this.version, now.n, now.top, listed.values.join("|")].join("\n"), at: Date.now() };
      }
    } catch (error) {
      cache.problem = error instanceof Error ? error.message : String(error);
      cache.off = true;
    }
  }

  /**
   * Vectors from the gateway for the passages that still have none. Uses the indexed `owners` table (not an FTS5 scan),
   * caps batches by character budget, isolates HTTP 400 poison-pill passages by bisecting, and yields while the Tool
   * lane is actively working. @param {any} embed @param {number} stop @param {AbortSignal | undefined} signal
   * @param {{touch: () => void}} [lease] @param {Set<string>} [embeddedKeys]
   */
  async _embedMissing(embed, stop, signal, lease, embeddedKeys) {
    const db = this._open();
    this.embedding.runTokens = 0;
    this.embedding.error = "";
    this.embedding.paused = false;
    this.embedding.waiting = null;
    const resized = this.resized.get(embed.model);
    if (resized) { this.embedding.error = resized; return; }
    // Another model's vectors aren't deleted (a model switched by mistake would cost a rebuild): they're replaced one by
    // one as this model's come, and only after the run below is agreed to.
    const listed = this._inListed("o.key");
    const where = `NOT EXISTS (SELECT 1 FROM vectors v WHERE v.sid = o.sid AND v.model = ?) AND ${listed.sql}`;
    const todo = db.prepare(`SELECT count(*) AS n, coalesce(sum(length(s.body) + length(s.heading) + 40), 0) AS chars FROM owners o JOIN sections s ON s.rowid = o.sid WHERE ${where}`)
      .get(embed.model, ...listed.values);
    const passages = Number(todo.n);
    if (!passages) return;
    if (passages >= CONFIRM_PASSAGES && embed.confirm) {
      const tokens = Math.round(Number(todo.chars) / 4);
      if (!await embed.confirm(passages, tokens)) { this.embedding.waiting = { passages, tokens }; return; }
    }
    const pending = db.prepare(`SELECT o.sid AS sid, o.key AS key, s.path, s.heading, s.body FROM owners o JOIN sections s ON s.rowid = o.sid WHERE o.sid > ? AND ${where} ORDER BY o.sid LIMIT ?`);
    const verifyRow = db.prepare("SELECT o.key AS key, s.path, s.heading, s.body FROM owners o JOIN sections s ON s.rowid = o.sid WHERE o.sid = ?");
    const add = db.prepare("INSERT OR REPLACE INTO vectors (sid, key, model, vec) VALUES (?, ?, ?, ?)");
    /** @type {Set<number>} passages that caused HTTP 400 on their own (skipped for this run so the rest keep going) */
    const skipped = new Set();
    let afterSid = 0;
    // The size of this model's vectors already stored: new ones must match it, or search by meaning skips them.
    const some = db.prepare("SELECT length(vec) AS bytes FROM vectors WHERE model = ? LIMIT 1").get(embed.model);
    let dims = some ? Number(some.bytes) / 4 : 0;
    /**
     * What a batch cost, counted once: the gateway's count, else (when `estimate`) one made from its texts.
     * @param {number} tokens @param {string[]} texts @param {boolean} [estimate]
     */
    const charge = (tokens, texts, estimate = true) => {
      this.embedding.tokens += tokens;
      this.embedding.runTokens += tokens;
      const used = tokens > 0 ? tokens : estimate ? Math.ceil(texts.reduce((sum, text) => sum + text.length, 0) / 4) : 0;
      if (used > 0) embed.spend?.(used);
      return used;
    };
    /** Save one completed sub-batch to SQLite, revalidating each sid's file+content identity before inserting. @param {any[]} chunk @param {string[]} texts @param {any} answer @param {number} began */
    const commitChunk = async (chunk, texts, answer, began) => {
      const inserted = await this._writeTx(db, () => {
        let count = 0;
        chunk.forEach((row, index) => {
          const sid = Number(row.sid);
          const key = String(row.key);
          const cur = verifyRow.get(sid);
          // Revalidate sid still belongs to the same file and exact passage text (guards against concurrent reindex).
          if (!cur || String(cur.key) !== key || passageText(cur) !== texts[index]) return;
          add.run(sid, key, embed.model, packed(answer.vectors[index]));
          embeddedKeys?.add(key);
          count++;
        });
        if (count > 0) this._bumpVectorGen(db);
        return count;
      }, signal);
      this.embedding.done += inserted;
      const used = charge(answer.tokens, texts);
      embed.onBatch?.(inserted, answer.tokens);
      const rate = embed.perMinute ? Number(embed.perMinute()) : 0;
      if (rate > 0) {
        const wait = Math.min(PACE_MAX_MS, used / rate * 60_000 - (Date.now() - began));
        if (wait > 0) {
          this.embedding.pacing = true;
          await paused(wait, signal);
          this.embedding.pacing = false;
        }
      }
    };
    /** Embed `chunk`; on HTTP 400 bisect to isolate any poison-pill passage instead of stalling forever. @param {any[]} chunk @returns {Promise<boolean>} false if a non-400 error stopped the run */
    const sendChunk = async (chunk) => {
      if (Date.now() > stop || signal?.aborted) return false;
      while (embed.pause?.() && Date.now() <= stop && !signal?.aborted) {
        lease?.touch();
        await paused(1500, signal);
      }
      if (Date.now() > stop || signal?.aborted) return false;
      if (lease && typeof lease.alive === "function" && !lease.alive()) return false;
      if (embed.left && embed.left() <= 0) { this.embedding.paused = true; return false; }
      const began = Date.now();
      const texts = chunk.map(passageText);
      try {
        const answer = await embed.fn(texts, signal);
        // Vectors that can't be searched are never stored: none of the batch is, what the index had stays, the run
        // stops with the reason shown (the next refresh tries again), and what the batch cost is still counted.
        let problem = vectorProblem(answer?.vectors, chunk.length, dims);
        if (problem) {
          charge(Number(answer?.tokens) || 0, texts);
          // A batch that's fine in itself but another size than this model's stored vectors: the model changed on the
          // gateway, and every refresh would pay for this batch again. None of its is sent by itself from now on.
          if (dims && !vectorProblem(answer.vectors, chunk.length, 0)) {
            problem += " " + RESIZED_NOTE;
            this.resized.set(embed.model, problem);
          }
          this.embedding.error = problem;
          return false;
        }
        dims ||= answer.vectors[0].length;
        await commitChunk(chunk, texts, answer, began);
        return true;
      } catch (error) {
        if (signal?.aborted) return false;
        // A gateway that refused what came back says what it used: counted, never estimated.
        const reported = Number(/** @type {any} */ (error)?.tokens) || 0;
        if (reported > 0) charge(reported, texts, false);
        const status = Number(/** @type {any} */ (error)?.status || 0);
        if (status === 400 && chunk.length > 1) {
          const mid = Math.ceil(chunk.length / 2);
          const leftOk = await sendChunk(chunk.slice(0, mid));
          if (!leftOk) return false;
          return sendChunk(chunk.slice(mid));
        }
        if (status === 400 && chunk.length === 1) {
          skipped.add(Number(chunk[0].sid));
          return true; // skip this one bad passage and keep embedding the rest
        }
        this.embedding.error = error instanceof Error ? error.message : String(error);
        return false;
      }
    };
    for (;;) {
      if (Date.now() > stop || signal?.aborted) return;
      // Yield quietly while the Tool lane is actively sending requests so background embedding doesn't trigger per-minute 429s.
      while (embed.pause?.() && Date.now() <= stop && !signal?.aborted) {
        lease?.touch();
        await paused(1500, signal);
      }
      if (Date.now() > stop || signal?.aborted) return;
      const fetched = pending.all(afterSid, embed.model, ...listed.values, EMBED_BATCH).filter((r) => !skipped.has(Number(r.sid)));
      if (!fetched.length) return;
      // Cap each batch by character budget so 32 long-line passages never blow past gateway token/payload limits.
      /** @type {any[]} */
      const rows = [];
      let chars = 0;
      for (const row of fetched) {
        const len = passageText(row).length;
        if (rows.length && chars + len > EMBED_BATCH_CHARS) break;
        rows.push(row);
        chars += len;
      }
      // Today's embedding budget used up: the rest waits for tomorrow (keyword search, and meaning over what has its
      // vectors, go on as ever). A batch can take it a little past the budget, never further.
      if (embed.left && embed.left() <= 0) { this.embedding.paused = true; return; }
      lease?.touch();
      const ok = await sendChunk(rows);
      if (!ok) return;
      // Advance cursor past every handled batch so subsequent fetches never re-scan the already-embedded prefix.
      afterSid = Number(rows[rows.length - 1].sid);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** How many passages there are, and how many have this model's vectors (uses indexed owners table, not an FTS5 scan). @param {string} model */
  vectorCount(model) {
    const db = this._open();
    const listed = this._inListed("key");
    return { passages: Number(db.prepare(`SELECT count(*) AS n FROM owners WHERE ${listed.sql}`).get(...listed.values).n),
      embedded: Number(db.prepare(`SELECT count(*) AS n FROM vectors WHERE model = ? AND ${listed.sql}`).get(model, ...listed.values).n) };
  }

  /**
   * The passages nearest a query's vector, nearest first: [sid, similarity]. All vectors are compared (they're
   * kept in memory, normalised, until they change): about 10 ms for 10,000 passages.
   * Only passages at least `floor` similar count (see MEANING_FLOOR); what the search's best was is kept in lastNearest.
   * @param {number[]} query @param {string} model @param {number} limit @param {number} [floor] @returns {[number, number][]}
   */
  nearest(query, model, limit, floor = 0) {
    this.lastNearest = { best: 0, floor, kept: 0 };
    // Key cache on vector-specific generation (`meta.vec_gen`) rather than `PRAGMA data_version` so root
    // timestamp bookkeeping by another window never invalidates a loaded vector slab.
    const db = this._open();
    const shared = this._vectorGen(db);
    if (!this.loaded || this.loaded.model !== model || this.loaded.version !== this.version || this.loaded.shared !== shared) {
      // Drop the previous slab BEFORE allocating the replacement so peak RAM doesn't double.
      this.loaded = null;
      const listed = this._inListed("key");
      const total = Number(db.prepare(`SELECT count(*) AS n FROM vectors WHERE model = ? AND ${listed.sql}`).get(model, ...listed.values).n);
      let dims = 0;
      /** @type {Float32Array} */
      let all = new Float32Array(0);
      /** @type {number[]} */
      const ids = [];
      if (total > 0) {
        const stmt = db.prepare(`SELECT sid, vec FROM vectors WHERE model = ? AND ${listed.sql}`);
        for (const row of stmt.iterate(model, ...listed.values)) {
          const vec = new Float32Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength / 4);
          if (!dims) { dims = vec.length; all = new Float32Array(total * dims); }
          if (vec.length === dims && ids.length < total) { all.set(vec, ids.length * dims); ids.push(Number(row.sid)); }
        }
      }
      this.loaded = { model, version: this.version, shared, ids, dims, all: all.subarray(0, ids.length * dims) };
    }
    const { ids, dims, all } = this.loaded;
    const target = normalised(query);
    if (!ids.length || target.length !== dims) return [];
    /** @type {[number, number][]} */
    const best = [];
    for (let row = 0; row < ids.length; row++) {
      let dot = 0;
      const base = row * dims;
      for (let i = 0; i < dims; i++) dot += all[base + i] * target[i];
      if (dot > this.lastNearest.best) this.lastNearest.best = dot;
      if (dot < floor) continue;
      this.lastNearest.kept++;
      if (best.length < limit) { best.push([ids[row], dot]); if (best.length === limit) best.sort((a, b) => b[1] - a[1]); }
      else if (dot > best[limit - 1][1]) {
        best[limit - 1] = [ids[row], dot];
        for (let i = limit - 1; i > 0 && best[i][1] > best[i - 1][1]; i--) [best[i], best[i - 1]] = [best[i - 1], best[i]];
      }
    }
    return best.length < limit ? best.sort((a, b) => b[1] - a[1]) : best;
  }

  /**
   * Off-host exact dot-product ranking via `node:worker_threads` (with a 128 MiB slab cap + paged SQLite scoring
   * fallback so the extension host never retains hundreds of MiB or stalls on 50k × 3072 vectors).
   * Falls back seamlessly to `nearest()` for `:memory:` databases or if workers are unavailable.
   * @param {number[]} query @param {string} model @param {number} limit @param {number} [floor] @param {AbortSignal} [signal]
   * @returns {Promise<[number, number][]>}
   */
  async nearestAsync(query, model, limit, floor = 0, signal) {
    if (!this.file || this.file === ":memory:") return this.nearest(query, model, limit, floor);
    const db = this._open();
    const generation = this._vectorGen(db);
    const target = normalised(query);
    this.lastNearest = { best: 0, floor, kept: 0 };
    try {
      const { runVectorWorker } = require("./worker.js");
      const res = await runVectorWorker({
        dbPath: this.file,
        model,
        generation,
        query: Array.from(target),
        roots: this.listed,
        topK: limit,
        floor,
      }, { timeoutMs: 15_000, signal });
      this.lastNearest = { best: res.best || 0, floor, kept: res.kept || 0 };
      return (res.hits || []).map((/** @type {{id: number, score: number}} */ h) => [h.id, h.score]);
    } catch (error) {
      const name = /** @type {any} */ (error)?.name;
      // On abort or worker timeout, fall back cleanly to keyword BM25 results instead of allocating an unbounded slab on the extension host.
      if (signal?.aborted || name === "WorkerTimeoutError" || name === "WorkerAbortError") return [];
      return this.nearest(query, model, limit, floor);
    }
  }

  /** @param {string[]} roots @param {number} ms @param {AbortSignal | undefined} signal */
  async _refresh(roots, ms, signal) {
    {
      const db = this._open();
      const stop = Date.now() + ms;
      const late = () => Date.now() > stop || !!signal?.aborted;
      const keys = roots.map((root) => keyOf(root));
      this.setRoots(roots);
      const now = Date.now();
      await this._writeTx(db, () => {
        const seenRoot = db.prepare("INSERT OR REPLACE INTO roots (root, seen) VALUES (?, ?)");
        for (const key of keys) seenRoot.run(key, now);
      }, signal);
      for (const { root } of db.prepare("SELECT DISTINCT root FROM files").all()) {
        const key = String(root);
        if (keys.includes(key)) continue;
        // Not listed (removed, or a settings file lost for a while): kept, out of searches, until it's been gone 14 days.
        await this._writeTx(db, () => { db.prepare("INSERT OR IGNORE INTO roots (root, seen) VALUES (?, ?)").run(key, now); }, signal);
        const last = Number(db.prepare("SELECT seen FROM roots WHERE root = ?").get(key)?.seen ?? now);
        // Forgotten a batch at a time, with a pause between (a folder of 24,000 files held the window for an hour), and
        // what's done is kept: a reload, or a refresh out of time, carries on from there.
        if (now - last > UNLISTED_KEPT_MS && await this._forget(db, "root = ?", key, late, signal)) {
          await this._writeTx(db, () => { db.prepare("DELETE FROM roots WHERE root = ?").run(key); }, signal);
        }
        if (late()) break;
      }
      const result = { files: 0, changed: 0, unfinished: false, truncated: false, unread: 0 };
      for (const root of roots) {
        const rootKey = keyOf(root);
        const known = new Map(db.prepare("SELECT key, stamp FROM files WHERE root = ?").all(rootKey)
          .map((row) => [String(row.key), String(row.stamp)]));
        const seen = new Set();
        // During short search catch-ups (<=10 s), cap directory walking to half the remaining budget so newly discovered
        // files actually get indexed inside the same catch-up window instead of spending 100% of the budget walking.
        const remaining = Math.max(0, stop - Date.now());
        const walkStop = ms <= 10_000 ? Date.now() + Math.max(500, Math.floor(remaining * 0.5)) : stop;
        const walkLate = () => Date.now() > walkStop || !!signal?.aborted;
        const walk = await listFiles(root, walkLate);
        if (walk.truncated) result.truncated = true;
        let rootUnfinished = !walk.complete && !walk.truncated;
        for (const file of walk.files) {
          if (late()) { result.unfinished = true; rootUnfinished = true; break; }
          const key = keyOf(file.full);
          seen.add(key);
          const stamp = `${Math.round(file.mtime)}:${file.size}`;
          if (known.get(key) === stamp) continue;
          let text = null;
          // A file that can't be read just now (open in another program, half-saved Office zip, or share drop) keeps
          // what the index has of it, and its old stamp, so it's read again next time without wiping paid vectors.
          try { text = await documentText(file.full, { offload: true, signal }); } catch { result.unread++; continue; }
          const ext = path.extname(file.full).toLowerCase();
          const pieces = text ? sections(text, MARKDOWN.has(ext) || OFFICE.has(ext)) : [];
          await this._writeTx(db, () => {
            // Passages whose text is unchanged keep their row (and so their vector): O(N) cursor matching for duplicates.
            /** @type {Map<string, {rows: {rowid: number, location: string}[], cursor: number}>} */
            const old = new Map();
            for (const row of db.prepare("SELECT s.rowid AS rowid, s.location AS location, s.heading AS heading, s.body AS body FROM owners o JOIN sections s ON s.rowid = o.sid WHERE o.key = ?").all(key)) {
              const same = String(row.heading) + "\u0000" + String(row.body);
              let bucket = old.get(same);
              if (!bucket) { bucket = { rows: [], cursor: 0 }; old.set(same, bucket); }
              bucket.rows.push({ rowid: Number(row.rowid), location: String(row.location) });
            }
            const add = db.prepare("INSERT INTO sections (key, path, location, heading, body) VALUES (?, ?, ?, ?, ?)");
            const own = db.prepare("INSERT OR REPLACE INTO owners (sid, key) VALUES (?, ?)");
            const move = db.prepare("UPDATE sections SET location = ?, path = ? WHERE rowid = ?");
            for (const piece of pieces) {
              const bucket = old.get(piece.heading + "\u0000" + piece.body);
              const kept = bucket && bucket.cursor < bucket.rows.length ? bucket.rows[bucket.cursor++] : undefined;
              if (kept) { if (kept.location !== piece.location) move.run(piece.location, file.full, kept.rowid); }
              else own.run(Number(add.run(key, file.full, piece.location, piece.heading, piece.body).lastInsertRowid), key);
            }
            /** @type {number[]} */
            const gone = [];
            for (const bucket of old.values()) {
              for (let k = bucket.cursor; k < bucket.rows.length; k++) gone.push(bucket.rows[k].rowid);
            }
            if (gone.length) {
              let vecDeleted = false;
              for (let i = 0; i < gone.length; i += 500) {
                const some = gone.slice(i, i + 500);
                const marks = some.map(() => "?").join(",");
                if (db.prepare(`DELETE FROM vectors WHERE sid IN (${marks})`).run(...some).changes) vecDeleted = true;
                db.prepare(`DELETE FROM sections WHERE rowid IN (${marks})`).run(...some);
                db.prepare(`DELETE FROM owners WHERE sid IN (${marks})`).run(...some);
              }
              if (vecDeleted) this._bumpVectorGen(db);
            }
            db.prepare("INSERT OR REPLACE INTO files (key, root, stamp) VALUES (?, ?, ?)").run(key, rootKey, stamp);
          }, signal);
          result.changed++;
          this.progress.changed = result.changed;
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (walk.complete && !rootUnfinished) {
          // Only a full walk can tell what's gone, and only where it could look: a file in (or under) a folder
          // that couldn't be listed this time, or that couldn't be looked at itself, is kept.
          const unseen = walk.failed.map((full) => keyOf(full));
          const hidden = (/** @type {string} */ key) => unseen.some((at) => key === at || key.startsWith(at.endsWith(path.sep) ? at : at + path.sep));
          for (const key of known.keys()) {
            if (seen.has(key)) continue;
            if (hidden(key)) result.unread++;
            else await this._forget(db, "key = ?", key, late, signal);
          }
        } else if (!walk.truncated) {
          result.unfinished = true;
          rootUnfinished = true;
        }
        // Only mark a root freshly walked when its walk/index pass finished (or hit MAX_FOLDER_FILES cap), never when
        // timed out partway through so the next query can keep catching up.
        if (!rootUnfinished) this.walked.set(rootKey, Date.now());
        result.files += Number(db.prepare("SELECT count(*) AS n FROM files WHERE root = ?").get(rootKey).n);
        this.progress.indexed = result.files;
        if (late()) { result.unfinished = true; break; }
      }
      return result;
    }
  }

  /**
   * Leaves files out of the index: their passages, vectors and file rows. A batch at a time, each in one transaction and
   * kept once it's done, with a pause between batches so the window answers meanwhile; stops early when `late` says so.
   * @param {any} db @param {string} where @param {string} value @param {() => boolean} [late]
   * @returns {Promise<boolean>} whether every file was left out
   */
  async _forget(db, where, value, late = () => false, signal) {
    const gone = db.prepare(`SELECT key FROM files WHERE ${where}`).all(value).map((row) => String(row.key));
    const passages = db.prepare("SELECT sid FROM owners WHERE key = ?");
    const unowned = db.prepare("DELETE FROM owners WHERE key = ?");
    const unvector = db.prepare("DELETE FROM vectors WHERE key = ?");
    const unshare = db.prepare("DELETE FROM shared WHERE key = ?");
    const unfile = db.prepare("DELETE FROM files WHERE key = ?");
    for (let at = 0; at < gone.length; at += FORGET_BATCH) {
      await this._writeTx(db, () => {
        let vecDeleted = false;
        for (const key of gone.slice(at, at + FORGET_BATCH)) {
          const sids = passages.all(key).map((row) => Number(row.sid));
          for (let i = 0; i < sids.length; i += 500) {
            const some = sids.slice(i, i + 500);
            db.prepare(`DELETE FROM sections WHERE rowid IN (${some.map(() => "?").join(",")})`).run(...some);
          }
          unowned.run(key);
          unshare.run(key);
          if (unvector.run(key).changes) vecDeleted = true;
          unfile.run(key);
        }
        if (vecDeleted) this._bumpVectorGen(db);
      }, signal);
      await new Promise((resolve) => setImmediate(resolve));
      if (late() && at + FORGET_BATCH < gone.length) return false;
    }
    return true;
  }

  /** When this folder was last walked in full (0: never). @param {string} root */
  walkedAt(root) {
    return this.walked.get(keyOf(root)) ?? 0;
  }

  /**
   * The best-matching sections, best first, each with how many of the search's words it has.
   * @param {string} query @param {number} [limit]
   * @returns {Promise<{path: string, location: string, heading: string, excerpt: string, matched: number}[]>}
   */
  search(query, limit = RESULT_COUNT, meaning = null) {
    return (async () => {
      const expression = matchQuery(query);
      if (!expression && !meaning) return [];
      const db = this._open();
      const listed = this._inListed("key");
      const sql = "SELECT rowid, path, location, heading, snippet(sections, 4, '[', ']', '…', 24) AS excerpt "
        + `FROM sections WHERE sections MATCH ? AND ${listed.sql} ORDER BY bm25(sections, 0, 0, 0, 2.0, 1.0) LIMIT ?`;
      const take = meaning ? CANDIDATES : limit;
      /** @type {any[]} */
      let rows = [];
      try {
        rows = expression ? db.prepare(sql).all(expression, ...listed.values, take) : [];
      } catch {
        // FTS5 syntax that isn't quite right: its words instead.
        const words = matchQuery(query.replace(/["()*^]|\b(AND|OR|NOT)\b/g, " "));
        rows = words ? db.prepare(sql).all(words, ...listed.values, take) : [];
      }
      // Passages near enough in meaning to count; with none, it's the keyword ranking alone (cut to what was asked for).
      if (meaning) rows = this._merge(db, rows, await this.nearestAsync(meaning.vector, meaning.model, CANDIDATES, meaning.floor ?? MEANING_FLOOR, meaning.signal), limit);
      /** @type {Map<number, number>} */
      const counts = new Map(rows.map((row) => [Number(row.rowid), 0]));
      const terms = queryTerms(query);
      if (counts.size && terms) {
        const marks = [...counts.keys()].map(() => "?").join(",");
        const which = db.prepare(`SELECT rowid FROM sections WHERE sections MATCH ? AND rowid IN (${marks})`);
        for (const term of terms) {
          for (const row of which.all(term, ...counts.keys())) counts.set(Number(row.rowid), (counts.get(Number(row.rowid)) ?? 0) + 1);
        }
      }
      return rows.map((row) => ({ path: String(row.path), location: String(row.location), heading: String(row.heading ?? ""),
        excerpt: String(row.excerpt).replace(/\s+/g, " ").trim(), matched: counts.get(Number(row.rowid)) ?? 0 }));
    })();
  }

  /**
   * The keyword ranking and the meaning ranking as one (reciprocal rank fusion): the best `limit`, with excerpts for
   * the passages only the meaning ranking found (their opening lines). @param {any} db @param {any[]} keyword
   * @param {[number, number][]} near @param {number} limit
   */
  _merge(db, keyword, near, limit) {
    /** @type {Map<number, number>} */
    const score = new Map();
    keyword.forEach((row, rank) => score.set(Number(row.rowid), 1 / (FUSION_K + rank + 1)));
    near.forEach(([sid], rank) => score.set(sid, (score.get(sid) ?? 0) + 1 / (FUSION_K + rank + 1)));
    const order = [...score.keys()].sort((a, b) => /** @type {number} */ (score.get(b)) - /** @type {number} */ (score.get(a))).slice(0, limit);
    const byId = new Map(keyword.map((row) => [Number(row.rowid), row]));
    const missing = order.filter((sid) => !byId.has(sid));
    if (missing.length) {
      const rows = db.prepare(`SELECT rowid, path, location, heading, length(body) AS len, substr(body, 1, 240) AS excerpt FROM sections WHERE rowid IN (${missing.map(() => "?").join(",")})`).all(...missing);
      for (const row of rows) byId.set(Number(row.rowid), { ...row, excerpt: String(row.excerpt) + (Number(row.len) > 240 ? "…" : "") });
    }
    return order.map((sid) => byId.get(sid)).filter(Boolean);
  }
}

/**
 * (the most words any hit has, how many the search had) when even the best hits have only a third of
 * them, so they're likely about something else; null when they match better, or under three words.
 * @param {{matched: number}[]} hits @param {string} query
 */
function loose(hits, query) {
  const terms = queryTerms(query);
  if (!hits.length || !terms || terms.length < 3) return null;
  const best = Math.max(...hits.map((hit) => hit.matched));
  return best <= Math.max(1, Math.floor(terms.length / 3)) ? { best, of: terms.length } : null;
}

/** What's sent to be embedded for a passage: its file's name, its heading, its text. @param {any} row */
function passageText(row) {
  return [path.basename(String(row.path)), String(row.heading || ""), String(row.body)].filter(Boolean).join("\n");
}

/** A vector at unit length (so similarity is a dot product), as 32-bit floats. @param {number[]} vector */
function normalised(vector) {
  const out = Float32Array.from(vector);
  let sum = 0;
  for (const value of out) sum += value * value;
  const length = Math.sqrt(sum) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= length;
  return out;
}

/**
 * Why a batch of vectors can't be stored ("" when it can): one per text, each a list of numbers that are finite as
 * the 32-bit floats they're stored as, all of one size, and of `dims` (the model's stored ones) when that's known.
 * @param {unknown} vectors @param {number} count @param {number} dims
 */
function vectorProblem(vectors, count, dims) {
  if (!Array.isArray(vectors) || vectors.length !== count) return "The embeddings didn't come back one for each text.";
  for (const vector of vectors) {
    if (!Array.isArray(vector) || !vector.length || !vector.every((x) => typeof x === "number" && Number.isFinite(Math.fround(x)))) {
      return "The embeddings didn't come back as lists of numbers.";
    }
  }
  const size = dims || vectors[0].length;
  const odd = vectors.find((vector) => vector.length !== size);
  if (!odd) return "";
  return dims ? `The embeddings came back with ${odd.length} numbers each, where this model's stored ones have ${dims}.`
    : "The embeddings didn't all come back the same size.";
}

/** What a model whose vectors changed size waits for (see DocsIndex.resized): shown in Settings, under Docs / RAG. */
const RESIZED_NOTE = "The model has changed on the gateway, so Solder sends nothing more to it by itself: choose Try again to send again, "
  + "or set another embeddings model, whose docs are embedded afresh.";

/** A vector as stored: normalised 32-bit floats. @param {number[]} vector */
function packed(vector) {
  const floats = normalised(vector);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** The index's key for a path: full, with Windows' case folded. @param {string} full */
function keyOf(full) {
  const resolved = path.resolve(full);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * The files under a folder (skipping .git, node_modules and the like), up to MAX_FOLDER_FILES. `failed` holds what
 * couldn't be looked at for a reason other than being gone (a folder that wouldn't list, a file that wouldn't stat):
 * the walk says nothing about those, so nothing known of them may be taken as deleted. The folder itself not being
 * there counts: a share that's offline looks just like that.
 * @param {string} root @param {() => boolean} late
 * @returns {Promise<{files: {full: string, size: number, mtime: number}[], complete: boolean, truncated: boolean, failed: string[]}>}
 */
async function listFiles(root, late) {
  /** @type {{full: string, size: number, mtime: number}[]} */
  const files = [];
  /** @type {string[]} */
  const failed = [];
  const stack = [root];
  let truncated = false;
  const gone = (/** @type {any} */ error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  while (stack.length) {
    if (late()) return { files, complete: false, truncated, failed };
    const folder = /** @type {string} */ (stack.pop());
    let entries;
    try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); }
    catch (error) { if (folder === root || !gone(error)) failed.push(folder); continue; }
    // Skip cache directories and Alloy/Solder Brain wiki folders (spec §1.1: never index archived pages or log.md).
    if (entries.some((entry) => entry.isFile() && entry.name.toLowerCase() === ".alloy-wiki")) continue;
    if (folder !== root && entries.some((entry) => entry.isFile() && entry.name.toLowerCase() === CACHE_TAG)) continue;
    // If this folder is a Brain root (contains wiki/.alloy-wiki), also skip its facts/, sessions/, and top-level aboutme*.md.
    // Treat ONLY ENOENT/ENOTDIR as "not a Brain root"; on unexpected I/O errors (EIO, EACCES, etc.), fail closed so
    // protected Brain siblings are never accidentally indexed.
    let isBrainRoot = false;
    if (entries.some((entry) => entry.isDirectory() && entry.name.toLowerCase() === "wiki")) {
      try {
        await fs.promises.access(path.join(folder, "wiki", ".alloy-wiki"));
        isBrainRoot = true;
      } catch (error) {
        if (!gone(error)) isBrainRoot = true;
      }
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      const lowerName = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (isBrainRoot && (lowerName === "wiki" || lowerName === "facts" || lowerName === "sessions")) continue;
        if (!SKIP_FOLDERS.has(lowerName)) stack.push(full);
        continue;
      }
      if (!entry.isFile() || entry.name.startsWith("~$")) continue; // ~$ is an Office lock file
      if (isBrainRoot && /^aboutme.*\.md$/i.test(entry.name)) continue;
      if (BINARY.has(path.extname(lowerName)) || SKIP_FILES.has(lowerName) || MINIFIED_FILE.test(lowerName)) continue;
      if (files.length >= MAX_FOLDER_FILES) return { files, complete: false, truncated: true, failed };
      try {
        const stat = await fs.promises.stat(full);
        files.push({ full, size: stat.size, mtime: stat.mtimeMs });
      } catch (error) { if (!gone(error)) failed.push(full); }
    }
  }
  return { files, complete: true, truncated, failed };
}

// ---------------------------------------------------------------- shared embeddings --

const CACHE_MAGIC = Buffer.from("SLDRVEC1", "latin1");
const CACHE_HEADER = CACHE_MAGIC.length + 8;
const CACHE_DIGEST = 32;
/** A file's vectors are a few MB at most; anything bigger in the folder isn't ours. */
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_DIMS = 16_384;
/** One read or write of the shared folder may take this long (a share that's gone can hang far longer). */
const CACHE_OP_MS = 10_000;
/** After this many failures in a row the folder is left alone until the next run. */
const CACHE_FAILURES = 3;

/**
 * What names a file's vectors in the shared folder: the embeddings model and the exact text of every passage, in
 * order (each is what was sent to be embedded: the file's name, the heading, the text). The same file indexed on
 * another PC gives the same name, wherever it's kept; a file that changed gives another.
 */
class PassagesHash {
  /** @param {string} model */
  constructor(model) {
    this.hash = crypto.createHash("sha256").update(`solder-embeddings-1\n${model}\n`, "utf8");
  }

  /** @param {string} text a passage, as sent to be embedded */
  add(text) {
    this.hash.update(`${Buffer.byteLength(text, "utf8")}\n`, "utf8").update(text, "utf8");
    return this;
  }

  hex() { return this.hash.digest("hex"); }
}

/** @template T @param {Promise<T>} work @param {number} ms @returns {Promise<T>} */
function within(work, ms) {
  let timer;
  return Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("it didn't answer in time")), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * A folder of embeddings shared between PCs (a network share, say), so the same docs aren't embedded again by
 * everyone: one small file per indexed file, holding its passages' vectors and nothing else (no text, no paths).
 *
 * - Named by PassagesHash, in <folder>/<model>/<first two characters>/<hash>.vec.
 * - Written whole to a temporary name and renamed, so a reader never sees half a file, and two PCs writing the same
 *   one do no harm (it's the same content).
 * - Read with care: the size, the counts and a checksum must all agree, and every number must be finite. What's
 *   read is only ever numbers used to rank the reader's own passages.
 * - Every call is asynchronous and timed: a share that's away can't hold the extension up. After a few failures in a
 *   row it's left alone (this.off) until the next run.
 */
class EmbedCache {
  /** @param {string} folder */
  constructor(folder) {
    this.folder = path.resolve(folder);
    this.failures = 0;
    this.off = false;
    this.problem = "";
  }

  /** The folder a model's vectors are in: its name made safe, with a short hash so two names can't meet. @param {string} model */
  static modelFolder(model) {
    return (String(model).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 60) || "model") + "-" + crypto.createHash("sha256").update(String(model), "utf8").digest("hex").slice(0, 8);
  }

  /** @param {string} model @param {string} hash */
  fileOf(model, hash) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("not a passages hash");
    return path.join(this.folder, EmbedCache.modelFolder(model), hash.slice(0, 2), hash + ".vec");
  }

  /** A new run: the folder is tried again. */
  again() {
    this.failures = 0;
    this.off = false;
    this.problem = "";
  }

  /** @param {unknown} error */
  _failed(error) {
    this.problem = error instanceof Error ? error.message : String(error);
    if (++this.failures >= CACHE_FAILURES) this.off = true;
  }

  /** Whether the folder has this file's vectors. @param {string} model @param {string} hash */
  async has(model, hash) {
    if (this.off) return false;
    try {
      await within(fs.promises.access(this.fileOf(model, hash)), CACHE_OP_MS);
      this.failures = 0;
      return true;
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== "ENOENT") this._failed(error);
      return false;
    }
  }

  /**
   * A file's vectors from the folder, or null when it has none that can be used.
   * @param {string} model @param {string} hash @param {number} count the file's passages: the vectors must be that many
   * @param {number} [dims] the length the vectors must have (this model's others on this PC), when known
   * @returns {Promise<Buffer[] | null>} each as the index stores it: normalised 32-bit floats
   */
  async read(model, hash, count, dims = 0) {
    if (this.off || count < 1) return null;
    let data;
    try {
      const file = this.fileOf(model, hash);
      data = await within((async () => {
        const size = (await fs.promises.stat(file)).size;
        if (size > MAX_CACHE_BYTES) return null;
        return fs.promises.readFile(file);
      })(), CACHE_OP_MS);
      this.failures = 0;
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== "ENOENT") this._failed(error);
      return null;
    }
    return data ? unpackShared(data, count, dims) : null;
  }

  /** Validate an existing shared cache blob (header, counts, dims, checksum) before marking a file shared. @param {string} model @param {string} hash @param {number} count @param {number} [dims] */
  async valid(model, hash, count, dims = 0) {
    return (await this.read(model, hash, count, dims)) !== null;
  }

  /**
   * Put a file's vectors in the folder (once: one that's there is left unless `overwrite` repairs a damaged file). Never throws.
   * @param {string} model @param {string} hash @param {Buffer[]} vectors as the index stores them @param {boolean} [overwrite] @returns {Promise<boolean>} whether it's there now
   */
  async write(model, hash, vectors, overwrite = false) {
    if (this.off) return false;
    const data = packShared(vectors);
    if (!data) return false;
    let temp = "";
    try {
      const file = this.fileOf(model, hash);
      temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      await within((async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(temp, data, { flag: "wx" });
        await fs.promises.rename(temp, file);
      })(), CACHE_OP_MS);
      this.failures = 0;
      return true;
    } catch (error) {
      if (temp) fs.promises.unlink(temp).catch(() => {});
      // Another PC put the same file there meanwhile (unless we were explicitly repairing a damaged blob).
      if (!overwrite && temp && await within(fs.promises.access(this.fileOf(model, hash)), CACHE_OP_MS).then(() => true, () => false)) return true;
      this._failed(error);
      return false;
    }
  }
}

/** A shared file's bytes from vectors (all one length), or null when they aren't that. @param {Buffer[]} vectors */
function packShared(vectors) {
  const bytes = vectors[0]?.byteLength ?? 0;
  if (!vectors.length || !bytes || bytes % 4 || bytes / 4 > MAX_DIMS || vectors.some((vec) => vec.byteLength !== bytes)) return null;
  const head = Buffer.alloc(CACHE_HEADER);
  CACHE_MAGIC.copy(head);
  head.writeUInt32LE(vectors.length, CACHE_MAGIC.length);
  head.writeUInt32LE(bytes / 4, CACHE_MAGIC.length + 4);
  const body = Buffer.concat([head, ...vectors]);
  return Buffer.concat([body, crypto.createHash("sha256").update(body).digest()]);
}

/**
 * The vectors in a shared file's bytes, or null unless all of it is as it should be: the header, the counts, the size,
 * the checksum, and finite numbers throughout. Each comes back normalised again (they're stored that way; a file
 * someone made by hand might not be). @param {Buffer} data @param {number} count @param {number} [dims]
 */
function unpackShared(data, count, dims = 0) {
  if (data.length < CACHE_HEADER + CACHE_DIGEST || !data.subarray(0, CACHE_MAGIC.length).equals(CACHE_MAGIC)) return null;
  const n = data.readUInt32LE(CACHE_MAGIC.length);
  const d = data.readUInt32LE(CACHE_MAGIC.length + 4);
  if (n !== count || d < 1 || d > MAX_DIMS || (dims && d !== dims) || data.length !== CACHE_HEADER + n * d * 4 + CACHE_DIGEST) return null;
  const body = data.subarray(0, data.length - CACHE_DIGEST);
  if (!crypto.createHash("sha256").update(body).digest().equals(data.subarray(data.length - CACHE_DIGEST))) return null;
  /** @type {Buffer[]} */
  const out = [];
  for (let i = 0; i < n; i++) {
    const vector = new Array(d);
    let size = 0;
    for (let j = 0; j < d; j++) {
      const value = data.readFloatLE(CACHE_HEADER + (i * d + j) * 4);
      if (!Number.isFinite(value)) return null;
      vector[j] = value;
      size += value * value;
    }
    if (!(size > 0)) return null; // all zeros: not a direction
    out.push(packed(vector));
  }
  return out;
}

// ---------------------------------------------------------------- the daily embedding budget --

/** The gateway's day: it starts at midnight UTC. @param {Date} [now] */
function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/**
 * Embedding isn't free: on a gateway it counts against the same daily allowance as the Tool models. So it's held to
 * a daily budget of its own (Settings → Docs / RAG, 250,000 tokens by default), which you can raise for the rest of
 * today. Kept in a small JSON file: tokens embedded today, and today's raise if any. A new day starts afresh. Saving
 * can fail quietly: a budget must never stop a search.
 */
class EmbedBudget {
  /** @param {string} file @param {() => Date} [now] */
  constructor(file, now = () => new Date()) {
    this.file = file;
    this.now = now;
    /** @type {{day: string, used: number, today?: number, pending?: {id:string, tokens:number, until:number}[]}} */
    this.state = this._load();
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      const state = { day: String(data.day), used: Math.max(0, Math.floor(Number(data.used) || 0)) };
      if (Number.isInteger(data.today) && data.today >= 0) return { ...state, today: data.today };
      return state;
    } catch { return { day: utcDay(this.now()), used: 0 }; }
  }

  /** Sync with another VS Code window's updates to embed-budget.json (same UTC day). */
  _sync() {
    const today = utcDay(this.now());
    if (this.state.day !== today) this.state = { day: today, used: 0 };
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (String(data?.day) === today) {
        const diskUsed = Math.max(0, Math.floor(Number(data.used) || 0));
        if (diskUsed > this.state.used) this.state.used = diskUsed;
        this.state.pending = Array.isArray(data.pending) ? data.pending.filter((/** @type {any} */ r) =>
          Number.isSafeInteger(r?.tokens) && r.tokens > 0 && r.until > Date.now()) : undefined;
        if (Number.isInteger(data.today) && data.today >= 0) this.state.today = data.today;
        else if (data.today === undefined) delete this.state.today;
      }
    } catch { /* file not yet written or unreadable: keep in-memory state */ }
    return this.state;
  }

  _current() {
    return this._sync();
  }

  _save() {
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(this.state));
      fs.renameSync(temp, this.file);
      return true;
    } catch {
      try { fs.rmSync(temp, { force: true }); } catch { /* left */ }
      return false;
    }
  }

  /** Tokens embedded today. */
  used() { return this._current().used; }

  /** Today's budget: raised for today, or the setting. @param {number} setting */
  allowed(setting) { const today = this._current().today; return today !== undefined ? today : Math.max(0, Math.floor(setting)); }

  /** What's left of today's. @param {number} setting */
  left(setting, locked = false) {
    const used = this.used();
    const allowed = locked ? setting : this.state.today ?? setting;
    return Math.max(0, Math.floor(allowed) - used - (this.state.pending || []).reduce((n, r) => n + r.tokens, 0));
  }

  /** Hold an estimate across concurrent windows until the search reports usage. A crashed window expires quickly.
   * @param {number} setting @param {number} estimate @param {boolean} locked */
  reserveSearch(setting, estimate, locked) {
    const id = crypto.randomUUID();
    let held = false;
    this._withLock(() => {
      if (this.left(setting, locked) < estimate) return;
      (this.state.pending ??= []).push({ id, tokens: estimate, until: Date.now() + 10000 });
      held = this._save();
      if (!held) this.state.pending.pop();
    }, true);
    return held ? (/** @type {number} */ actual) => this.spend(actual, id) : null;
  }

  /** Today's raise, if there is one. */
  raisedToday() { return this._current().today; }

  /** Serialize concurrent cross-window updates to embed-budget.json with a short recoverable lockfile. */
  _withLock(/** @type {() => void} */ fn, immediate = false) {
    const lock = `${this.file}.lock`;
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let locked = false;
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); } catch { /* ignore */ }
    const waitBuf = typeof SharedArrayBuffer === "function" && typeof Atomics?.wait === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const fd = fs.openSync(lock, "wx");
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), "utf8"); } finally { fs.closeSync(fd); }
        locked = true;
        break;
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== "EEXIST") break;
        let stale = false;
        let prevRaw = "";
        try {
          const st = fs.statSync(lock);
          const age = Date.now() - st.mtimeMs;
          if (age > 10_000) stale = true;
          else {
            prevRaw = fs.readFileSync(lock, "utf8");
            if (!prevRaw.trim()) {
              if (age > 2_000) stale = true;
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
          try { if (!prevRaw || fs.readFileSync(lock, "utf8") === prevRaw) fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
          continue;
        }
        if (immediate) break;
        if (waitBuf) Atomics.wait(waitBuf, 0, 0, 20);
      }
    }
    if (immediate && !locked) return;
    try { fn(); } finally {
      if (locked) {
        try {
          const cur = JSON.parse(fs.readFileSync(lock, "utf8"));
          if (cur?.token === token) fs.rmSync(lock, { force: true });
        } catch { /* gone */ }
      }
    }
  }

  /** @param {number} tokens @param {string} [reservation] */
  spend(tokens, reservation) {
    this._withLock(() => {
      const state = this._sync();
      if (reservation) state.pending = state.pending?.filter(r => r.id !== reservation);
      state.used += Math.max(0, Math.floor(Number(tokens) || 0));
      this._save();
    });
  }

  /** Today's budget is `tokens` until midnight UTC (null: back to the setting). @param {number | null} tokens */
  raiseToday(tokens) {
    this._withLock(() => {
      const state = this._sync();
      if (tokens === null) delete state.today; else state.today = Math.max(0, Math.floor(tokens));
      this._save();
    });
  }
}

module.exports = { DocsIndex, available, documentText, extractOfficeBytes, isOffice, isSqlite, sqliteOverview, decodeText, isWindows1252, encodeWindows1252, SIGNED, signatureBlocks, withoutSignatures, unzip, officeText, sections, queryTerms,
  matchQuery, loose, SECTION_CHARS, MAX_FOLDER_FILES, EmbedBudget, utcDay, EmbedCache, PassagesHash, packShared, unpackShared, meaningFloor, MEANING_FLOOR, normalised, vectorProblem, MAX_DIMS };
