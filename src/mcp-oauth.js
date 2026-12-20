// @ts-check
"use strict";
/**
 * Browser sign-in for an MCP server, ported from Alloy's mcp_oauth: a public desktop app (authorization code with S256
 * PKCE, no client secret). Connect reads the server's 401 challenge, the protected-resource metadata at the server's
 * own origin and the issuer's OAuth or OpenID metadata, each checked as Alloy checks them; registers an app at the
 * issuer when no client ID was entered (the intent is saved before the request, so an answer that was lost is never
 * registered again); opens the system browser; takes the answer on a loopback callback, its state and issuer checked;
 * and asks the token endpoint for the tokens, bound to the server as the resource. A relist renews them with the
 * refresh token. Only the public registration (client ID and callback port) is saved, by the panel.
 *
 * Every request goes through deps.fetch, the transport's address rules and connection code, as for the server itself.
 * The browser opens through deps.open (VS Code's openExternal; a test drives the callback instead).
 *
 * No vscode: tested under plain node against test/mcp-server.js's fake issuer.
 */
const crypto = require("node:crypto");
const net = require("node:net");
const where = require("./mcp-address.js");

/** The browser's time, beyond Connect's 45 seconds, as in Alloy. */
const CALLBACK_MS = 180_000;
const DOC_LIMIT = 128 * 1024;
const MANUAL = "Ask your provider for a public desktop Client ID with S256 PKCE and enter it in Edit.";
/** In Alloy's words (Solder for Alloy). */
const TEXT = {
  auth: "MCP sign-in failed. Check the configured issuer, public client ID and permissions.",
  scope: "MCP needs different permissions. Review the configured scopes and connect again.",
  scopes: "Use space-separated MCP OAuth scopes.",
  token: "Enter a valid bearer token without an Authorization prefix.",
  origin: "MCP blocked an OAuth destination outside the approved origin.",
  discovery: "MCP OAuth discovery failed. Check the metadata endpoint.",
  unavailable: "MCP OAuth discovery metadata is unavailable.",
  mismatch: "The MCP resource or identity provider did not match this profile.",
  issuer: "OAuth discovery returned a different issuer.",
  pkce: "The identity provider must advertise PKCE with S256.",
  wrongIssuer: "The sign-in response did not match the approved issuer.",
  declined: "MCP sign-in was declined or incomplete.",
  expired: "MCP sign-in has expired. Connect again.",
  probe: "MCP sign-in discovery failed.",
  missingClient: "Missing registered Client ID. Review this server in Settings.",
  unknown: "Solder could not confirm registration. Check with your provider before trying again. Edit the server to enter an "
    + "existing public Client ID, or forget and recreate it only after confirming no app remains.",
  notStarted: "Registration could not start. Check network access and local storage.",
};
/** A registration the issuer refused for certain (rolled back, so a later Connect may try again). */
const REFUSED = {
  invalid_redirect_uri: "The issuer refused the local callback address.",
  invalid_client_metadata: "The issuer refused the public desktop app settings.",
  invalid_software_statement: "The issuer requires approved app details.",
  unapproved_software_statement: "The issuer requires app approval.",
  invalid_scope: "The issuer refused the requested scopes. Review Scopes.",
  access_denied: "The issuer restricts app registration.",
};

/** A sign-in failure, in words Settings may show. */
class OAuthError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.signIn = true; }
}
/** A JSON document's own key (deps' json() gives only objects). */
const has = (/** @type {any} */ value, /** @type {string} */ key) => Object.hasOwn(value, key);
const printable = (/** @type {string} */ text) => !/(?! )[\p{C}\p{Z}]/u.test(text);
const b64url = (/** @type {Buffer} */ bytes) => bytes.toString("base64url");

/** Scopes as a set, or the scopes problem. @param {unknown} value */
function scopes(value) {
  if (typeof value !== "string" || value.length > 2048 || (value && !where.SCOPE.test(value))) throw new OAuthError(TEXT.scopes);
  return new Set(value ? value.split(" ") : []);
}

