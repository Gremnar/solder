// @ts-check
"use strict";
/**
 * Images you paste or attach, for Tool models (Assist models read text only). Each is kept once in Solder's own
 * storage, named by its content, and a chat holds only that name: the image goes to the model as a data URL as each
 * request is made. PNG and JPEG only (the panel turns anything else into one of those before it gets here).
 *
 * What one costs, measured on a gateway: about 1,100 prompt tokens whatever its size (it's scaled down there), and
 * about 280 with detail "low". A Tool model is sent the whole chat with every step, so an image is paid for again
 * each step: it goes at full detail in the task it came with, and at low detail after that.
 *
 * No vscode: tested under plain node.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/** The biggest image file Solder takes (~6 MB base64, leaving headroom under the 8 MiB gateway body limit). */
const MAX_IMAGE_BYTES = 4_500_000;
/** About what an image costs in a request, in tokens: at full detail, and at low detail. */
const IMAGE_TOKENS = 1_100;
const IMAGE_TOKENS_LOW = 300;
/** Images are kept this long after they were last attached, as saved pastes are (a chat that old has long been summarised). */
const IMAGES_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
/** A kept image's name: 24 hex characters of its SHA-256, and its kind. Nothing else is read from the folder. */
const NAME = /^[0-9a-f]{24}\.(png|jpg)$/;
/** Content-addressed image data-URL LRU cache: prevents per-step disk reads, base64 encoding, and transient AV lock busts. */
const URL_CACHE_MAX = 64;
const URL_CACHE_MAX_CHARS = 48_000_000;
/** @type {Map<string, string>} */
const _urlCache = new Map();
let _urlCacheChars = 0;

/** @param {string} folder @param {string} file */
function urlCacheKey(folder, file) {
  return path.resolve(folder) + "\0" + file;
}

/** @param {string} key */
function urlCacheDelete(key) {
  const prev = _urlCache.get(key);
  if (prev !== undefined) {
    _urlCache.delete(key);
    _urlCacheChars -= prev.length;
  }
}

/** @param {string} key @param {string} url */
function urlCacheSet(key, url) {
  urlCacheDelete(key);
  if (url.length > URL_CACHE_MAX_CHARS) return;
  _urlCache.set(key, url);
  _urlCacheChars += url.length;
  while (_urlCache.size > URL_CACHE_MAX || _urlCacheChars > URL_CACHE_MAX_CHARS) {
    const oldest = _urlCache.keys().next().value;
    if (oldest === undefined) break;
    urlCacheDelete(oldest);
  }
}

/**
 * What an image file is, from its first bytes: PNG or JPEG, and its size in pixels. Null for anything else.
 * @param {Buffer} data @returns {{mime: "image/png" | "image/jpeg", ext: "png" | "jpg", width: number, height: number} | null}
 */
function imageInfo(data) {
  if (!Buffer.isBuffer(data) || data.length < 24) return null;
  if (data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a && data.toString("latin1", 12, 16) === "IHDR") {
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
    return width > 0 && height > 0 ? { mime: "image/png", ext: "png", width, height } : null;
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    // The frame header (SOF0–SOF15, but not DHT, JPG or DAC, which share the range) holds its size.
    let at = 2;
    while (at + 4 <= data.length) {
      if (data[at] !== 0xff) return null;
      const marker = data[at + 1];
      if (marker === 0xff) { at++; continue; } // fill
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; } // no length
      if (marker === 0xd9 || marker === 0xda) return null; // the end, or the picture itself, before any frame header
      const length = data.readUInt16BE(at + 2);
      if (length < 2) return null;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (at + 9 > data.length) return null;
        const height = data.readUInt16BE(at + 5), width = data.readUInt16BE(at + 7);
        return width > 0 && height > 0 ? { mime: "image/jpeg", ext: "jpg", width, height } : null;
      }
      at += 2 + length;
    }
  }
  return null;
}

/** An image the panel sends, as a data URL: its bytes, or null when it isn't a PNG or JPEG one. @param {string} url */
function fromDataUrl(url) {
  const found = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(url ?? ""));
  return found ? Buffer.from(found[1], "base64") : null;
}

