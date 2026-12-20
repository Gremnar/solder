// @ts-check
"use strict";
/**
 * MCP over HTTP, Solder's one transport (plan C1), ported from Alloy's mcp_wire: the 2026 handshake (server/discover)
 * with the 2025 one (initialize) as its fallback, the paged tool list, tools/call, and the strict reading of each answer
 * (JSON or an event stream, bounded, request IDs matched, no server requests, no redirects, no compression).
 *
 * Every request goes to the address mcp-address resolved and allowed: a plain socket to that address (never a second
 * lookup, never VS Code's proxy: http.request and https.request, which the proxy support patches, aren't used, and the
 * socket's own remote address is checked), TLS over it for the server's name, then one HTTP request on it.
 *
 * The bearer token is read at Connect from the token(server) the panel gives (asked for then, held in memory only) and
 * kept on the session. Browser sign-in (mcp-oauth) runs at Connect, its requests to the issuer going through the same
 * address rules and connection code as the server's; its tokens live on the session only, and a relist renews them
 * when they're about to expire. A session's secrets are its tokens and its session ID. What went wrong with a
 * server's last Connect or list is kept in `problems`, for Settings: the manager only learns that it failed.
 *
 * No vscode here: tested under plain node against test/mcp-server.js.
 */
const net = require("node:net");
const tls = require("node:tls");
const http = require("node:http");
const dns = require("node:dns");
const { SseParser } = require("./gateway.js");
const where = require("./mcp-address.js");
const flow = require("./mcp-flow.js");
const oauth = require("./mcp-oauth.js");
const { canonicalNumber } = require("./mcp-json.js");
const { MCP } = require("./prompt.js");
const { version } = require("../package.json");

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const CLIENT_INFO = Object.freeze({ name: "Solder", version });
const META = Object.freeze({ "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": CLIENT_INFO });
const MAX_RESPONSE = 4 * 1024 * 1024;
const MAX_REQUEST = 512 * 1024;
const MAX_PAGES = 32;
const MAX_TOOLS = 1024;
const MAX_EVENTS = 256;

/** What Settings shows when a Connect fails, in Alloy's words (Solder for Alloy). */
const TEXT = {
  catalog: "The MCP tool list is incomplete, ambiguous or too large.",
  auth: "The MCP server rejected the credential or permissions. Check the token and connect again.",
  signedOut: "The MCP server rejected the credential or permissions. Review sign-in and connect again.",
  badReply: "Invalid MCP response or request ID.",
  changed: "MCP tools changed. Reconnect and review them again.",
  json: "The MCP server returned invalid or excessive JSON.",
  stream: "MCP event stream ended early or exceeded the size limit.",
  failed: "MCP communication failed. Check the server and reconnect.",
  certificate: "MCP could not verify the secure connection. Check the certificate.",
  stopped: "MCP operation stopped.",
  timedOut: "MCP operation timed out.",
  token: "Enter a valid bearer token without an Authorization prefix.",
  echo: "The MCP server returned credential material. Solder withheld its response.",
  invalid: "The MCP tool returned an invalid result.",
  session: "The MCP session changed. Connect again.",
};

class McpError extends Error {
  /** @param {string} message @param {boolean} [signIn] a sign-in failure (the manager's Connect says so) */
  constructor(message, signIn = false) { super(message); this.signIn = signIn; }
}
/** Only server/discover falls back to the 2025 handshake; a tool call never does. */
class LegacyProbe extends Error {}

const isObject = (/** @type {any} */ value) => !!value && typeof value === "object" && !Array.isArray(value);
const has = (/** @type {any} */ value, /** @type {string} */ key) => Object.hasOwn(value, key);

/**
 * A number as JSON.parse gave it, when that isn't the number written (past 2^53, or more digits than a double holds):
 * it stands in the parsed value, and what holds it is never shown (a tool is left out, a result is refused).
 */
const INEXACT = Symbol("inexact");

/** Whether a parsed number is the number its text wrote. @param {unknown} source @param {number} item */
function exact(source, item) {
  const written = canonicalNumber(String(source)), held = canonicalNumber(JSON.stringify(item));
  return !!written && !!held && written.sign === held.sign && written.digits === held.digits && written.exponent === held.exponent;
}

/** Whether a parsed value holds a number that isn't the one written. @param {unknown} value */
function inexact(value) {
  let found = false;
  JSON.stringify(value, (_key, item) => { if (item === INEXACT) found = true; return item; });
  return found;
}

