// @ts-check
"use strict";
const http = require("node:http");

/** A fake gateway: each request is answered by the next handler in `script`. */
module.exports = function fakeGateway(script) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ at: Date.now(), url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      const handler = typeof script === "function" ? script : script.shift();
      if (!handler) { res.writeHead(500); res.end(); return; }
      handler(res, seen.at(-1).body);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = /** @type {any} */ (server.address());
    resolve({ server, seen, stop() { server.closeAllConnections(); server.close(); }, endpoint: `http://127.0.0.1:${port}/v1/chat/completions` });
  }));
};
