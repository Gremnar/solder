// @ts-check
"use strict";
/**
 * A small MCP server over HTTP on a loopback socket, for the HTTP transport's end-to-end tests (test/mcp-http.test.js).
 * It speaks the 2026 binding (server/discover), or with legacy only the 2025 one (initialize and a session ID), answers
 * as JSON or, with stream, as an event stream, and records every request. `handle` can answer a request itself.
 * Not a test file: node --test loads it and finds none.
 */
const http = require("node:http");

const TOOLS = [
  { name: "lookup", description: "Find an issue by its number.", inputSchema: { type: "object", properties: { id: { type: "integer" } } } },
  { name: "list_open", description: "List open issues.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
];

/**
 * @param {{legacy?: boolean, stream?: boolean, token?: string, tools?: any[], call?: (name: string, args: any) => any,
 *   handle?: (message: any, res: http.ServerResponse, req: http.IncomingMessage) => boolean}} [options]
 */
async function startServer(options = {}) {
  /** @type {{headers: http.IncomingHttpHeaders, text: string, message: any}[]} */
  const requests = [];
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const message = JSON.parse(text);
      requests.push({ headers: req.headers, text, message });
      if (options.handle?.(message, res, req)) return;
      if (options.token && req.headers.authorization !== `Bearer ${options.token}`) { res.writeHead(401).end(); return; }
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
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    /** The requests for one method. @param {string} method */
    sent: (method) => requests.filter((r) => r.message.method === method),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve(undefined)); }),
  };
}

module.exports = { startServer, TOOLS };