/**
 * A wait bounded by a deadline and a stop, whichever comes first (an expired deadline ends it at once).
 * @template T @param {Promise<T>} promise @param {AbortSignal} signal @param {number} deadline @returns {Promise<T>}
 */
function bounded(promise, signal, deadline) {
  return new Promise((resolve, reject) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const end = (/** @type {any} */ error, /** @type {any} */ value) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (error) reject(error); else resolve(value);
    };
    const stop = () => end(new McpError(TEXT.stopped));
    // Heard whatever ends first: a wait already over still handles the promise it was given.
    promise.then((value) => end(null, value), (error) => end(error));
    if (signal.aborted) return stop();
    if (Date.now() >= deadline) return end(new McpError(TEXT.timedOut));
    timer = setTimeout(() => end(new McpError(TEXT.timedOut)), deadline - Date.now());
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Every address a name has, as the system resolver gives them. @param {string} host */
async function lookupAll(host) {
  return (await dns.promises.lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
}

/** Node's roots and Windows' own (a server inside a company usually has its company's certificate). */
let authorities;
function trusted() {
  if (authorities === undefined) {
    try {
      const get = /** @type {any} */ (tls).getCACertificates;
      authorities = typeof get === "function" ? [...new Set([...get("default"), ...get("system")])] : null;
    } catch { authorities = null; }
  }
  return authorities || undefined;
}

/**
 * Strict JSON: at most 4 MiB, 64 levels and 250,000 structural tokens, no repeated key in an object, no lone surrogate,
 * finite numbers, an object at the top. A number JSON can't hold exactly is INEXACT. @param {Buffer | string} input @returns {any}
 */
function parseJson(input) {
  try {
    const text = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
    if (Buffer.byteLength(text) > MAX_RESPONSE) throw new Error();
    /** @type {(Set<string> | null)[]} */
    const stack = [];
    let nodes = 0;
    /** @type {string | null} */
    let pending = null;
    const tokens = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]/g;
    for (let match; (match = tokens.exec(text));) {
      const token = match[0];
      if (token[0] === "\"") { pending = token; continue; }
      if (token === ":") {
        const keys = stack[stack.length - 1];
        const key = pending === null || !keys ? null : JSON.parse(pending);
        if (key === null || keys?.has(key)) throw new Error();
        keys?.add(key);
        pending = null;
        continue;
      }
      pending = null;
      if (++nodes > 250_000) throw new Error();
      if (token === "{" || token === "[") { if (stack.push(token === "{" ? new Set() : null) > 64) throw new Error(); }
      else if (token !== ",") stack.pop();
    }
    const value = JSON.parse(text, (key, item, /** @type {any} */ context) => {
      if (/\p{Cs}/u.test(key) || (typeof item === "string" && /\p{Cs}/u.test(item)) || (typeof item === "number" && !Number.isFinite(item))) throw new Error();
      return typeof item === "number" && !exact(context?.source, item) ? INEXACT : item;
    });
    if (!isObject(value)) throw new Error();
    return value;
  } catch { throw new McpError(TEXT.json); }
}

/** A JSON-RPC error code as Alloy reads it. @param {number} code @param {boolean} probe @returns {never} */
function rpcError(code, probe) {
  if (code === -32022) throw new McpError("The MCP server does not support this protocol version.");
  if (code === -32020) throw new McpError("The MCP server rejected the request headers. Reconnect and review its tools.");
  if (code === -32021) throw new McpError("The MCP server needs an unsupported client capability.");
  if (probe) throw new LegacyProbe();
  if (code === -32601 || code === -32602) throw new McpError("The MCP server rejected this method or its arguments. Check the tools again.");
  throw new McpError("The MCP server reported a protocol error.");
}

/**
 * One message: null for a notification, else the result for this request. A server's own request, a list change
 * and a follow-up are refused; nothing a server asks for is run. @param {any} message @param {number} id @param {boolean} probe
 */
function resultOf(message, id, probe) {
  if (message.jsonrpc !== "2.0") throw new McpError(TEXT.badReply);
  if (has(message, "method")) {
    const method = message.method;
    if (has(message, "id") || typeof method !== "string" || !method.startsWith("notifications/") || has(message, "error") || has(message, "result")) {
      throw new McpError("MCP server requests are unsupported.");
    }
    if (method === "notifications/tools/list_changed") throw new McpError(TEXT.changed);
    return null;
  }
  // An older server may reject the probe before reading its ID: only that request can use an uncorrelated error.
  const unknownProbe = probe && has(message, "error") && (message.id === undefined || message.id === null);
  if ((!unknownProbe && (!Number.isInteger(message.id) || message.id !== id)) || has(message, "result") === has(message, "error")) throw new McpError(TEXT.badReply);
  if (has(message, "error")) {
    if (!isObject(message.error) || !Number.isInteger(message.error.code)) throw new McpError(TEXT.badReply);
    rpcError(message.error.code, probe);
  }
  const value = message.result;
  if (!isObject(value)) throw new McpError(TEXT.badReply);
  if ((has(value, "resultType") && value.resultType !== "complete") || has(value, "inputRequests")) {
    throw new McpError("The MCP server requested an unsupported follow-up. No further request was sent.");
  }
  return value;
}

/**
 * The 2026 binding's x-mcp-header annotations in a tool's schema (under composition too): [path, header, type] each.
 * Throws when one is invalid: that tool is left out. @param {any} schema @returns {[string[], string, string][]}
 */
function headerSpecs(schema) {
  /** @type {Map<string, [string[], string, string]>} */
  const fields = new Map();
  /** @param {any} node @param {string[] | null} path @param {number} depth */
  const visit = (node, path, depth) => {
    if (depth > 64) throw new Error();
    if (Array.isArray(node)) { for (const child of node) visit(child, null, depth + 1); return; }
    if (!isObject(node)) return;
    if (has(node, "x-mcp-header")) {
      const name = node["x-mcp-header"];
      if (!path || !path.length || typeof name !== "string" || !/^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,128}$/.test(name)
        || fields.has(name.toLowerCase()) || !["integer", "boolean", "string"].includes(node.type) || fields.size >= 64) throw new Error();
      fields.set(name.toLowerCase(), [path, name, node.type]);
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "properties" && isObject(child)) for (const [prop, item] of Object.entries(child)) visit(item, path ? [...path, prop] : null, depth + 1);
      else visit(child, null, depth + 1);
    }
  };
  visit(schema, [], 0);
  return [...fields.values()];
}