/** Python's urllib parse_http_list: items split at commas outside quotes, each trimmed. @param {string} text */
function httpList(text) {
  const items = [];
  let part = "", quoted = false, escaped = false;
  for (const ch of text) {
    if (escaped) { part += ch; escaped = false; continue; }
    if (quoted) {
      if (ch === "\\") { escaped = true; continue; }
      if (ch === "\"") quoted = false;
      part += ch;
      continue;
    }
    if (ch === ",") { items.push(part); part = ""; continue; }
    if (ch === "\"") quoted = true;
    part += ch;
  }
  if (part) items.push(part);
  return items.map((item) => item.trim());
}

/**
 * The two parameters discovery uses from a 401's WWW-Authenticate values (Bearer's resource_metadata and scope); a
 * challenge's descriptions are never shown. @param {string[]} values @returns {{resource_metadata?: string, scope?: string}}
 */
function challenge(values) {
  /** @type {Record<string, string>} */
  const result = {};
  let seen = false;
  for (const value of values) {
    if (value.length > 8192) throw new OAuthError(TEXT.auth);
    let bearer = false;
    for (let item of httpList(value)) {
      const parts = /^([^\s=]+)(?:\s+(?!\s*=)(.*)|$)/.exec(item);
      if (parts) {
        bearer = parts[1].toLowerCase() === "bearer";
        if (bearer && seen) throw new OAuthError(TEXT.auth);
        seen ||= bearer;
        item = parts[2] || "";
      }
      if (!bearer || !item) continue;
      const at = item.indexOf("=");
      const key = (at < 0 ? item : item.slice(0, at)).trim().toLowerCase();
      if (key !== "resource_metadata" && key !== "scope") continue;
      let field = at < 0 ? "" : item.slice(at + 1).trim();
      if (field.startsWith("\"") && field.endsWith("\"")) field = field.slice(1, -1);
      if (at < 0 || !field || Object.hasOwn(result, key)) throw new OAuthError(TEXT.auth);
      result[key] = field;
    }
  }
  return result;
}

/** @param {unknown} url */
function origin(url) {
  const target = where.checkUrl(url, { allowHttp: true });
  return `${target.scheme}://${target.authority}`;
}

/** A URL as an OAuth resource: its origin and path. @param {unknown} url */
const resourceOf = (url) => {
  const path = where.checkUrl(url, { allowHttp: true }).path;
  return origin(url) + (path === "/" ? "" : path);
};

/** @param {unknown} url @param {string} owner @returns {string} */
function sameOrigin(url, owner) {
  let same = false;
  try { same = origin(url) === origin(owner); } catch { /* not a URL: refused below */ }
  if (!same) throw new OAuthError(TEXT.origin);
  return /** @type {string} */ (url);
}

/**
 * The first metadata document found at these addresses, each on the owner's origin (404 and 405 try the next).
 * @param {any} deps @param {string} owner @param {string[]} urls
 */
async function metadata(deps, owner, urls) {
  for (const url of new Set(urls)) {
    const document = await deps.fetch(sameOrigin(url, owner), { method: "GET", headers: { Accept: "application/json" } }, async (/** @type {any} */ res) => {
      if (res.status === 404 || res.status === 405) return null;
      if (res.status !== 200) throw new OAuthError(TEXT.discovery);
      return res.json();
    });
    if (document) return document;
  }
  throw new OAuthError(TEXT.unavailable);
}

/**
 * Both endpoints discovered afresh, never from anything stored: the server's protected-resource metadata must name
 * this resource and the configured issuer, and the issuer's metadata must be its own and offer S256.
 * @param {any} deps @param {any} profile @param {{resource_metadata?: string, scope?: string}} hints
 */
