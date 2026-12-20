// @ts-check
"use strict";
/**
 * Browser sign-in end to end: the manager and the HTTP transport against test/mcp-server.js with its fake issuer, on
 * loopback. No browser opens: the opener is the test's, and it drives the callback itself.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { createManager } = require("../src/mcp.js");
const { createHttpTransport } = require("../src/mcp-http.js");
const { TEXT } = require("../src/mcp-oauth.js");
const { decodeWrapper } = require("../src/mcp-json.js");
const { startServer } = require("./mcp-server.js");

const ID = "a1b2c3d4";
const all = () => ({ run: () => true, stop: () => true, steer: () => true, task: () => true, model: () => true, gateway: () => true, context: () => true });

/** A GET to the loopback callback, as the browser makes it. @param {string} url @returns {Promise<{status: number, body: string}>} */
function visit(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => { let body = ""; res.on("data", (c) => { body += c; }); res.on("end", () => resolve({ status: Number(res.statusCode), body })); }).on("error", reject);
  });
}

/** A port nothing listens on now. */
async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {net.AddressInfo} */ (probe.address());
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  return port;
}

/**
 * A server with its fake issuer, and a manager whose one saved server signs in with the browser. browser plays the
 * system browser; the registration is saved in memory, as the panel saves it in settings.
 * @param {{issuer?: any, clientId?: string, registration?: {port: number, clientId: string},
 *   browser?: (url: string, server: any) => unknown}} [options]
 */
async function signIn(options = {}) {
  const server = await startServer({ issuer: options.issuer ?? {} });
  test.after(() => server.close());
  /** @type {{registration: any, marks: any[], opened: string[]}} */
  const saved = { registration: options.registration, marks: [], opened: [] };
  const browser = options.browser ?? ((/** @type {string} */ url) => { void visit(server.answer(url)); });
  const transport = createHttpTransport({ settings: () => ({ allowedPublic: "", allowLoopback: true }), signIn: {
    open: async (url) => { saved.opened.push(url); return browser(url, server); },
    mark: async (_profile, port) => { saved.marks.push(["mark", port]); saved.registration = { port, clientId: "" }; },
    settle: async (_profile, port, clientId) => { saved.marks.push(["settle", port, clientId]); saved.registration = clientId === null ? undefined : { port, clientId }; },
  } });
  const profile = () => ({ id: ID, name: "Issues", url: server.url, auth: "oauth", transport: "http", issuer: server.issuerUrl, clientId: options.clientId ?? "",
    scope: "", ...(saved.registration ? { registration: saved.registration } : {}) });
  const manager = createManager({ transports: new Map([["http", transport]]), profiles: { list: () => [profile()] },
    policy: { revision: 1, get readAt() { return Date.now(); }, permits: () => true, refresh: async () => {} } });
  test.after(() => manager.dispose());
  return { server, transport, manager, saved, problem: () => transport.problems.get(ID) };
}

/** The query of the issuer's page Solder opened. @param {string} url */
const asked = (url) => Object.fromEntries(new URL(url).searchParams);

/** A card for lookup, approved. @param {any} manager */
function approved(manager) {
  const decoded = decodeWrapper("mcp_call", JSON.stringify({ server: ID, name: "lookup", arguments: { id: 7 } }), { nonText: false });
  const card = /** @type {any} */ (manager.prepare({ chatId: "c1", callId: "x", decoded, conditions: all() }));
  assert.ok(manager.decide(card.ticketId, "run", { cardId: card.card.id, chatOnScreen: true }));
  return card;
}

/** @param {any} manager @param {any} card */
const run = (manager, card) => manager.execute(card.ticketId, { token: card.token, signal: new AbortController().signal, conditions: all(), saveMarker: async () => {} });

test("sign-in registers Solder first, ignores a callback with another state, and connects with the token it gets", async () => {
  /** @type {{status: number, body: string} | null} */
  let stray = null;
  const { server, manager, saved } = await signIn({ browser: async (url, s) => {
    stray = await visit(s.answer(url, { state: "not-this-attempt" }));
    void visit(s.answer(url));
  } });
  assert.equal(await manager.connect(ID), "connected");
  assert.deepEqual(stray, { status: 400, body: "Invalid sign-in response." });
  const page = asked(saved.opened[0]), port = Number(new URL(page.redirect_uri).port);
  assert.equal(page.redirect_uri, `http://127.0.0.1:${port}/callback`);
  assert.deepEqual(saved.marks, [["mark", port], ["settle", port, "client-1"]], "the intent saved before the request, then its client ID");
  assert.deepEqual(server.issuer.registrations, [{ client_name: "Solder", application_type: "native", redirect_uris: [page.redirect_uri],
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: "tools" }]);
  assert.deepEqual([page.client_id, page.response_type, page.code_challenge_method, page.resource, page.scope], ["client-1", "code", "S256", server.url, "tools"]);
  const grant = server.issuer.tokens[0];
  assert.deepEqual([grant.grant_type, grant.client_id, grant.resource, grant.redirect_uri], ["authorization_code", "client-1", server.url, page.redirect_uri]);
  assert.equal(server.sent("server/discover")[0].headers.authorization, undefined, "the challenge is asked for without a token");
  assert.ok(server.sent("tools/list").every((r) => r.headers.authorization === "Bearer access-1"));
  assert.deepEqual(manager.status()[0].tools, ["lookup", "list_open"]);
  assert.ok(["access-1", "refresh-1"].every((secret) => manager.secrets().includes(secret)), "the tokens join the echo check");
});