/**
 * Keeps an image in `folder` (once: the same image again is the same file, its time renewed) and says what it is.
 * Throws a plain-words Error when it isn't one Solder can send.
 * @param {string} folder @param {Buffer} data
 * @returns {{file: string, mime: string, width: number, height: number, bytes: number}}
 */
function keepImage(folder, data) {
  const info = imageInfo(data);
  if (!info) throw new Error("it isn't a PNG or JPEG image");
  if (data.length > MAX_IMAGE_BYTES) throw new Error(`it's bigger than ${MAX_IMAGE_BYTES / 1_000_000} MB`);
  const file = crypto.createHash("sha256").update(data).digest("hex").slice(0, 24) + "." + info.ext;
  const full = path.join(folder, file);
  fs.mkdirSync(folder, { recursive: true });
  // A matching name alone cannot establish that a previous write is intact.
  // Check disk even when a valid URL for these bytes is still in memory.
  if (storedBytes(full)?.equals(data)) {
    const now = new Date();
    try { fs.utimesSync(full, now, now); } catch { /* kept anyway */ }
  } else {
    const temporary = full + "." + crypto.randomBytes(12).toString("hex") + ".part";
    const fd = fs.openSync(temporary, "wx");
    try {
      try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, full);
      urlCacheDelete(urlCacheKey(folder, file));
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* stale parts are pruned */ }
      throw error; // no chip until the supplied bytes have been committed
    }
  }
  return { file, mime: info.mime, width: info.width, height: info.height, bytes: data.length };
}

/** Only bounded regular files, including when repairing an existing entry.
 * @param {string} full */
function storedBytes(full) {
  try {
    const entry = fs.lstatSync(full);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_IMAGE_BYTES) return null;
    const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES || stat.dev !== entry.dev || stat.ino !== entry.ino) return null;
      const data = Buffer.alloc(stat.size);
      if (fs.readSync(fd, data) !== stat.size || fs.fstatSync(fd).size !== stat.size) return null;
      return data;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/**
 * A kept image as the model is sent it (a data URL), or null when it's gone or isn't what its name says. Only a name
 * Solder gave is read, so a chat file can't point it anywhere else. @param {string} folder @param {string} file @param {boolean} [verifyDisk]
 */
function imageUrl(folder, file, verifyDisk = false) {
  if (typeof file !== "string" || !NAME.test(file)) return null;
  const key = urlCacheKey(folder, file);
  if (verifyDisk) urlCacheDelete(key);
  const cached = _urlCache.get(key);
  if (cached !== undefined) {
    // Refresh LRU recency.
    _urlCache.delete(key);
    _urlCache.set(key, cached);
    return cached;
  }
  const data = storedBytes(path.join(folder, file));
  if (!data) return null;
  const info = imageInfo(data);
  if (!info || file !== crypto.createHash("sha256").update(data).digest("hex").slice(0, 24) + "." + info.ext) return null;
  const url = `data:${info.mime};base64,${data.toString("base64")}`;
  urlCacheSet(key, url);
  return url;
}

/** Kept images no chat can still need (not attached for IMAGES_KEPT_MS) are removed. @param {string} folder @param {number} [now] */
function pruneImages(folder, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(folder); } catch { return; }
  for (const name of names) {
    const full = path.join(folder, name);
    try {
      const stale = name.endsWith(".part") ? now - fs.statSync(full).mtimeMs > 24 * 60 * 60 * 1000 : NAME.test(name) && now - fs.statSync(full).mtimeMs > IMAGES_KEPT_MS;
      if (stale) {
        fs.rmSync(full, { force: true });
        if (NAME.test(name)) urlCacheDelete(urlCacheKey(folder, name));
      }
    } catch { /* gone meanwhile */ }
  }
}

/** An image's chip: "Pasted image · 1920×1080". @param {{name: string, width?: number, height?: number}} image */
function imageLabel(image) {
  return image.width && image.height ? `${image.name} · ${image.width}×${image.height}` : image.name;
}

module.exports = { MAX_IMAGE_BYTES, IMAGE_TOKENS, IMAGE_TOKENS_LOW, IMAGES_KEPT_MS, imageInfo, fromDataUrl, keepImage, imageUrl, pruneImages, imageLabel };