async function discover(deps, profile, hints) {
  const endpoint = profile.url, issuer = profile.issuer;
  const problem = where.checkOauth(issuer, profile.clientId ?? "", profile.scope ?? "");
  if (problem) throw new OAuthError(problem);
  const resource = resourceOf(endpoint);
  const base = origin(endpoint) + "/.well-known/oauth-protected-resource";
  const found = await metadata(deps, endpoint, hints.resource_metadata ? [hints.resource_metadata] : [base + resource.slice(origin(endpoint).length), base]);
  let same = false;
  try { same = resourceOf(found.resource) === resource; } catch { /* not a URL: refused below */ }
  if (!same || !Array.isArray(found.authorization_servers) || !found.authorization_servers.includes(issuer)) throw new OAuthError(TEXT.mismatch);
  const host = origin(issuer), tenant = where.checkUrl(issuer, { allowHttp: true }).path.replace(/\/+$/, "");
  // RFC 8414, then OpenID discovery with the path inserted and appended.
  const meta = await metadata(deps, issuer, [`${host}/.well-known/oauth-authorization-server${tenant}`,
    `${host}/.well-known/openid-configuration${tenant}`, `${host}${tenant}/.well-known/openid-configuration`]);
  if (meta.issuer !== issuer) throw new OAuthError(TEXT.issuer);
  if (!Array.isArray(meta.code_challenge_methods_supported) || !meta.code_challenge_methods_supported.includes("S256")) throw new OAuthError(TEXT.pkce);
  for (const [key, required] of [["response_types_supported", "code"], ["grant_types_supported", "authorization_code"]]) {
    if (has(meta, key) && (!Array.isArray(meta[key]) || !meta[key].includes(required) || meta[key].some((/** @type {any} */ item) => typeof item !== "string" || !item))) {
      throw new OAuthError(TEXT.auth);
    }
  }
  if (typeof (has(meta, "authorization_response_iss_parameter_supported") ? meta.authorization_response_iss_parameter_supported : false) !== "boolean") throw new OAuthError(TEXT.auth);
  for (const key of ["authorization_endpoint", "token_endpoint"]) sameOrigin(meta[key], issuer);
  let scope = profile.scope || "";
  const required = hints.scope || "";
  if (scope) {
    // Scopes entered are a ceiling: never raised at a server's request.
    const allowed = scopes(scope);
    if ([...scopes(required)].some((s) => !allowed.has(s))) throw new OAuthError(TEXT.scope);
  } else if (required) scope = required;
  else {
    const supported = has(found, "scopes_supported") ? found.scopes_supported : [];
    if (!Array.isArray(supported) || supported.some((s) => typeof s !== "string" || !s || s.includes(" "))) throw new OAuthError(TEXT.auth);
    scope = supported.join(" ");
  }
  scopes(scope);
  return { meta, resource, scope };
}

/**
 * The code from a loopback request, or null for one that isn't this attempt's answer (stray local traffic can't end
 * the sign-in: the state binds the answer to this attempt). An answer with this state but another issuer, an error
 * or no usable code ends it. @param {Buffer} raw @param {string} host @param {string} state @param {string} issuer @param {boolean} issRequired
 */
function callbackCode(raw, host, state, issuer, issRequired) {
  const head = raw.toString("latin1").split("\r\n\r\n")[0];
  if (/[^\x00-\x7f]/.test(head)) return null;
  const [first, ...lines] = head.split("\r\n");
  const target = /^GET \/callback\?([!-~]+) HTTP\/1\.[01]$/.exec(first);
  const hosts = lines.filter((line) => line.split(":")[0].trim().toLowerCase() === "host").map((line) => line.slice(line.indexOf(":") + 1).trim());
  if (!target || hosts.length !== 1 || hosts[0] !== host || target[1].includes("#") || /%(?![\da-fA-F]{2})/.test(target[1])) return null;
  const fields = target[1].split("&");
  if (fields.length > 16) return null;
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const field of fields) {
    const at = field.indexOf("=");
    if (at < 0) return null;
    let key, value;
    try { [key, value] = [field.slice(0, at), field.slice(at + 1)].map((part) => decodeURIComponent(part.replace(/\+/g, " "))); } catch { return null; }
    if (values.has(key)) return null;
    values.set(key, value);
  }
  const given = Buffer.from(values.get("state") ?? ""), wanted = Buffer.from(state);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return null;
  if ((values.has("iss") || issRequired) && values.get("iss") !== issuer) throw new OAuthError(TEXT.wrongIssuer);
  const code = values.get("code") ?? "";
  if (values.has("error") || !code || code.length > 8192 || !printable(code)) throw new OAuthError(TEXT.declined);
  return code;
}

/** The browser tab's answer: plain text, nothing cached or referred. @param {net.Socket} socket @param {boolean} ok */
function reply(socket, ok) {
  const text = ok ? "Return to Solder to finish connecting. You can close this tab." : "Invalid sign-in response.";
  socket.end(`HTTP/1.1 ${ok ? "200 OK" : "400 Bad Request"}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n`
    + `Content-Security-Policy: default-src 'none'\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${text}`);
}