/** A header value as the 2026 binding mirrors it: base64-wrapped unless plain printable ASCII. @param {string} value */
function encodeHeader(value) {
  const plain = /^[ -~]*$/.test(value) && value === value.trim() && !(value.startsWith("=?base64?") && value.endsWith("?="));
  const text = plain ? value : "=?base64?" + Buffer.from(value, "utf8").toString("base64") + "?=";
  if (text.length > 8192) throw new McpError("A mirrored MCP header exceeds the size limit.");
  return text;
}

/** The headers a 2026 tools/call mirrors. @param {string} tool @param {any} args @param {[string[], string, string][]} specs */
function callHeaders(tool, args, specs) {
  /** @type {Record<string, string>} */
  const headers = { "Mcp-Name": encodeHeader(tool) };
  for (const [path, name, kind] of specs) {
    let value = args;
    for (const key of path) value = isObject(value) ? value[key] : undefined;
    if (value === undefined || value === null) continue;
    const fits = kind === "string" ? typeof value === "string" : kind === "boolean" ? typeof value === "boolean"
      : Number.isInteger(value) && Math.abs(value) < 2 ** 53;
    if (!fits) throw new McpError("An MCP argument is invalid for its mirrored header.");
    headers["Mcp-Param-" + name] = encodeHeader(kind === "string" ? value : JSON.stringify(value));
  }
  if (Object.entries(headers).reduce((sum, [key, value]) => sum + key.length + value.length, 0) > 16384) {
    throw new McpError("The mirrored MCP headers exceed the size limit.");
  }
  return headers;
}

