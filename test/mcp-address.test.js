// @ts-check
"use strict";
/**
 * MCP's address rules (src/mcp-address.js, ported from Alloy): the URL a server is saved with, which addresses are
 * internal, public or refused, the user's Allowed public addresses, the lookup at a connection, and a server's fields.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const where = require("../src/mcp-address.js");

const kind = (/** @type {string} */ address) => where.classify(/** @type {any} */ (where.parseIp(address)));
const refuses = (/** @type {string} */ url, options = {}) => assert.throws(() => where.checkUrl(url, options), { message: where.BAD_URL }, url);

test("a URL: https to a name or an internal or public address; http only to this PC, and only when allowed", () => {
  assert.equal(where.checkUrl("https://mcp.example.invalid/mcp").host, "mcp.example.invalid");
  assert.equal(where.checkUrl("https://MCP.Example.Invalid:8443/a/b").authority, "mcp.example.invalid:8443");
  assert.equal(where.checkUrl("https://10.1.2.3/mcp").port, 443);
  assert.equal(where.checkUrl("https://[fd12::1]/").host, "fd12::1");
  assert.equal(where.checkUrl("https://8.8.8.8/").host, "8.8.8.8", "a public literal is checked against the list at a connection");
  for (const url of ["http://127.0.0.1:8080/mcp", "http://localhost/", "http://[::1]:9/"]) assert.equal(where.checkUrl(url, { allowHttp: true }).loopback, true);
  assert.throws(() => where.checkUrl("http://127.0.0.1/"), /^Error: Plain HTTP is off/);
  refuses("http://mcp.example.invalid/", { allowHttp: true });
  refuses("http://10.1.2.3/", { allowHttp: true });
  refuses("ftp://mcp.example.invalid/");
});

test("a URL: no credentials, query, fragment, quotes or backslash; 1 to 2,048 printable characters", () => {
  for (const url of ["https://user@mcp.example.invalid/", "https://mcp.example.invalid/?a=1", "https://mcp.example.invalid/#x", "https://mcp.example.invalid/\"",
    "https://mcp.example.invalid\\x/", "https://mcp.example.invalid/ a", "", "https://mcp.example.invalid/" + "a".repeat(2021)]) refuses(url);
  assert.ok(where.checkUrl("https://mcp.example.invalid/" + "a".repeat(2020)), "2,048 characters");
});

test("a URL's authority: an exact host and port as written", () => {
  for (const url of ["https://mcp.example.invalid:0/", "https://mcp.example.invalid:65536/", "https://mcp.example.invalid:08443/", "https://mcp.example.invalid:/",
    "https://mcp.example.invalid./", "https://mcp_x.example.invalid/", "https://-a.example.invalid/", "https://[10.1.2.3]/", "https://fd12::1/", "https:///mcp",
    "https://mcp%2eexample.invalid/"]) refuses(url);
  assert.equal(where.checkUrl("https://mcp.example.invalid:65535/").port, 65535);
});

test("a URL's host: no numeric or hex forms, no metadata names, no mapped or special literals", () => {
  for (const url of ["https://2130706433/", "https://0x7f.1/", "https://10.1/", "https://metadata/", "https://metadata.google.internal/", "https://metadata.goog/",
    "https://[::ffff:10.1.2.3]/", "https://169.254.169.254/", "https://100.64.0.1/", "https://127.0.0.2/", "https://[fe80::1]/", "https://[fd00:ec2::254]/"]) refuses(url);
});

test("a URL's path: no //, valid escapes, no escaped / \\ % ? #, printable once decoded, no . or .. segments", () => {
  for (const url of ["https://mcp.example.invalid//mcp", "https://mcp.example.invalid/%zz", "https://mcp.example.invalid/a%2Fb", "https://mcp.example.invalid/a%5cb",
    "https://mcp.example.invalid/a%25b", "https://mcp.example.invalid/a%3fb", "https://mcp.example.invalid/a%23b", "https://mcp.example.invalid/a%0ab",
    "https://mcp.example.invalid/a/../b", "https://mcp.example.invalid/./b", "https://mcp.example.invalid/%2e%2e/b", "https://mcp.example.invalid/%ff"]) refuses(url);
  assert.equal(where.checkUrl("https://mcp.example.invalid/a%20b/c").path, "/a%20b/c");
});

test("internal addresses: 10/8, 172.16/12, 192.168/16 and fc00::/7, at their edges", () => {
  for (const address of ["10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.1", "fc00::1", "fdff:ffff::1"]) assert.equal(kind(address), "internal", address);
  for (const address of ["9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0"]) assert.equal(kind(address), "public", address);
});

test("refused addresses: cloud metadata, shared, link-local, loopback, documentation, multicast, reserved, mapped and transition", () => {
  for (const address of ["fd00:ec2::254", "100.64.0.1", "169.254.169.254", "127.0.0.1", "0.0.0.0", "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1",
    "224.0.0.1", "240.0.0.1", "255.255.255.255", "::1", "::", "::ffff:10.1.2.3", "fe80::1", "ff02::1", "2001:db8::1", "2002::1", "2001::1", "3fff::1", "64:ff9b::1"]) {
    assert.equal(kind(address), "blocked", address);
  }
  for (const address of ["8.8.8.8", "2606:4700::1", "2a00::1"]) assert.equal(kind(address), "public", address);
});