test("without registering: a client ID entered, or one saved with its port (tried first, another when it's taken)", async () => {
  const typed = await signIn({ clientId: "typed-client" });
  assert.equal(await typed.manager.connect(ID), "connected");
  assert.equal(asked(typed.saved.opened[0]).client_id, "typed-client");
  assert.deepEqual([typed.server.issuer.registrations.length, typed.saved.marks.length], [0, 0]);

  const port = await freePort();
  const kept = await signIn({ registration: { port, clientId: "client-1" } });
  assert.equal(await kept.manager.connect(ID), "connected");
  assert.equal(asked(kept.saved.opened[0]).redirect_uri, `http://127.0.0.1:${port}/callback`);
  kept.manager.disconnect(ID);
  const taken = net.createServer();
  await new Promise((resolve) => taken.listen(port, "127.0.0.1", () => resolve(undefined)));
  try { assert.equal(await kept.manager.connect(ID), "connected"); } finally { taken.close(); }
  const second = asked(kept.saved.opened[1]);
  assert.notEqual(new URL(second.redirect_uri).port, String(port));
  assert.equal(second.client_id, "client-1");
  assert.deepEqual([kept.server.issuer.registrations.length, kept.saved.marks.length], [0, 0], "never registered again");
});

test("a callback from another issuer ends sign-in, and no token is asked for", async () => {
  /** @type {Promise<{status: number, body: string}> | undefined} */
  let answered;
  const { server, manager, problem } = await signIn({ browser: (url, s) => { answered = visit(s.answer(url, { iss: "https://id.example.invalid" })); } });
  assert.equal(await manager.connect(ID), "sign-in");
  assert.equal(problem(), TEXT.wrongIssuer);
  assert.deepEqual(await answered, { status: 400, body: "Invalid sign-in response." }, "the tab is told, even as sign-in ends");
  assert.equal(server.issuer.tokens.length, 0);
});

test("a registration the issuer refuses is withdrawn, so a later Connect may try again; no browser opens", async () => {
  const { server, manager, saved, problem } = await signIn({ issuer: { registration: "refuse" } });
  assert.equal(await manager.connect(ID), "sign-in");
  assert.equal(problem(), "The issuer refused the local callback address. Ask your provider for a public desktop Client ID with S256 PKCE and enter it in Edit.");
  const port = saved.marks[0][1];
  assert.deepEqual(saved.marks, [["mark", port], ["settle", port, null]]);
  assert.equal(saved.registration, undefined);
  assert.deepEqual([saved.opened.length, server.issuer.registrations.length], [0, 1]);
});

test("tokens about to expire are renewed at the call's relist: that call isn't sent, other approvals go, the next call uses the new token", async () => {
  const { server, manager } = await signIn({ issuer: { expiresIn: 20 } });
  assert.equal(await manager.connect(ID), "connected");
  const other = approved(manager);
  const first = await run(manager, approved(manager));
  assert.deepEqual([first.state, first.reason], ["unsent", "renewed"]);
  assert.deepEqual(server.issuer.tokens.map((t) => [t.grant_type, t.refresh_token, t.client_id, t.resource]),
    [["authorization_code", undefined, "client-1", server.url], ["refresh_token", "refresh-1", "client-1", server.url]]);
  assert.equal(server.sent("tools/call").length, 0);
  const late = await run(manager, other);
  assert.deepEqual([late.state, late.reason], ["unsent", "changed"], "approved before the renewal: withdrawn");
  const second = await run(manager, approved(manager));
  assert.equal(second.state, "done");
  assert.equal(server.sent("tools/call")[0].headers.authorization, "Bearer access-2");
  assert.ok(manager.secrets().includes("refresh-2"));
});

test("a renewal the issuer refuses ends the session: the call isn't sent, and Settings says to connect again", async () => {
  const { server, manager, problem } = await signIn({ issuer: { expiresIn: 20, rejectRefresh: true } });
  assert.equal(await manager.connect(ID), "connected");
  const outcome = await run(manager, approved(manager));
  assert.deepEqual([outcome.state, outcome.reason], ["unsent", "signInExpired"]);
  assert.equal(server.sent("tools/call").length, 0);
  assert.equal(manager.status()[0].serving, false);
  assert.equal(problem(), TEXT.expired);
});

test("Cancel while the browser is open stops sign-in and closes the callback", async () => {
  const stop = new AbortController();
  const { server, manager, saved } = await signIn({ clientId: "typed-client", browser: () => { setImmediate(() => stop.abort()); } });
  assert.equal(await manager.connect(ID, { signal: stop.signal }), "stopped");
  await assert.rejects(visit(server.answer(saved.opened[0])), { code: "ECONNREFUSED" });
  assert.equal(server.issuer.tokens.length, 0);
});