/** A tool's answer as the manager takes it: structured content first, else the text blocks, clipped to fit. @param {any} value */
function toResult(value) {
  if ((has(value, "isError") && typeof value.isError !== "boolean") || (has(value, "content") && !Array.isArray(value.content))
    || !(has(value, "content") || has(value, "structuredContent"))) throw new McpError(TEXT.invalid);
  if (value.isError === true) return { kind: "result", isError: true, text: "" };
  let text;
  const notes = [];
  const structured = value.structuredContent ?? null;
  // Structured content holding a number JSON can't keep exactly gives way to the text blocks: never a changed number.
  const exactText = structured !== null && inexact(structured) && Array.isArray(value.content)
    && value.content.some((/** @type {any} */ b) => isObject(b) && b.type === "text" && typeof b.text === "string");
  if (structured !== null && !exactText) {
    if (typeof structured !== "object" || inexact(structured)) throw new McpError(TEXT.invalid);
    text = JSON.stringify(structured);
  } else {
    const blocks = value.content || [];
    const parts = blocks.filter((/** @type {any} */ b) => isObject(b) && b.type === "text" && typeof b.text === "string").map((/** @type {any} */ b) => b.text);
    if (parts.length !== blocks.length) notes.push(MCP.nonText);
    text = parts.join("\n").replace(/\0/g, "\\u0000");
  }
  // Clipped, the whole text goes along too: the echo check reads it, so a secret cut in half is still found.
  const whole = [...notes, text].join("\n"), shown = clip(whole);
  return shown === whole ? { kind: "result", isError: false, text: shown } : { kind: "result", isError: false, text: shown, whole };
}

/** Text that fits in one result with Solder's framing, with the clip note when it didn't. @param {string} text */
function clip(text) {
  const room = flow.MAX_OUTPUT_CHARS - flow.stateResult("done", { content: "" }).output.length;
  if (text.length <= room) return text;
  let cut = room - MCP.clipped.length - 2;
  if (/[\uD800-\uDBFF]/.test(text[cut - 1])) cut--;
  return text.slice(0, cut) + "\n\n" + MCP.clipped;
}

/** @param {unknown} token @returns {string} */
function checkToken(token) {
  if (typeof token !== "string" || token.length < 1 || token.length > 16384 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new McpError(TEXT.token);
  return token;
}

/** A body read whole, up to a limit. @param {http.IncomingMessage} res @param {number} limit @returns {Promise<Buffer>} */
function readBody(res, limit) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const parts = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { res.destroy(); reject(new McpError("MCP response was incomplete or over the size limit.")); }
      else parts.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(parts)));
    res.on("error", () => reject(new McpError("MCP response was incomplete or over the size limit.")));
  });
}

/**
 * An event stream, up to the matching response: priming events, comments and notifications passed over, at most
 * 256 events and 4 MiB. @param {http.IncomingMessage} res @param {number} id @param {boolean} probe @returns {Promise<any>}
 */
function readEvents(res, id, probe) {
  return new Promise((resolve, reject) => {
    const parser = new SseParser(MAX_RESPONSE);
    let size = 0, count = 0, settled = false;
    /** @param {string[]} events */
    const take = (events) => {
      for (const data of events) {
        if (!data) continue;
        if (++count > MAX_EVENTS) throw new McpError("The MCP server sent too many notifications.");
        const value = resultOf(parseJson(data), id, probe);
        if (value !== null) return value;
      }
      return null;
    };
    /** @param {any} error @param {any} [value] */
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      res.destroy();
      if (error) reject(error instanceof McpError || error instanceof LegacyProbe ? error : new McpError(TEXT.stream)); else resolve(value);
    };
    res.on("data", (chunk) => {
      try {
        size += chunk.length;
        if (size > MAX_RESPONSE) throw new McpError(TEXT.stream);
        const value = take(parser.push(chunk));
        if (value !== null) settle(null, value);
      } catch (error) { settle(error); }
    });
    // An event counts once its blank line arrived (push gives it then): a stream that ends first ended early.
    res.on("end", () => settle(new McpError(TEXT.stream)));
    res.on("error", (error) => settle(error));
  });
}

/** A JSON body, up to a limit. @param {http.IncomingMessage} res @param {number} limit */
async function readJson(res, limit) {
  const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw new McpError("MCP expected an application/json response.");
  return parseJson(await readBody(res, limit));
}

/** An error as Settings may show it: Solder's own words, never a server's or the system's. @param {any} error */
function plain(error) {
  if (error instanceof McpError || error instanceof LegacyProbe || error instanceof flow.Unsent || error instanceof oauth.OAuthError) return error;
  if (error instanceof where.AddressError) return new McpError(error.message);
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|ALTNAME/i.test(String(error?.code || ""))) return new McpError(TEXT.certificate);
  return new McpError(TEXT.failed);
}