/** A loopback listener on this port (0: any). @param {number} port @returns {Promise<net.Server>} */
function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, backlog: 4, exclusive: true }, () => { server.off("error", reject); resolve(server); });
  });
}

/**
 * The code, once a request on the listener answers this attempt; requests that don't are told so and ignored. Ends
 * (declined) when the listener closes. A connection that got its answer leaves `open` (it closes once that's sent).
 * @param {net.Server} server @param {Set<net.Socket>} open @param {string} host @param {string} state @param {any} meta
 * @returns {Promise<string>}
 */
function answer(server, open, host, state, meta) {
  const issRequired = has(meta, "authorization_response_iss_parameter_supported") && meta.authorization_response_iss_parameter_supported === true;
  return new Promise((resolve, reject) => {
    server.on("connection", (socket) => {
      let raw = Buffer.alloc(0);
      socket.setTimeout(200, () => socket.destroy());
      socket.on("error", () => socket.destroy());
      socket.on("data", (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        const ended = raw.includes("\r\n\r\n");
        if (!ended && raw.length < 16384) return;
        socket.removeAllListeners("data");
        if (!ended || raw.length > 16384) return socket.destroy();
        open.delete(socket);
        try {
          const code = callbackCode(raw, host, state, meta.issuer, issRequired);
          reply(socket, !!code);
          if (code) { server.close(); resolve(code); } // later callbacks find nothing listening
        } catch (error) { reply(socket, false); reject(error); }
      });
    });
    server.on("close", () => reject(new OAuthError(TEXT.declined)));
  });
}

/**
 * The first parameter of the issuer's page that would reach the browser changed, named as Settings names it, or "".
 * @param {string} built the address Solder made @param {((url: string) => string) | undefined} hand the opener's handling
 */
function changedField(built, hand) {
  /** @type {Record<string, string>} */
  const names = { client_id: "client ID", scope: "scopes", resource: "server URL", redirect_uri: "callback address" };
  let a, b;
  try { a = new URL(built); b = new URL(hand ? hand(built) : built); } catch { return "sign-in address"; }
  const x = [...a.searchParams], y = [...b.searchParams];
  if (a.origin + a.pathname !== b.origin + b.pathname) return "sign-in address";
  const at = x.findIndex(([key, value], i) => y[i]?.[0] !== key || y[i]?.[1] !== value);
  return at >= 0 ? names[x[at][0]] ?? x[at][0] : x.length === y.length ? "" : "sign-in address";
}

/**
 * Register a public desktop app at the issuer, as Alloy does, and return its client ID. The intent (this port, no ID)
 * is saved first; a certain refusal rolls it back; anything uncertain after the request went out leaves it, so the
 * next Connect asks the user instead of registering again.
 * @param {any} deps @param {any} profile @param {any} meta @param {string} scope @param {string} redirect @param {number} port
 */
