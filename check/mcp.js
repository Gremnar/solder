// @ts-nocheck
"use strict";
// One of Solder's checks inside a real VS Code: run with `node check/run.js mcp` (see check/README.md).
// Settings > MCP's actions as VS Code saves them, a connection to the small loopback test server from inside the
// extension host (whose http and https VS Code patches for its proxy), and MCP turned off by VS Code's chat.mcp.access
// setting and by Solder's AllowMcp policy (applied as if read; no registry key is written). Browser sign-in against the
// test server's fake issuer, with VS Code's openExternal stubbed: no browser opens, and the stub answers the callback.
const vscode = require("vscode");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const T = process.env.SOLDER_CHECK_DIR || path.join(require("node:os").tmpdir(), "solder-check");
const LOG = path.join(T, "mcp.log");
const log = (...a) => fs.appendFileSync(LOG, a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n");
const check = (name, ok, detail = "") => log(ok ? "PASS" : "FAIL", name, typeof detail === "string" ? detail : JSON.stringify(detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  fs.writeFileSync(LOG, `=== mcp ${new Date().toISOString()}\n`);
  try { await Promise.race([main(), sleep(120000).then(() => log("!!! timed out"))]); } catch (e) { log("!!! harness", String(e && e.stack || e)); }
  log("=== end");
};

async function main() {
  const ext = vscode.extensions.getExtension("gremnar.solder");
  await ext.activate();
  // The extension's own module instances (see check/README.md), by the path VS Code loaded them from.
  const loaded = Object.keys(require.cache).find((key) => /[\\/]src[\\/]policy\.js$/i.test(key));
  const repo = loaded ? path.dirname(path.dirname(loaded)) : ext.extensionPath;
  const { createMcp } = require(path.join(repo, "src", "mcp-panel.js"));
  const { policy } = require(path.join(repo, "src", "policy.js"));
  const { startServer } = require(path.join(repo, "test", "mcp-server.js"));
  const own = require("node:module").createRequire(path.join(repo, "src", "panel.js"))("vscode");
  const solder = () => vscode.workspace.getConfiguration("solder");
  const server = await startServer();
  const issuing = await startServer({ issuer: {} });
  const mcp = createMcp();
  const view = { mcpForm: null };
  const notes = [];
  const note = (text, kind = "") => notes.push({ text, kind });
  const last = () => notes[notes.length - 1] || {};
  const state = () => mcp.status().servers[0] || {};
  // Solder starts read-only; MCP needs changes on, as a user turns them on.
  await solder().update("readOnly", false, vscode.ConfigurationTarget.Global);
  try {
    check("MCP is on in a trusted local window", mcp.status().off === "", mcp.status().off);

    // ---- Add: the form, then Save writes one server to your user settings
    await mcp.action({ op: "mcpAdd" }, view, note);
    await mcp.action({ op: "mcpSave", name: "Fake", url: server.url, auth: "none" }, view, note);
    const saved = solder().inspect("mcpServers").globalValue || [];
    check("Save adds the server to user settings, with an ID", saved.length === 1 && /^[0-9a-f]{8}$/.test(saved[0].id) && saved[0].url === server.url, saved);
    check("... and closes the form", view.mcpForm === null);
    const id = saved[0]?.id;
    await mcp.action({ op: "mcpAdd" }, view, note);
    await mcp.action({ op: "mcpSave", name: "Bad", url: "https://user:pw@example.invalid/mcp", auth: "none" }, view, note);
    check("a URL with credentials is refused and not saved", last().kind === "bad" && (solder().get("mcpServers") || []).length === 1, last());

    // ---- Connect: plain HTTP on this PC is off until you turn it on
    await mcp.action({ op: "mcpConnect", id }, view, note);
    check("Connect over plain HTTP is refused while it's off, and nothing is sent", last().kind === "bad" && /Plain HTTP is off/.test(last().text) && server.requests.length === 0, last());
    await mcp.action({ op: "mcpLoopback", value: "on" }, view, note);
    await sleep(300);
    await mcp.action({ op: "mcpConnect", id }, view, note);
    check("with it on, Connect reaches the server from inside VS Code's extension host", state().state === "connected" && state().tools === 2, { state: state(), note: last() });
    const listed = mcp.manager.tools({});
    check("mcp_tools lists the connected server", !listed.failed && listed.output.includes("Fake"), listed.output);

    // ---- VS Code's chat.mcp.access turns Solder's MCP off, and the server disconnects
    await vscode.workspace.getConfiguration("chat").update("mcp.access", "none", vscode.ConfigurationTarget.Global);
    await sleep(300);
    check("chat.mcp.access none turns Solder's MCP off and disconnects", /chat\.mcp\.access/.test(mcp.status().off) && state().state === "disconnected", mcp.status());
    await vscode.workspace.getConfiguration("chat").update("mcp.access", undefined, vscode.ConfigurationTarget.Global);
    await sleep(300);

    // ---- AllowMcp 0 turns it off; absent, it's on
    await mcp.action({ op: "mcpConnect", id }, view, note);
    const values = policy.values, vscodeMcp = policy.vscodeMcp;
    policy.apply(new Map([["allowmcp", 0]]), "");
    mcp.reconcile();
    check("AllowMcp 0 turns MCP off and disconnects", /turned off MCP in Solder/.test(mcp.status().off) && state().state === "disconnected", mcp.status());
    policy.apply(new Map(), "");
    policy.values = values;
    policy.vscodeMcp = vscodeMcp;
    mcp.reconcile();
    check("... and with it absent, MCP is on again", mcp.status().off === "", mcp.status().off);

    // ---- Forget asks first, then removes the server
    const ask = own.window.showWarningMessage;
    own.window.showWarningMessage = async () => "Forget";
    try { await mcp.action({ op: "mcpForget", id }, view, note); } finally { own.window.showWarningMessage = ask; }
    check("Forget removes the server from user settings", (solder().get("mcpServers") || []).length === 0);

    // ---- Sign in with browser: saved with its issuer, then Connect registers, signs in through the stubbed opener and connects
    await mcp.action({ op: "mcpAdd" }, view, note);
    await mcp.action({ op: "mcpSave", name: "Signed", url: issuing.url, auth: "oauth", issuer: issuing.issuerUrl, clientId: "", scope: "" }, view, note);
    const signed = (solder().get("mcpServers") || [])[0] || {};
    check("Sign in with browser saves its issuer and blank client ID, contacting nothing", signed.auth === "oauth" && signed.issuer === issuing.issuerUrl
      && signed.clientId === "" && issuing.requests.length === 0 && issuing.issuer.registrations.length === 0, signed);
    await mcp.action({ op: "mcpAdd" }, view, note);
    await mcp.action({ op: "mcpSave", name: "Bad", url: issuing.url, auth: "oauth", issuer: "http://id.example.invalid/" }, view, note);
    check("... an issuer that isn't HTTPS is refused", last().kind === "bad" && /HTTPS identity provider/.test(last().text) && (solder().get("mcpServers") || []).length === 1, last());
    const opener = own.env.openExternal;
    let handed = "";
    // As VS Code's opener hands a Uri to the system: its unencoded text, through encodeURI.
    const stub = async (uri) => { handed = encodeURI(uri.toString(true)); http.get(issuing.answer(handed), (res) => res.resume()).on("error", () => {}); return true; };
    own.env.openExternal = stub;
    if (own.env.openExternal !== stub) check("the browser opener can be stubbed (Connect skipped: no browser may open)", false);
    else {
      try { await mcp.action({ op: "mcpConnect", id: signed.id }, view, note); } finally { own.env.openExternal = opener; }
      const registration = ((solder().get("mcpServers") || [])[0] || {}).registration || {};
      check("Connect registers Solder, signs in through VS Code's opener and lists the tools", state().state === "connected" && state().tools === 2
        && registration.clientId === "client-1" && handed.includes(`redirect_uri=http://127.0.0.1:${registration.port}/callback`), { state: state(), note: last(), registration, handed });
      // A client ID this VS Code's Uri would change on its way to the browser: Connect stops before the opener.
      await mcp.action({ op: "mcpEdit", id: signed.id }, view, note);
      await mcp.action({ op: "mcpSave", name: "Signed", url: issuing.url, auth: "oauth", issuer: issuing.issuerUrl, clientId: "AA+BB", scope: "" }, view, note);
      let opened = false;
      own.env.openExternal = async () => { opened = true; return false; };
      try { await mcp.action({ op: "mcpConnect", id: signed.id }, view, note); } finally { own.env.openExternal = opener; }
      check("... a client ID VS Code would change is refused before the browser opens, naming the field", !opened && state().state !== "connected"
        && /change the client ID/.test(last().text || ""), { state: state(), note: last() });
    }
  } finally {
    mcp.dispose();
    await server.close();
    await issuing.close();
    for (const key of ["mcpServers", "mcpAllowLoopback", "readOnly"]) await solder().update(key, undefined, vscode.ConfigurationTarget.Global);
  }
}