/**
 * The HTTP transport. settings() gives the user's Allowed public addresses (text) and whether plain HTTP on this PC
 * is on, read at every request; token(server) the bearer token typed at Connect (awaited). signIn is what browser
 * sign-in needs from the window: open(url) opens the system browser (false: it didn't), handed(url) is the address
 * that opener would give the browser, and mark and settle save a
 * registration's intent and its outcome (a client ID, or null to withdraw it) with the server.
 * @param {{settings: () => {allowedPublic: string, allowLoopback: boolean}, token?: (server: string) => string | undefined | Promise<string | undefined>,
 *   lookup?: (host: string) => Promise<string[]>, signIn?: {open: (url: string) => unknown, handed?: (url: string) => string, mark: (profile: any, port: number) => Promise<void>,
 *   settle: (profile: any, port: number, clientId: string | null) => Promise<void>}}} options
 */
function createHttpTransport({ settings, token = () => undefined, lookup = lookupAll, signIn }) {
  /** @type {Map<string, string>} what went wrong with each server's last Connect or list, for Settings */
  const problems = new Map();

  /**
   * A session the server rejected (the credential, or its session ID lost or changed): never used again. The manager
   * sees a new generation, so it stops serving, and Settings offers Reconnect. @param {any} session @param {string} text
   */
  function retire(session, text, signedOut = false) {
    session.generation = null;
    session.closed = true;
    problems.set(session.server, text);
    return new McpError(text, signedOut);
  }

  /** @param {string} server @param {any} error */
  function note(server, error) {
    const shown = plain(error);
    if (shown instanceof McpError || shown instanceof oauth.OAuthError) problems.set(server, shown.message);
    else if (shown instanceof LegacyProbe) problems.set(server, TEXT.failed);
    return shown;
  }

  /**
   * One request to the session's URL (or, for sign-in, another under the same rules), on a connection of its own to
   * the checked address. A tools/call is handed over (callOp.handedOff), and onSend told, synchronously just before
   * the first byte.
   * @param {any} session @param {any} op
   * @param {{text: string, headers: Record<string, string>, call: boolean, url?: string, method?: string, onSend?: () => void}} message
   * @param {(res: http.IncomingMessage) => Promise<any>} receive
   */
  async function exchange(session, op, message, receive) {
    if (session.closed) throw new McpError("Connect this MCP server first.");
    const { allowedPublic, allowLoopback } = settings();
    const target = where.checkUrl(message.url ?? session.url, { allowHttp: allowLoopback === true });
    const signal = AbortSignal.any([op.signal, session.stop.signal]);
    op.sendGuard();
    // The lookup is inside the operation's deadline and stops with it, and isn't started once either is over.
    if (signal.aborted) throw new McpError(TEXT.stopped);
    if (Date.now() >= op.deadline) throw new McpError(TEXT.timedOut);
    const peer = await bounded(where.resolve(target, where.listOrNone(allowedPublic), lookup), signal, op.deadline);
    op.sendGuard();
    if (Date.now() >= op.deadline) throw new McpError(TEXT.timedOut);
    return new Promise((resolve, reject) => {
      /** @type {net.Socket[]} */
      const sockets = [];
      let done = false;
      /** @param {any} error @param {any} [value] */
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        for (const socket of sockets) socket.destroy();
        if (error) reject(plain(error)); else resolve(value);
      };
      const fail = (/** @type {any} */ error) => finish(error);
      const stop = () => fail(new McpError(TEXT.stopped));
      const timer = setTimeout(() => fail(new McpError(TEXT.timedOut)), Math.max(0, Math.min(op.deadline - Date.now(), 90_000)));
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      /** @param {net.Socket} socket */
      const send = (socket) => {
        try {
          op.sendGuard();
          if (Date.now() >= op.deadline) throw new McpError(TEXT.timedOut); // checked here, just before any byte
          const method = message.method ?? "POST";
          const req = new http.ClientRequest({ method, path: target.path, setHost: false, createConnection: () => socket,
            headers: { Host: target.authority, Connection: "close", ...message.headers, ...(method === "GET" ? {} : { "Content-Length": String(Buffer.byteLength(message.text)) }) } });
          req.on("error", fail);
          req.on("response", (res) => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) return fail(new McpError("MCP blocked a redirect. Configure the exact destination."));
            if (String(res.headers["content-encoding"] || "identity").toLowerCase() !== "identity") return fail(new McpError("MCP received an unsupported HTTP encoding."));
            receive(res).then((value) => finish(null, value), fail);
          });
          if (message.call) op.handedOff();
          message.onSend?.();
          req.end(method === "GET" ? undefined : message.text);
        } catch (error) { fail(error); }
      };
      const raw = new net.Socket();
      sockets.push(raw);
      raw.on("error", fail);
      raw.connect({ host: peer.address, port: target.port, family: peer.family }, () => {
        // The connection is to the address that was checked, not to a proxy or another lookup's answer.
        if (where.parseIp(String(raw.remoteAddress))?.value !== where.parseIp(peer.address)?.value) {
          return fail(new McpError(`MCP couldn't connect directly to ${peer.address}. Check the server and any proxy.`));
        }
        if (target.scheme !== "https") return send(raw);
        const secure = tls.connect({ socket: raw, servername: target.ip ? undefined : target.host, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2",
          ca: trusted(), checkServerIdentity: (_name, cert) => tls.checkServerIdentity(target.host, cert) });
        sockets.push(secure);
        secure.on("error", fail);
        secure.on("secureConnect", () => send(secure));
      });
    });
  }

  /**
   * One JSON-RPC request (or notification) and its result. @param {any} session @param {any} op @param {string} method
   * @param {any} params @param {{tool: string, body: string}} [call] a tools/call: the canonical arguments text, sent as is
   */
  async function rpc(session, op, method, params, call) {
    const id = method.startsWith("notifications/") ? null : session.nextId++;
    const modern = session.protocol === MODERN;
    const paramsText = call
      ? `{"name":${JSON.stringify(call.tool)},"arguments":${call.body}${modern ? `,"_meta":${JSON.stringify(META)}` : ""}}`
      : JSON.stringify(modern ? { ...params, _meta: META } : params);
    const text = `{"jsonrpc":"2.0",${id === null ? "" : `"id":${id},`}"method":${JSON.stringify(method)},"params":${paramsText}}`;
    if (Buffer.byteLength(text) > MAX_REQUEST) throw new McpError("The MCP request exceeds the size limit.");
    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json, text/event-stream", "Content-Type": "application/json" };
    if (modern) {
      headers["Mcp-Method"] = method;
      if (call) Object.assign(headers, callHeaders(call.tool, JSON.parse(call.body), session.headers.get(call.tool) || []));
    }
    if (method !== "initialize") headers["MCP-Protocol-Version"] = session.protocol;
    if (session.sessionId) headers["Mcp-Session-Id"] = session.sessionId;
    if (session.token) headers.Authorization = "Bearer " + session.token;
    const probe = method === "server/discover";
    return exchange(session, op, { text, headers, call: !!call }, async (res) => {
      const status = res.statusCode;
      if (status === 401 || status === 403) throw retire(session, session.oauth ? TEXT.signedOut : TEXT.auth, true);
      if (status === 404 && session.sessionId) throw retire(session, TEXT.session);
      if (status !== (id === null ? 202 : 200)) {
        if (probe && (status === 400 || status === 404 || status === 405)) {
          // Some 2025 servers reject anything before initialize, with an empty or non-JSON error.
          const raw = await readBody(res, 65536).catch(() => { throw new McpError(TEXT.badReply); });
          let error = null;
          try { error = parseJson(raw).error; } catch { /* no JSON: the 2025 handshake */ }
          if (isObject(error) && Number.isInteger(error.code)) rpcError(error.code, true);
          throw new LegacyProbe();
        }
        throw new McpError(`MCP request failed (HTTP ${status}).`);
      }
      if (!modern) {
        const ids = res.headersDistinct["mcp-session-id"] || [];
        if (ids.length) {
          if (ids.length !== 1 || !/^[!-~]{1,512}$/.test(ids[0])) throw new McpError("Invalid MCP session ID.");
          if (method === "initialize") { session.sessionId = ids[0]; session.secrets.push(ids[0]); }
          else if (ids[0] !== session.sessionId) throw retire(session, TEXT.session);
        }
      }
      if (id === null) { res.resume(); return null; }
      const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (type === "text/event-stream") return readEvents(res, id, probe);
      const value = resultOf(await readJson(res, MAX_RESPONSE), id, probe);
      if (value === null) throw new McpError("MCP notification arrived without a response.");
      return value;
    });
  }

  /**
   * Sign-in's first look, as Alloy's: an unauthenticated server/discover whose 401 or 403 carries the challenge's hints.
   * @param {any} session @param {any} op
   */
  function probe(session, op) {
    const text = JSON.stringify({ jsonrpc: "2.0", id: session.nextId++, method: "server/discover", params: { _meta: META } });
    const headers = { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "Mcp-Method": "server/discover", "MCP-Protocol-Version": MODERN };
    return exchange(session, op, { text, headers, call: false }, async (res) => {
      res.resume();
      if (res.statusCode === 401 || res.statusCode === 403) return oauth.challenge(res.headersDistinct["www-authenticate"] || []);
      if (![200, 400, 404, 405].includes(Number(res.statusCode))) throw new oauth.OAuthError(oauth.TEXT.probe);
      return {};
    });
  }

  /**
   * Sign in (Connect: the browser) or renew (a relist: the refresh token). The tokens join the session's secrets, so
   * an echo of one is withheld. @param {any} session @param {any} op @param {string} refresh
   */
  async function authorize(session, op, refresh) {
    if (!signIn) throw new McpError("Choose an HTTP authentication method.");
    const hints = await probe(session, op);
    const signal = () => AbortSignal.any([op.signal, session.stop.signal]);
    const profile = session.profile;
    const deps = {
      fetch: (/** @type {string} */ url, /** @type {any} */ init, /** @type {(res: any) => Promise<any>} */ receive) =>
        exchange(session, op, { url, method: init.method, headers: init.headers, text: init.body ?? "", call: false, onSend: init.onSend },
          (res) => receive({ status: res.statusCode, json: async () => {
            const value = await readJson(res, oauth.DOC_LIMIT);
            if (!isObject(value)) throw new McpError(TEXT.json);
            return value;
          } })),
      check: async (/** @type {string} */ url) => {
        const { allowedPublic, allowLoopback } = settings();
        await bounded(where.resolve(where.checkUrl(url, { allowHttp: allowLoopback === true }), where.listOrNone(allowedPublic), lookup), signal(), op.deadline);
      },
      bounded: (/** @type {Promise<any>} */ promise) => bounded(promise, signal(), op.deadline),
      open: (/** @type {string} */ url) => signIn.open(url),
      handed: signIn.handed,
      registration: {
        mark: (/** @type {number} */ port) => signIn.mark(profile, port),
        settle: (/** @type {number} */ port, /** @type {string | null} */ clientId) => signIn.settle(profile, port, clientId),
      },
    };
    const values = await oauth.authorize(op, deps, refresh ? { ...profile, clientId: session.oauth.clientId } : profile, hints, refresh);
    if (session.closed) throw new McpError(TEXT.stopped);
    session.secrets.push(values.token, ...(values.refreshToken ? [values.refreshToken] : []));
    session.token = values.token;
    session.oauth = values;
  }

  /** A signed-in session whose sign-in ended: never used again, and the call is unsent. @param {any} session @param {string} text */
  function expire(session, text) {
    retire(session, text, true);
    return new flow.Unsent("signInExpired");
  }

  /**
   * At a relist, tokens about to expire are renewed (Alloy's 30 seconds). A renewal may be another principal or other
   * scopes, so the call it was for isn't sent (the manager withdraws the server's other approvals too). A renewal
   * without a usable answer ends the session, as Alloy's does: its refresh token is never sent twice. @param {any} session @param {any} op
   */
  async function renew(session, op) {
    if (!session.oauth.refreshToken) {
      if (Date.now() < session.oauth.expiresAt) return;
      throw expire(session, oauth.TEXT.expired);
    }
    try { await authorize(session, op, session.oauth.refreshToken); }
    catch (error) {
      if (session.closed) throw error; // disconnected, or already retired
      const shown = plain(error);
      retire(session, shown instanceof McpError || shown instanceof oauth.OAuthError ? shown.message : oauth.TEXT.expired, true);
      throw error instanceof flow.Unsent || op.signal.aborted ? error : new flow.Unsent("signInExpired");
    }
    throw new flow.Unsent("renewed");
  }

  /** The handshake: server/discover, or initialize and its notification when the server is from 2025. @param {any} session @param {any} op */
  async function handshake(session, op) {
    /** @type {any} */
    let result = null;
    try { result = await rpc(session, op, "server/discover", {}); } catch (error) { if (!(error instanceof LegacyProbe)) throw error; }
    if (result) {
      if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.includes(MODERN)) throw new McpError("The MCP server does not support this protocol version.");
    } else {
      session.protocol = LEGACY[0];
      result = await rpc(session, op, "initialize", { protocolVersion: LEGACY[0], clientInfo: CLIENT_INFO, capabilities: {} });
      if (!LEGACY.includes(result.protocolVersion)) throw new McpError("The MCP server requires an unsupported protocol version.");
      session.protocol = result.protocolVersion;
      await rpc(session, op, "notifications/initialized", {});
    }
    if (!isObject(result.capabilities) || !isObject(result.capabilities.tools)) throw new McpError("This MCP server does not advertise tools.");
  }

  return {
    problems,

    /** @param {any} profile @param {any} op */
    async connect(profile, op) {
      problems.delete(profile.id);
      try {
        const session = { server: profile.id, url: profile.url, profile, token: "", protocol: MODERN, sessionId: "", nextId: 1,
          /** @type {Map<string, [string[], string, string][]>} */ headers: new Map(), generation: {}, /** @type {string[]} */ secrets: [],
          closed: false, ready: false, stop: new AbortController(), /** @type {any} */ oauth: null };
        if (profile.auth === "bearer") session.secrets.push(session.token = checkToken(await token(profile.id)));
        else if (profile.auth === "oauth") await authorize(session, op, "");
        else if (profile.auth !== "none") throw new McpError("Choose an HTTP authentication method.");
        await handshake(session, op);
        return session;
      } catch (error) { throw note(profile.id, error); }
    },

    /**
     * The tool list, all pages. A tool with a name too long, a description that isn't text or a number JSON can't hold
     * exactly is left out and counted. @param {any} session @param {any} op
     */
    async list(session, op) {
      try {
        if (session.ready && session.oauth && Date.now() + 30_000 >= session.oauth.expiresAt) await renew(session, op);
        const tools = [], names = new Set(), cursors = new Set(), headers = new Map();
        /** @type {any} */
        let params = {};
        let size = 0;
        for (let page = 0; page < MAX_PAGES; page++) {
          const result = await rpc(session, op, "tools/list", params);
          size += Buffer.byteLength(JSON.stringify(result));
          if (!Array.isArray(result.tools) || result.tools.length + names.size > MAX_TOOLS || size > MAX_RESPONSE) throw new McpError(TEXT.catalog);
          for (const item of result.tools) {
            if (!isObject(item) || !isObject(item.inputSchema) || typeof item.name !== "string" || names.has(item.name)) throw new McpError(TEXT.catalog);
            names.add(item.name);
            if (item.name.length < 1 || item.name.length > 128 || (has(item, "description") && typeof item.description !== "string") || inexact(item)) continue;
            let specs = [];
            if (session.protocol === MODERN) { try { specs = headerSpecs(item.inputSchema); } catch { continue; } }
            headers.set(item.name, specs);
            tools.push(item);
          }
          if (!has(result, "nextCursor")) {
            const listing = { tools, omitted: names.size - tools.length };
            if (flow.holdsSecret([JSON.stringify(listing)], session.secrets)) throw new McpError(TEXT.echo);
            session.headers = headers;
            session.ready = true;
            problems.delete(session.server);
            return listing;
          }
          const cursor = result.nextCursor;
          if (typeof cursor !== "string" || cursor.length < 1 || cursor.length > 8192 || cursors.has(cursor)) throw new McpError(TEXT.catalog);
          cursors.add(cursor);
          params = { cursor };
        }
        throw new McpError(TEXT.catalog);
      } catch (error) { throw note(session.server, error); }
    },

    /**
     * tools/call with the exact arguments text the card showed. A throw before the handoff is unsent; after it, the
     * outcome is unknown. @param {any} session @param {string} tool @param {string} body @param {any} callOp
     */
    async call(session, tool, body, callOp) {
      if (!session.headers.has(tool)) throw new McpError("Review a listed MCP tool and its arguments first.");
      if (session.oauth && Date.now() >= session.oauth.expiresAt) throw expire(session, oauth.TEXT.expired);
      return toResult(await rpc(session, callOp, "tools/call", null, { tool, body }));
    },

    /** No network on close (not even a 2025 session's DELETE): anything in flight stops. @param {any} session */
    close(session) {
      if (!session) return;
      session.closed = true;
      session.stop.abort();
    },
  };
}

module.exports = { createHttpTransport, lookupAll, bounded, parseJson, toResult, headerSpecs, callHeaders, MODERN, LEGACY, TEXT };