async function register(deps, profile, meta, scope, redirect, port) {
  if (!has(meta, "registration_endpoint")) throw new OAuthError("This issuer does not advertise automatic registration. " + MANUAL);
  const endpoint = sameOrigin(meta.registration_endpoint, profile.issuer);
  const methods = has(meta, "token_endpoint_auth_methods_supported") ? meta.token_endpoint_auth_methods_supported : ["none"];
  if (!Array.isArray(methods) || !methods.includes("none") || methods.some((m) => typeof m !== "string" || !m)) {
    throw new OAuthError("The issuer does not advertise public client support. " + MANUAL);
  }
  const grants = ["authorization_code"];
  if ((has(meta, "grant_types_supported") ? meta.grant_types_supported : ["refresh_token"]).includes("refresh_token")) grants.push("refresh_token");
  /** @type {Record<string, any>} */
  const request = { client_name: "Solder", application_type: "native", redirect_uris: [redirect], token_endpoint_auth_method: "none",
    grant_types: grants, response_types: ["code"], ...(scope ? { scope } : {}) };
  // Saved within Connect's stop and time: an intent written after Connect gave up was never sent, so it's withdrawn.
  const marking = Promise.resolve().then(() => deps.registration.mark(port));
  const marked = await deps.bounded(marking.then(() => true, () => false)).catch((/** @type {any} */ error) => {
    marking.then(() => deps.registration.settle(port, null)).catch(() => {});
    throw error;
  });
  if (!marked) throw new OAuthError(TEXT.notStarted);
  /** The outcome saved, within Connect's stop and time. @param {string | null} clientId */
  const save = (clientId) => deps.bounded(Promise.resolve().then(() => deps.registration.settle(port, clientId)));
  let sent = false;
  try {
    return await deps.fetch(endpoint, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(request), onSend: () => { sent = true; } }, async (/** @type {any} */ res) => {
      let denial = "";
      if (res.status === 401 || res.status === 403) denial = "The issuer restricts app registration.";
      else if (res.status === 400) {
        const refusal = await res.json();
        if (!has(refusal, "client_id") && typeof refusal.error === "string" && Object.hasOwn(REFUSED, refusal.error)) {
          denial = REFUSED[/** @type {keyof typeof REFUSED} */ (refusal.error)];
        }
      }
      if (denial) {
        await save(null);
        sent = false;
        throw new OAuthError(`${denial} ${MANUAL}`);
      }
      if (res.status !== 201) throw new OAuthError(TEXT.unknown);
      const data = await res.json();
      const client = data.client_id;
      const granted = has(data, "grant_types") ? data.grant_types : grants;
      let sameScope = false;
      try { sameScope = !has(data, "scope") || [...scopes(data.scope)].sort().join(" ") === [...scopes(scope)].sort().join(" "); } catch { /* refused below */ }
      if (typeof client !== "string" || !/^[!-~]{1,512}$/.test(client) || has(data, "error") || has(data, "client_secret")
        || client === data.registration_access_token
        || ["application_type", "redirect_uris", "token_endpoint_auth_method", "response_types"].some((key) => has(data, key) && JSON.stringify(data[key]) !== JSON.stringify(request[key]))
        || !Array.isArray(granted) || !granted.includes("authorization_code") || granted.some((g) => !grants.includes(g)) || !sameScope) {
        throw new OAuthError("Incompatible public client response. " + TEXT.unknown);
      }
      await save(client);
      return client;
    });
  } catch (error) {
    if (error instanceof OAuthError) throw error;
    if (sent) throw new OAuthError(TEXT.unknown);
    // Nothing went out: the intent is withdrawn, after Connect if it ends first (kept, if even that fails).
    const withdrawn = Promise.resolve().then(() => deps.registration.settle(port, null)).then(() => true, () => false);
    if (!(await deps.bounded(withdrawn).catch(() => true))) throw new OAuthError(TEXT.unknown);
    throw error;
  }
}

/**
 * The browser part: a loopback listener (the registered port first, another if it's taken, never registering again),
 * registration when there's no client ID, then the issuer's page in the system browser and its answer. The browser has
 * up to 180 seconds of its own; Connect's own time resumes after.
 * @param {any} op @param {any} deps @param {any} profile @param {any} meta @param {string} resource @param {string} scope
 */
async function login(op, deps, profile, meta, resource, scope) {
  const state = b64url(crypto.randomBytes(32)), verifier = b64url(crypto.randomBytes(64));
  const challenged = b64url(crypto.createHash("sha256").update(verifier).digest());
  const preferred = profile.registration?.port || 0;
  let server;
  try { server = await listen(preferred); } catch (error) { if (!preferred) throw error; server = await listen(0); }
  /** @type {Set<net.Socket>} */
  const sockets = new Set();
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  try {
    const port = /** @type {net.AddressInfo} */ (server.address()).port, host = `127.0.0.1:${port}`, redirect = `http://${host}/callback`;
    let clientId = profile.clientId || profile.registration?.clientId || "", registered = profile.registration ? preferred : 0;
    if (!clientId) { clientId = await register(deps, profile, meta, scope, redirect, port); registered = port; }
    /** @type {Record<string, string>} */
    const params = { response_type: "code", client_id: clientId, redirect_uri: redirect, state, resource, code_challenge: challenged,
      code_challenge_method: "S256", ...(scope ? { scope } : {}) };
    const url = meta.authorization_endpoint + "?" + Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
    // A parameter VS Code would hand the browser changed never goes.
    const altered = changedField(url, deps.handed);
    if (altered) throw new OAuthError(`VS Code would change the ${altered} on its way to the browser, so sign-in didn't start. Check it for +, &, # or ?.`);
    // The browser owns navigation after this one handoff, to an address the same rules allow.
    await deps.check(meta.authorization_endpoint);
    op.sendGuard();
    const start = Date.now(), original = op.deadline;
    op.deadline = start + CALLBACK_MS;
    let code;
    try {
      // Both waits end with Stop or the time: the browser's answer, and the opener (false: it didn't open).
      const opened = Promise.resolve().then(() => deps.open(url)).then((ok) => { if (ok === false) throw new OAuthError(TEXT.declined); return new Promise(() => {}); });
      code = await deps.bounded(Promise.race([answer(server, sockets, host, state, meta), opened]));
    } catch (error) {
      if (preferred && preferred !== port) throw new OAuthError(`Sign-in incomplete. If your provider requires port ${preferred}, free that port and connect again.`);
      throw error;
    } finally { op.deadline = original + Math.min(CALLBACK_MS, Date.now() - start); }
    op.sendGuard();
    return { grant: { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }, clientId, registered };
  } finally {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
}

/** @param {unknown} value */
function refreshOf(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 16384 || !printable(value)) throw new OAuthError(TEXT.auth);
  return value;
}

