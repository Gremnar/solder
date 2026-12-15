// @ts-check
"use strict";
// Bound one saved source and one canvas. No editor API, HTML execution or network access.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { fromDataUrl, imageInfo } = require("./images.js");

const WIDTH = 1024, HEIGHT = 768;
const MAX_SOURCE = 512_000, MAX_FRAME = 1_000_000, MAX_FRAMES = 4;
const STALE = "Preview changed. Reload the saved file and add it to the draft again.";

/** @param {string} text */
function digest(text) { return crypto.createHash("sha256").update(text).digest("hex"); }

/** Keep the endpoint out of saved chats, including any query parameters. @param {string} endpoint @param {string} model */
function routeKey(endpoint, model) { return digest(JSON.stringify([endpoint, model])); }

/** An explicit negative wins. Many compatible endpoints return only ids.
 * @param {any} record @param {boolean} [previous] @returns {boolean | undefined} */
function imageSupport(record, previous = undefined) {
  const facts = [previous, record?.vision, record?.supports_vision, record?.capabilities?.vision,
    record?.capabilities?.image_input, record?.capabilities?.supports_vision];
  for (const list of [record?.input_modalities, record?.modalities?.input, record?.architecture?.input_modalities, record?.capabilities?.input_modalities]) {
    if (Array.isArray(list)) facts.push(list.includes("image"));
  }
  return facts.includes(false) ? false : facts.includes(true) ? true : undefined;
}

/** Use the platform's path comparison, including drive-letter case on Windows.
 * @param {string | undefined} a @param {string} b */
function sameLocalPath(a, b) { return !!a && path.isAbsolute(a) && path.relative(a, b) === ""; }

/** @param {string} root @param {string} full */
function below(root, full) {
  const rel = path.relative(root, full);
  return !!rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

/** Reject links at every level before descending. Recheck the opened file against the same directory
 * entry before returning any bytes, including on re-inspection. @param {string} full @param {string[]} roots */
function readVisual(full, roots) {
  const blocked = new Error("Choose a saved, local HTML or SVG file in this workspace or this chat’s scratch folder, without links.");
  if (!path.isAbsolute(full) || /^[\\/]{2}/.test(full) || full !== path.resolve(full) || !/\.(?:html?|svg)$/i.test(full)
      || /[\x00-\x1f:\u202a-\u202e\u2066-\u2069]/.test(full.slice(path.parse(full).root.length))
      || !roots.some((root) => root && path.isAbsolute(root) && !/^[\\/]{2}/.test(root)
        && below(root, full))) throw blocked;
  const check = () => {
    const chain = [];
    for (let p = full; p !== path.dirname(p); p = path.dirname(p)) chain.push(p);
    for (const p of chain.reverse()) if (fs.lstatSync(p).isSymbolicLink()) throw blocked;
    const actual = fs.realpathSync.native(full);
    if (!sameLocalPath(actual, full)) throw blocked;
    const stat = fs.lstatSync(full, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) throw blocked;
    if (stat.size > MAX_SOURCE) throw new Error("Static Preview supports files up to 512 KB.");
    return stat;
  };
  const before = check();
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const same = (/** @type {fs.BigIntStats} */ stat) => stat.ino === before.ino && stat.dev === before.dev
      && stat.size === before.size && stat.ctimeNs === before.ctimeNs && stat.mtimeNs === before.mtimeNs;
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw blocked;
    const bytes = Buffer.alloc(Number(before.size) + 1);
    if (fs.readSync(fd, bytes) !== bytes.length - 1 || !same(check())) throw new Error(STALE);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1));
    if (!text.trim() || text.includes("\0")) throw new Error("Use a nonempty UTF-8 file for Static Preview.");
    return { text, hash: digest(text) };
  } finally { fs.closeSync(fd); }
}

/** Only canonical PNGs from our isolated canvas. @param {unknown} url */
function frameBytes(url) {
  const bad = new Error("Preview could not produce a bounded PNG image.");
  if (typeof url !== "string" || url.length > 4 * Math.ceil(MAX_FRAME / 3) + 22 || !url.startsWith("data:image/png;base64,")) throw bad;
  const bytes = fromDataUrl(url);
  const info = bytes && imageInfo(bytes);
  if (!bytes || bytes.length > MAX_FRAME || info?.ext !== "png" || info.width !== WIDTH || info.height !== HEIGHT
      || bytes.readUInt32BE(8) !== 13 || bytes[24] !== 8 || ![2, 6].includes(bytes[25])
      || bytes[26] || bytes[27] || bytes[28] || bytes.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
      || bytes.toString("base64") !== url.slice(22)) throw bad;
  // Reject truncated or malformed frames even if their dimension header survived.
  const chunks = [];
  for (let at = 8; at < bytes.length;) {
    if (at + 12 > bytes.length) throw bad;
    const end = at + 8 + bytes.readUInt32BE(at);
    if (end + 4 > bytes.length || zlib.crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) throw bad;
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "IDAT") chunks.push(bytes.subarray(at + 8, end));
    else if ((type === "IHDR" && at !== 8) || (type === "IEND" && end + 4 !== bytes.length) || type === "acTL") throw bad;
    at = end + 4;
  }
  const stride = WIDTH * (bytes[25] === 6 ? 4 : 3) + 1;
  const pixels = zlib.inflateSync(Buffer.concat(chunks), { maxOutputLength: stride * HEIGHT });
  if (pixels.length !== stride * HEIGHT) throw bad;
  for (let at = 0; at < pixels.length; at += stride) if (pixels[at] > 4) throw bad;
  return bytes;
}

/** User-selected content only. Coordinates are in the actual canvas, independent of display scale.
 * @param {any} msg */
function selected(msg) {
  if (!msg) return "";
  const parts = [];
  if (msg.rect) {
    const r = msg.rect;
    if (!Array.isArray(r) || r.length !== 4 || !r.every(Number.isInteger)
        || r[0] < 0 || r[1] < 0 || r[2] < 1 || r[3] < 1 || r[0] + r[2] > WIDTH || r[1] + r[3] > HEIGHT) throw new Error(STALE);
    parts.push("("+r[0]+", "+r[1]+") "+r[2]+"×"+r[3]+" / "+WIDTH+"×"+HEIGHT);
  }
  if (typeof msg.text === "string" && msg.text.trim()) {
    if (msg.text.length > 2000) throw new Error("Select at most 2,000 characters.");
    parts.push(msg.text.trim());
  }
  return parts.join("\n");
}

module.exports = { WIDTH, HEIGHT, MAX_FRAME, MAX_FRAMES, STALE, routeKey, imageSupport, readVisual, frameBytes, selected, digest, sameLocalPath };
