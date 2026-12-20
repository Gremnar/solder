// @ts-check
"use strict";
/**
 * A small MCP server over HTTP on a loopback socket, for the HTTP transport's end-to-end tests (test/mcp-http.test.js).
 * It speaks the 2026 binding (server/discover), or with legacy only the 2025 one (initialize and a session ID), answers
 * as JSON or, with stream, as an event stream, and records every request. `handle` can answer a request itself.
 * With `issuer`, the server needs browser sign-in and is its own fake issuer at /issuer (metadata, registration and
 * the token endpoint); answer(url) plays the browser and the user: the callback address the issuer would send back.
 * Not a test file: node --test loads it and finds none.
 */
const http = require("node:http");
const crypto = require("node:crypto");

const TOOLS = [
  { name: "lookup", description: "Find an issue by its number.", inputSchema: { type: "object", properties: { id: { type: "integer" } } } },
  { name: "list_open", description: "List open issues.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
];

/**
 * @param {{legacy?: boolean, stream?: boolean, token?: string, tools?: any[], call?: (name: string, args: any) => any,
 *   handle?: (message: any, res: http.ServerResponse, req: http.IncomingMessage) => boolean,
 *   issuer?: {registration?: "refuse" | "lost", expiresIn?: number, refresh?: "refuse" | "broken" | "lost"}}} [options]
 */
async function startServer(options = {}) {
  /** @type {{headers: http.IncomingHttpHeaders, text: string, message: any}[]} */
  const requests = [];
  /** The fake issuer: what it was asked, the codes waiting for a token request, and the tokens it gave. */
  const issuer = { /** @type {any[]} */ registrations: [], /** @type {Record<string, string>[]} */ tokens: [],
    /** @type {Map<string, Record<string, string>>} */ codes: new Map(), access: new Set(), refresh: new Set(), count: 0 };
  let origin = "";
  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} text */
  function issue(req, res, text) {
    const at = `${origin}/issuer`;
    const json = (/** @type {number} */ status, /** @type {any} */ body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    switch (`${req.method} ${req.url}`) {
      case "GET /.well-known/oauth-protected-resource/mcp": return json(200, { resource: `${origin}/mcp`, authorization_servers: [at], scopes_supported: ["tools"] });
      case "GET /.well-known/oauth-authorization-server/issuer":
        return json(200, { issuer: at, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token`, registration_endpoint: `${at}/register`,
          code_challenge_methods_supported: ["S256"], response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
          authorization_response_iss_parameter_supported: true });
      case "POST /issuer/register": {
        const request = JSON.parse(text);
        issuer.registrations.push(request);
        if (options.issuer?.registration === "lost") return req.socket.destroy(); // received, its answer lost
        return options.issuer?.registration === "refuse" ? json(400, { error: "invalid_redirect_uri" }) : json(201, { ...request, client_id: "client-1" });
      }
      case "POST /issuer/token": {
        const form = Object.fromEntries(new URLSearchParams(text));
        issuer.tokens.push(form);
        if (form.grant_type === "authorization_code") {
          const asked = issuer.codes.get(form.code);
          issuer.codes.delete(form.code);
          if (!asked || asked.client_id !== form.client_id || asked.redirect_uri !== form.redirect_uri || asked.resource !== form.resource
            || crypto.createHash("sha256").update(form.code_verifier).digest("base64url") !== asked.code_challenge) return json(400, { error: "invalid_grant" });
        } else if (options.issuer?.refresh === "lost") return req.socket.destroy();
        else if (options.issuer?.refresh === "broken") return res.writeHead(200, { "Content-Type": "application/json" }).end("{");
        else if (form.grant_type !== "refresh_token" || options.issuer?.refresh === "refuse" || !issuer.refresh.has(form.refresh_token)) return json(400, { error: "invalid_grant" });
        const n = ++issuer.count;
        issuer.access.add(`access-${n}`);
        issuer.refresh.add(`refresh-${n}`);
        // expiresIn is the first sign-in's; a renewed token lasts an hour.
        return json(200, { access_token: `access-${n}`, token_type: "Bearer", refresh_token: `refresh-${n}`,
          expires_in: form.grant_type === "authorization_code" ? options.issuer?.expiresIn ?? 3600 : 3600 });
      }
    }
    res.writeHead(404).end();
  }
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (options.issuer && req.url !== "/mcp") return issue(req, res, text);
      const message = JSON.parse(text);
      requests.push({ headers: req.headers, text, message });
      if (options.handle?.(message, res, req)) return;
      if (options.token && req.headers.authorization !== `Bearer ${options.token}`) { res.writeHead(401).end(); return; }
      if (options.issuer && !issuer.access.has(String(req.headers.authorization || "").replace(/^Bearer /, ""))) {
        res.writeHead(401, { "WWW-Authenticate": `Bearer realm="mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }).end();
        return;
      }
      /** @param {any} body @param {Record<string, string>} [headers] */
      const send = (body, headers = {}) => {
        if (options.stream) {
          const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} });
          res.writeHead(200, { "Content-Type": "text/event-stream", ...headers });
          res.end(`: priming\r\n\r\nevent: message\r\ndata: ${note}\r\n\r\ndata: ${JSON.stringify(body)}\r\n\r\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json", ...headers });
          res.end(JSON.stringify(body));
        }
      };
      const reply = (/** @type {any} */ result, headers = {}) => send({ jsonrpc: "2.0", id: message.id, result }, headers);
      const session = options.legacy ? { "Mcp-Session-Id": "session-1" } : {};
      switch (message.method) {
        case "server/discover":
          if (options.legacy) { res.writeHead(404).end(); return; }
          return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
        case "initialize": return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }, session);
        case "notifications/initialized": res.writeHead(202, session).end(); return;
        case "tools/list": return reply({ tools: options.tools ?? TOOLS }, session);
        case "tools/call": return reply(options.call?.(message.params.name, message.params.arguments) ?? { content: [{ type: "text", text: "Issue 7 is open." }] }, session);
      }
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown" } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/mcp`,
    issuerUrl: `${origin}/issuer`,
    issuer,
    /**
     * The browser and the user, after Solder opened the issuer's page: the callback address with a new code (change
     * replaces any of its parameters). @param {string} url @param {Record<string, string>} [change]
     */
    answer(url, change = {}) {
      const asked = Object.fromEntries(new URL(url).searchParams);
      const code = crypto.randomBytes(8).toString("hex");
      issuer.codes.set(code, asked);
      const back = new URL(asked.redirect_uri);
      for (const [key, value] of Object.entries({ code, state: asked.state, iss: `${origin}/issuer`, ...change })) back.searchParams.set(key, value);
      return back.toString();
    },
    requests,
    /** The requests for one method. @param {string} method */
    sent: (method) => requests.filter((r) => r.message.method === method),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve(undefined)); }),
  };
}

module.exports = { startServer, TOOLS };
