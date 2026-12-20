// @ts-check
"use strict";
/**
 * MCP's address rules, ported from Alloy (mcp_wire_io): a saved server's fields and the URL it is saved with, which addresses Solder connects
 * to, and the user's Allowed public addresses (Alloy's Allowed subnets). Internal addresses (10/8, 172.16/12,
 * 192.168/16, fc00::/7) just connect; a public address needs the user's list; every other kind (link-local, shared,
 * documentation, multicast, cloud metadata, a loopback the name resolved to) is refused. A loopback host in the URL
 * (127.0.0.1, ::1, localhost) is this PC: HTTPS to it is fine, plain HTTP only when the user turned it on.
 *
 * No vscode, and no network apart from the name lookup resolve() is given.
 */
const net = require("node:net");

/** Why a URL can't be saved or used: the user's text. */
const BAD_URL = "Enter an exact HTTPS URL, or an HTTP URL on this PC, without credentials, a query or a fragment.";
const NO_PLAIN_HTTP = "Plain HTTP is off. Turn on Allow plain HTTP on this PC in Settings > MCP, or use HTTPS.";
const LIST_TEXT = "Allowed public addresses must be text up to 8192 characters.";
const LIST_FAMILY = "Allowed public addresses cannot cover an entire address family.";
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const METADATA = new Set(["metadata", "metadata.google.internal", "metadata.goog"]);

class AddressError extends Error {}

/** @typedef {{version: 4 | 6, value: bigint}} Ip */
/** @typedef {{version: 4 | 6, start: bigint, prefix: number}} Net */

/** A numeric address, or null. Zones (fe80::1%2) are refused. @param {string} text @returns {Ip | null} */
function parseIp(text) {
  if (typeof text !== "string" || text.includes("%")) return null;
  const version = net.isIP(text);
  if (version === 4) return { version, value: text.split(".").reduce((n, part) => (n << 8n) + BigInt(part), 0n) };
  if (version !== 6) return null;
  let s = text.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const v4 = /** @type {Ip} */ (parseIp(tail[1])).value;
    s = s.slice(0, -tail[1].length) + (v4 >> 16n).toString(16) + ":" + (v4 & 0xffffn).toString(16);
  }
  const [head, rest] = s.split("::");
  const front = head ? head.split(":") : [], back = rest ? rest.split(":") : [];
  const groups = rest === undefined ? front : [...front, ...Array(8 - front.length - back.length).fill("0"), ...back];
  return { version: 6, value: groups.reduce((n, group) => (n << 16n) + BigInt("0x" + group), 0n) };
}

/** A network written address/prefix with no host bits, or null. @param {string} text @returns {Net | null} */
function parseNet(text) {
  const match = /^([a-fA-F0-9:.]+)\/(0|[1-9][0-9]{0,2})$/.exec(text);
  const ip = match && parseIp(match[1]);
  if (!ip || !match) return null;
  const prefix = Number(match[2]), bits = ip.version === 4 ? 32 : 128;
  if (prefix > bits) return null;
  const host = (1n << BigInt(bits - prefix)) - 1n;
  return ip.value & host ? null : { version: ip.version, start: ip.value, prefix };
}

/** @param {Ip} ip @param {Net} block */
function inside(ip, block) {
  const shift = BigInt((block.version === 4 ? 32 : 128) - block.prefix);
  return ip.version === block.version && ip.value >> shift === block.start >> shift;
}

const nets = (/** @type {string[]} */ list) => list.map((text) => /** @type {Net} */ (parseNet(text)));
const INTERNAL = nets(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]);
const CLOUD_METADATA = nets(["fd00:ec2::/64"]);
/** IPv4 that isn't global (Python's is_private, shared, multicast and reserved), less the internal blocks above. */
const SPECIAL_V4 = nets(["0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24",
  "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4"]);