/**
 * Sign in (no refresh token: the browser) or renew (with one), discovering both endpoints afresh each time. Returns
 * the tokens, when the access token expires, and the client ID used (a registered one, after registering).
 * @param {any} op @param {{fetch: Function, check: (url: string) => Promise<void>, bounded: <T>(p: Promise<T>) => Promise<T>,
 *   open: (url: string) => unknown, handed?: (url: string) => string, registration: {mark: (port: number) => Promise<void>, settle: (port: number, clientId: string | null) => Promise<void>}}} deps
 * @param {any} profile url, issuer, clientId, scope, and registration {port, clientId} when one is saved
 * @param {{resource_metadata?: string, scope?: string}} hints @param {string} [refreshToken]
 * @returns {Promise<{token: string, refreshToken: string, expiresAt: number, clientId: string}>}
 */
async function authorize(op, deps, profile, hints, refreshToken = "") {
  if (!refreshToken && profile.registration && !profile.registration.clientId) throw new OAuthError(TEXT.unknown);
  const { meta, resource, scope } = await discover(deps, profile, hints);
  let clientId = profile.clientId || profile.registration?.clientId || "", registered = 0;
  /** @type {Record<string, string>} */
  let grant;
  if (refreshToken) {
    if (!clientId) throw new OAuthError(TEXT.missingClient);
    grant = { grant_type: "refresh_token", refresh_token: refreshOf(refreshToken) };
  } else ({ grant, clientId, registered } = await login(op, deps, profile, meta, resource, scope));
  const body = new URLSearchParams({ ...grant, client_id: clientId, resource }).toString();
  const token = await deps.fetch(meta.token_endpoint, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body },
    async (/** @type {any} */ res) => {
      if (refreshToken && [400, 401, 403].includes(res.status)) throw new OAuthError(TEXT.expired);
      if (res.status !== 200) {
        if (registered && !refreshToken) {
          throw new OAuthError(`Sign-in grant rejected. Check permissions and the public Client ID. If the provider requires port ${registered}, free it and reconnect.`);
        }
        throw new OAuthError(TEXT.auth);
      }
      return res.json();
    });
  if (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer" || has(token, "error")) throw new OAuthError(TEXT.auth);
  const access = token.access_token;
  if (typeof access !== "string" || access.length < 1 || access.length > 16384 || !/^[A-Za-z0-9._~+/-]+=*$/.test(access)) throw new OAuthError(TEXT.token);
  if (has(token, "scope")) {
    const granted = scopes(token.scope), asked = scopes(scope);
    if ((profile.scope && (granted.size !== asked.size || [...asked].some((s) => !granted.has(s)))) || (scope && [...asked].some((s) => !granted.has(s)))) {
      throw new OAuthError(TEXT.scope);
    }
  }
  const lifetime = has(token, "expires_in") ? token.expires_in : 3600;
  if (typeof lifetime !== "number" || !(lifetime > 0 && lifetime <= 31_536_000)) throw new OAuthError(TEXT.auth);
  return { token: access, refreshToken: has(token, "refresh_token") ? refreshOf(token.refresh_token) : refreshToken, expiresAt: Date.now() + lifetime * 1000, clientId };
}

module.exports = { authorize, challenge, OAuthError, TEXT, DOC_LIMIT, CALLBACK_MS };