test("Allowed public addresses: networks by line or comma; the line and entry of the first that won't read", () => {
  assert.equal(where.parseList("203.0.113.0/24, 198.51.100.7/32\n\n2001:db8::/48\n203.0.113.0/24").length, 3);
  assert.deepEqual(where.parseList(""), []);
  const problems = [["10.0.0.1/8", 1, 1], ["a\n203.0.113.0/24, 1.2.3.4", 1, 1], ["8.8.8.8/32\n8.8.8.8/32, 1.2.3.4/33", 2, 2], ["0.0.0.0/0", 1, 1], ["::/0", 1, 1],
    ["8.8.8.8/032", 1, 1], ["8.8.8.8", 1, 1], ["example.invalid/24", 1, 1]];
  for (const [text, line, entry] of problems) {
    assert.throws(() => where.parseList(text), { message: `Allowed public addresses line ${line}, entry ${entry}: use a network address with a numeric prefix, no host bits or /0.` }, String(text));
  }
  assert.throws(() => where.parseList("0.0.0.0/1\n128.0.0.0/1"), { message: "Allowed public addresses cannot cover an entire address family." });
  assert.throws(() => where.parseList("::/1, 8000::/1"), { message: "Allowed public addresses cannot cover an entire address family." });
  assert.equal(where.parseList("0.0.0.0/1\n128.0.0.0/2").length, 2);
  assert.throws(() => where.parseList("8.8.8.8/32\n".repeat(820)), { message: "Allowed public addresses must be text up to 8192 characters." });
  assert.deepEqual(where.listOrNone("not a list"), []);
});

test("an address is allowed when internal, or public and in the list; never when refused, list or not", () => {
  const list = where.parseList("203.0.113.0/24\n2606:4700::/32");
  const allowed = (/** @type {string} */ a) => where.allowed(/** @type {any} */ (where.parseIp(a)), list);
  assert.equal(allowed("10.1.2.3"), true);
  assert.equal(allowed("8.8.8.8"), false);
  assert.equal(allowed("2606:4700::9"), true);
  assert.equal(allowed("203.0.114.1"), false);
  assert.equal(where.allowed(/** @type {any} */ (where.parseIp("169.254.169.254")), where.parseList("169.254.0.0/16")), false);
  assert.equal(where.entryFor("203.0.113.7"), "203.0.113.7/32");
  assert.equal(where.entryFor("2606:4700::1"), "2606:4700::1/128");
});

test("the lookup at a connection: this PC's own address for a loopback host; every address a name has must be allowed", async () => {
  const lookups = [];
  const lookup = async (/** @type {string} */ host) => { lookups.push(host); return host === "mixed.example.invalid" ? ["10.1.2.3", "8.8.8.8"] : host === "inside.example.invalid" ? ["10.1.2.3", "fd12::1"] : []; };
  assert.deepEqual(await where.resolve(where.checkUrl("http://localhost/", { allowHttp: true }), [], lookup), { address: "127.0.0.1", family: 4 });
  assert.deepEqual(await where.resolve(where.checkUrl("https://[::1]/"), [], lookup), { address: "::1", family: 6 });
  assert.deepEqual(lookups, []);
  assert.deepEqual(await where.resolve(where.checkUrl("https://inside.example.invalid/"), [], lookup), { address: "10.1.2.3", family: 4 });
  await assert.rejects(where.resolve(where.checkUrl("https://mixed.example.invalid/"), [], lookup),
    (/** @type {any} */ e) => e.message === "MCP blocked mixed.example.invalid (8.8.8.8). Check Allowed public addresses in Settings > MCP." && e.blocked[0] === "8.8.8.8");
  assert.deepEqual(await where.resolve(where.checkUrl("https://mixed.example.invalid/"), where.parseList("8.8.8.0/24"), lookup), { address: "10.1.2.3", family: 4 });
  await assert.rejects(where.resolve(where.checkUrl("https://gone.example.invalid/"), [], lookup), { message: "MCP could not resolve gone.example.invalid." });
  const loop = async () => ["127.0.0.1"];
  await assert.rejects(where.resolve(where.checkUrl("https://loop.example.invalid/"), [], loop), (/** @type {any} */ e) => /^MCP blocked/.test(e.message) && !e.blocked, "a name resolving to loopback can't be allowed");
});

test("a server's fields: a name up to 80 characters, a URL the rules take, no sign-in, a bearer token or browser sign-in", () => {
  assert.deepEqual(where.checkServer({ name: " Issues ", url: " https://mcp.example.invalid/mcp ", auth: "bearer" }), { name: "Issues", url: "https://mcp.example.invalid/mcp", auth: "bearer" });
  assert.ok("name" in where.checkServer({ name: "x".repeat(80), url: "http://127.0.0.1:9/", auth: "none" }), "plain HTTP is checked at Connect");
  for (const name of ["", "x".repeat(81), "a\u0007b"]) assert.deepEqual(where.checkServer({ name, url: "https://mcp.example.invalid/", auth: "none" }), { problem: "Name the server: up to 80 characters." });
  assert.deepEqual(where.checkServer({ name: "a", url: "https://x/?q", auth: "none" }), { problem: where.BAD_URL });
  assert.deepEqual(where.checkServer({ name: "a", url: "https://mcp.example.invalid/", auth: "basic" }), { problem: "Choose no sign-in, a bearer token or sign-in with a browser." });
  const oauth = { name: "a", url: "https://mcp.example.invalid/", auth: "oauth", issuer: " https://id.example.invalid/t ", scope: "tools read" };
  assert.deepEqual(where.checkServer(oauth), { name: "a", url: "https://mcp.example.invalid/", auth: "oauth", issuer: "https://id.example.invalid/t", clientId: "", scope: "tools read" });
  assert.deepEqual(where.checkServer({ ...oauth, issuer: "http://id.example.invalid/" }), { problem: "MCP OAuth requires an approved HTTPS identity provider. Plain HTTP works only for one on this PC, with Plain HTTP on this PC turned on." });
  assert.deepEqual(where.checkServer({ ...oauth, scope: "tools  read" }), { problem: "Use space-separated MCP OAuth scopes." });
});