/** IPv6 public space is 2000::/3, less protocol assignments (Teredo among them), documentation and 6to4. */
const GLOBAL_V6 = nets(["2000::/3"]);
const SPECIAL_V6 = nets(["2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]);

/** "internal", "public" or "blocked" for a resolved address. @param {Ip} ip */
function classify(ip) {
  if (INTERNAL.some((block) => inside(ip, block))) return CLOUD_METADATA.some((block) => inside(ip, block)) ? "blocked" : "internal";
  if (ip.version === 4) return SPECIAL_V4.some((block) => inside(ip, block)) ? "blocked" : "public";
  return GLOBAL_V6.some((block) => inside(ip, block)) && !SPECIAL_V6.some((block) => inside(ip, block)) ? "public" : "blocked";
}

/** Whether Solder may connect to this address with this list of public networks. @param {Ip} ip @param {Net[]} list */
function allowed(ip, list) {
  const kind = classify(ip);
  return kind === "internal" || (kind === "public" && list.some((block) => inside(ip, block)));
}

/**
 * The Allowed public addresses text: networks split by commas or new lines, each with a numeric prefix and no host
 * bits, not /0, together not a whole family. Throws AddressError with the line and entry. @param {unknown} text @returns {Net[]}
 */
function parseList(text) {
  if (typeof text !== "string" || text.length > 8192) throw new AddressError(LIST_TEXT);
  /** @type {Net[]} */
  const list = [];
  text.split("\n").forEach((line, row) => {
    if (!line.trim()) return;
    line.split(",").forEach((item, column) => {
      const block = parseNet(item.trim());
      if (!block || !block.prefix) {
        throw new AddressError(`Allowed public addresses line ${row + 1}, entry ${column + 1}: use a network address with a numeric prefix, no host bits or /0.`);
      }
      if (!list.some((known) => known.version === block.version && known.start === block.start && known.prefix === block.prefix)) list.push(block);
    });
  });
  for (const version of [4, 6]) {
    const bits = version === 4 ? 32 : 128;
    const spans = list.filter((block) => block.version === version)
      .map((block) => [block.start, block.start + (1n << BigInt(bits - block.prefix))]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    let reach = 0n;
    for (const [start, end] of spans) if (start <= reach && end > reach) reach = end;
    if (spans.length && reach === 1n << BigInt(bits)) throw new AddressError(LIST_FAMILY);
  }
  return list;
}

/** The list as Solder uses it at a connection: one that won't read allows no public address. @param {unknown} text */
function listOrNone(text) {
  try { return parseList(text); } catch { return []; }
}

/** One address as a network entry the list takes (/32 or /128). @param {string} address */
function entryFor(address) {
  return `${address}/${net.isIPv6(address) ? 128 : 32}`;
}

/**
 * A server URL, checked as text only (no lookup): https, or http to this PC when the user allows it; an exact host and
 * port written as it reads; a plain path. Returns its parts, or throws AddressError with the user's text.
 * @param {unknown} url @param {{allowHttp?: boolean}} [options]
 * @returns {{url: string, scheme: string, host: string, port: number, path: string, authority: string, loopback: boolean, ip: Ip | null}}
 */
function checkUrl(url, { allowHttp = false } = {}) {
  if (typeof url !== "string" || url.length < 1 || url.length > 2048 || !/^[!-~]+$/.test(url) || /[\\?#@"<>]/.test(url)) throw new AddressError(BAD_URL);
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(url);
  if (!match) throw new AddressError(BAD_URL);
  const scheme = match[1].toLowerCase(), authority = match[2].toLowerCase(), path = match[3] || "";
  const parts = /^(?:\[([0-9a-f:.]+)\]|([^:[\]]+))(?::([1-9][0-9]{0,4}))?$/.exec(authority);
  if (!parts || authority.includes("%")) throw new AddressError(BAD_URL);
  const host = parts[1] ?? parts[2], port = parts[3] ? Number(parts[3]) : scheme === "https" ? 443 : 80;
  const loopback = LOOPBACK.has(host);
  if (port > 65535 || host.length > 253 || (parts[1] !== undefined && !net.isIPv6(host))) throw new AddressError(BAD_URL);
  if (scheme !== "https" && !(scheme === "http" && loopback)) throw new AddressError(BAD_URL);
  checkPath(path);
  const ip = parseIp(host);
  if (ip) {
    // An IPv4-mapped literal, or one that's neither this PC, internal nor public, is never a server address.
    const mapped = ip.version === 6 && ip.value >> 32n === 0xffffn;
    if (mapped || (!loopback && classify(ip) === "blocked")) throw new AddressError(BAD_URL);
  } else if (host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || /^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+))*$/.test(host) || METADATA.has(host)) {
    throw new AddressError(BAD_URL);
  }
  if (scheme === "http" && !allowHttp) throw new AddressError(NO_PLAIN_HTTP);
  return { url, scheme, host, port, path: path || "/", authority, loopback, ip };
}

/** The path: no //, valid escapes, none of / \ % ? # escaped, printable once decoded, no . or .. segment. @param {string} path */
function checkPath(path) {
  if (path.startsWith("//") || /%(?![0-9A-Fa-f]{2})/.test(path) || /%(?:2f|5c|25|3f|23)/i.test(path)) throw new AddressError(BAD_URL);
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { throw new AddressError(BAD_URL); }
  if (/(?! )[\p{C}\p{Z}]/u.test(decoded) || decoded.split("/").some((segment) => segment === "." || segment === "..")) throw new AddressError(BAD_URL);
}

/** Space-separated OAuth scopes, as Alloy takes them. */
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/;

/**
 * Browser sign-in's fields, as Alloy checks them: the issuer under the same URL rules as a server (HTTPS, or HTTP on
 * this PC), a public client ID or none, and the scopes. "" when they're fine, else the problem.
 * @param {unknown} issuer @param {unknown} clientId @param {unknown} scope
 */
function checkOauth(issuer, clientId, scope) {
  try { checkUrl(issuer, { allowHttp: true }); } catch { return "MCP OAuth requires an approved HTTPS identity provider. Plain HTTP works only for one on this PC, with Plain HTTP on this PC turned on."; }
  if (typeof clientId !== "string" || !/^[!-~]{0,512}$/.test(clientId)) return "Enter the registered public OAuth client ID.";
  if (typeof scope !== "string" || scope.length > 2048 || (scope && !SCOPE.test(scope))) return "Use space-separated MCP OAuth scopes.";
  return "";
}

/**
 * A saved server's fields, checked: a name up to 80 characters, a URL the address rules take (plain HTTP to this PC
 * is checked again at Connect, against the setting), and for browser sign-in its issuer, client ID and scopes.
 * Returns the fields or {problem}.
 * @param {any} form
 * @returns {{name: string, url: string, auth: "none" | "bearer"} | {name: string, url: string, auth: "oauth", issuer: string, clientId: string, scope: string} | {problem: string}}
 */
function checkServer(form) {
  // Text only, as typed: anything else (an object, a number) is an empty field, never its String().
  const text = (/** @type {string} */ key) => typeof form?.[key] === "string" ? form[key].trim() : "";
  const name = text("name"), url = text("url");
  const auth = ["none", "bearer", "oauth"].includes(form?.auth) ? form.auth : "";
  if (!name || name.length > 80 || /[\p{C}]/u.test(name)) return { problem: "Name the server: up to 80 characters." };
  try { checkUrl(url, { allowHttp: true }); } catch (error) { return { problem: /** @type {Error} */ (error).message }; }
  if (!auth) return { problem: "Choose no sign-in, a bearer token or sign-in with a browser." };
  if (auth !== "oauth") return { name, url, auth };
  const issuer = text("issuer"), clientId = text("clientId"), scope = text("scope");
  const problem = checkOauth(issuer, clientId, scope);
  return problem ? { problem } : { name, url, auth, issuer, clientId, scope };
}

/**
 * The address to connect to: this PC's own for a loopback host, else every address the name resolves to, each one
 * allowed (one refused refuses the name: a second lookup must not pick the peer). Throws AddressError with the detail
 * for Settings (`blocked` names the addresses that need the user's list, when that's all that's wrong).
 * @param {ReturnType<typeof checkUrl>} target @param {Net[]} list
 * @param {(host: string) => Promise<string[]>} lookup every address the name has
 * @returns {Promise<{address: string, family: 4 | 6}>}
 */
async function resolve(target, list, lookup) {
  if (target.loopback) {
    const address = target.host === "localhost" ? "127.0.0.1" : target.host;
    return { address, family: net.isIPv6(address) ? 6 : 4 };
  }
  /** @type {string[]} */
  let addresses = [];
  if (target.ip) addresses = [target.host];
  else {
    try { addresses = (await lookup(target.host)).filter((a) => typeof a === "string"); } catch { addresses = []; }
  }
  if (!addresses.length) throw new AddressError(`MCP could not resolve ${target.host}.`);
  const parsed = addresses.map((address) => ({ address, ip: parseIp(address) }));
  const refused = parsed.filter(({ ip }) => !ip || !allowed(ip, list));
  if (refused.length) {
    const error = new AddressError(`MCP blocked ${target.host} (${refused[0].address.split("%")[0]}). Check Allowed public addresses in Settings > MCP.`);
    // Only public addresses missing from the list: the user can allow them at Connect.
    if (refused.every(({ ip }) => ip && classify(ip) === "public")) /** @type {any} */ (error).blocked = refused.map(({ address }) => address);
    throw error;
  }
  return { address: parsed[0].address, family: /** @type {4 | 6} */ (parsed[0].ip?.version) };
}

module.exports = { AddressError, BAD_URL, SCOPE, parseIp, parseNet, classify, allowed, parseList, listOrNone, entryFor, checkUrl, checkOauth, checkServer, resolve };
