// @ts-check
"use strict";
/**
 * MCP in this window (plan C1, C2): the HTTP transport and the manager, the servers you saved (solder.mcpServers in
 * your user settings), a bearer token typed at each Connect (kept in memory, never saved), browser sign-in (its tokens
 * on the session only; the public client ID and callback port of an app it registered saved with the server, bound to
 * what the server connects to), the question at Connect when a server or its issuer is at a public address, and what
 * Settings > MCP shows. A connected server serves every eligible chat in the
 * window, until you disconnect it, change what it connects to, MCP is turned off, or the server rejects its session
 * (then Settings offers Reconnect). A Connect is bound to the server it started with: a change to that server, the
 * addresses, plain HTTP or the off switches cancels it, and so does Cancel.
 *
 * MCP is on in a trusted local Windows window with changes on, unless your organization turns it off: Solder's own
 * AllowMcp policy, or VS Code's policies that turn MCP off or restrict its servers (VS Code's chat.mcp.access setting
 * too). Nothing needed to reach a server depends on Group Policy.
 */
const vscode = require("vscode");
const crypto = require("node:crypto");
const { createManager, identityOf } = require("./mcp.js");
const { createHttpTransport, lookupAll, bounded, TEXT } = require("./mcp-http.js");
const { TEXT: SIGN_IN } = require("./mcp-oauth.js");
const where = require("./mcp-address.js");
const { config: solderSettings, policy, readOnly } = require("./config.js");

const ID = /^[0-9a-f]{8}$/;
/** As in Alloy. */
const MAX_SERVERS = 32;
/** How long a Connect's own address check may take (the manager's Connect then has its own 45 seconds). */
const CHECK_MS = 45_000;
// VS Code's own MCP policies are read at every policy read, from the first (this loads before activation reads it).
policy.readsVscode = true;

/** What a registration is bound to: the server's identity (what it connects to and how it signs in). @param {any} server */
const bindingOf = (server) => crypto.createHash("sha256").update(identityOf({ ...server, transport: "http" })).digest("hex");

/**
 * The servers saved, as far as they read: an ID, a name, a URL and how it signs in; for browser sign-in its issuer,
 * client ID and scopes, and the app a Connect registered (its client ID and callback port) when there is one.
 * @returns {{id: string, name: string, url: string, auth: string, issuer?: string, clientId?: string, scope?: string, registration?: {port: number, clientId: string}}[]}
 */
function servers() {
  const saved = solderSettings().get("mcpServers", []);
  const text = (/** @type {unknown} */ value) => typeof value === "string" ? value : "";
  return (Array.isArray(saved) ? saved : []).filter((s) => s && typeof s === "object" && typeof s.id === "string" && ID.test(s.id)
    && typeof s.name === "string" && typeof s.url === "string" && ["none", "bearer", "oauth"].includes(s.auth))
    .slice(0, MAX_SERVERS).map((s) => {
      const server = { id: s.id, name: s.name, url: s.url, auth: s.auth };
      if (s.auth !== "oauth") return server;
      const signIn = { ...server, issuer: text(s.issuer), clientId: text(s.clientId), scope: text(s.scope) };
      // A client ID entered needs no registration: one left beside it is ignored.
      if (s.registration === undefined || signIn.clientId) return signIn;
      const r = s.registration;
      const valid = !!r && typeof r === "object" && Number.isInteger(r.port) && r.port >= 1024 && r.port <= 65535 && typeof r.clientId === "string"
        && /^[!-~]{0,512}$/.test(r.clientId) && r.binding === bindingOf(signIn);
      // One that doesn't read, or isn't this server's as it is now, counts as unconfirmed: never registered twice.
      return { ...signIn, registration: valid ? { port: r.port, clientId: r.clientId } : { port: 0, clientId: "" } };
    });
}

/** Change a server's saved registration, if the server is still the one sign-in started with. @param {any} profile @param {(entry: any) => any} change */
async function saveRegistration(profile, change) {
  const config = solderSettings();
  const saved = config.get("mcpServers", []);
  const list = Array.isArray(saved) ? saved : [];
  const at = list.findIndex((s) => s?.id === profile.id);
  const now = servers().find((s) => s.id === profile.id);
  if (at < 0 || !now || bindingOf(now) !== bindingOf(profile)) throw new Error("The server changed.");
  const entry = change(list[at]);
  await config.update("mcpServers", list.map((s, i) => (i === at ? entry : s)), vscode.ConfigurationTarget.Global);
}

/** Browser sign-in's part in the window: the system browser, and the registration saved before and after its request. */
const signIn = {
  open: (/** @type {string} */ url) => vscode.env.openExternal(vscode.Uri.parse(url, true)),
  /** The address as VS Code's opener hands it to the system: the Uri's unencoded text, through encodeURI. @param {string} url */
  handed: (url) => encodeURI(vscode.Uri.parse(url, true).toString(true)),
  mark: (/** @type {any} */ profile, /** @type {number} */ port) => saveRegistration(profile, (entry) => {
    if (entry.auth !== "oauth" || entry.clientId || entry.registration !== undefined) throw new Error("The server changed.");
    return { ...entry, registration: { port, clientId: "", binding: bindingOf(profile) } };
  }),
  settle: (/** @type {any} */ profile, /** @type {number} */ port, /** @type {string | null} */ clientId) => saveRegistration(profile, (entry) => {
    const r = entry.registration;
    if (!r || r.port !== port || r.clientId !== "" || r.binding !== bindingOf(profile)) throw new Error("The server changed.");
    const { registration: _intent, ...rest } = entry;
    return clientId === null ? rest : { ...rest, registration: { ...r, clientId } };
  }),
};

/** What the transport reads at every request: the Allowed public addresses and plain HTTP on this PC. */
function network() {
  const config = solderSettings();
  return { allowedPublic: String(config.get("mcpAllowedPublicAddresses", "") || ""), allowLoopback: config.get("mcpAllowLoopback", false) === true };
}

/** Why MCP is off in this window, or "". */
function offReason() {
  if (process.platform !== "win32") return "MCP needs Windows.";
  if (vscode.env.remoteName) return "MCP is off in a remote window.";
  if (vscode.workspace.isTrusted !== true) return "MCP needs a trusted workspace.";
  if (policy.error) return "Your organization's settings for Solder couldn't be read, so MCP is off.";
  if (policy.values.get("allowMcp") === 0) return "Your organization turned off MCP in Solder.";
  if (policy.vscodeMcp === "off") return "Your organization turned off MCP in VS Code, so Solder's MCP is off too.";
  if (policy.vscodeMcp === "restricted") return "Your organization restricts MCP servers in VS Code, so Solder's MCP is off.";
  if (policy.vscodeMcp === "unreadable") return "VS Code's MCP policy couldn't be read, so Solder's MCP is off.";
  const chat = vscode.workspace.getConfiguration("chat");
  if (["none", "registry"].includes(String(chat.get("mcp.access", "all"))) || chat.get("mcp.enabled", true) === false) {
    return "MCP is off in VS Code's settings (chat.mcp.access), so Solder's MCP is off too.";
  }
  if (readOnly()) return "Solder is read-only. Turn on changes to use MCP.";
  return "";
}

/**
 * The window's MCP. changed() is called whenever what Settings > MCP shows changes.
 * @param {{changed?: () => void}} [options]
 */
function createMcp({ changed = () => {} } = {}) {
  /** @type {Map<string, string>} the token typed at Connect, by server */
  const tokens = new Map();
  /**
   * Each Connect under way, from the click to its end: the identity it started with, and its stop (Cancel, or a change
   * that cancels it). The manager knows connected servers. @type {Map<string, {identity: string, stop: AbortController}>}
   */
  const pending = new Map();
  const http = createHttpTransport({ settings: network, token: (id) => tokens.get(id), signIn });
  /** Whether the server (and its issuer) can be reached as plain HTTP is set now. @param {any} server */
  const usable = (server) => {
    try { for (const url of [server.url, ...(server.auth === "oauth" ? [server.issuer] : [])]) where.checkUrl(url, { allowHttp: network().allowLoopback }); return true; }
    catch { return false; }
  };
  const identity = (/** @type {any} */ server) => identityOf({ ...server, transport: "http" });
  let revision = 1;
  const manager = createManager({
    transports: new Map([["http", http]]),
    profiles: { list: () => servers().map((s) => ({ ...s, transport: "http" })) },
    // Not read here: readAt is always now, so the manager's 30 and 60 s checks pass. The window reads the policy at
    // start, every 30 minutes and when Settings opens, and a change it sees bumps the revision (reconcile).
    policy: {
      get revision() { return revision; },
      get readAt() { return Date.now(); },
      permits: (/** @type {any} */ profile) => !offReason() && usable(profile),
      refresh: async () => {},
    },
  });

  /** Disconnect, or cancel a Connect under way. @param {string} id */
  function disconnect(id) {
    pending.get(id)?.stop.abort();
    pending.delete(id); // the next Connect isn't held up by this one's unwinding
    manager.disconnect(id);
    tokens.delete(id);
  }

  /** The servers connected or connecting, and what each connected (or is connecting) to. */
  const held = () => [...[...pending].map(([server, p]) => ({ server, identity: p.identity })), ...manager.status()];

  /** After a change to the servers, the policy or the settings: servers no longer allowed, or changed, disconnect. */
  function reconcile() {
    revision++;
    const off = offReason();
    const now = new Map(servers().map((s) => [s.id, s]));
    for (const was of held()) {
      const is = now.get(was.server);
      if (off || !is || identity(is) !== was.identity || !usable(is)) disconnect(was.server);
    }
    manager.revalidate();
    changed();
  }

  let addresses = where.listOrNone(network().allowedPublic);
  const watch = vscode.workspace.onDidChangeConfiguration((event) => {
    // An Allowed public address removed or changed disconnects HTTP servers, as Alloy's Allowed subnets do; one only
    // added (Connect's question adds one) changes nothing. Plain HTTP turned off disconnects its servers (reconcile).
    if (event.affectsConfiguration("solder.mcpAllowedPublicAddresses")) {
      const before = addresses;
      addresses = where.listOrNone(network().allowedPublic);
      if (!before.every((b) => addresses.some((a) => a.version === b.version && a.start === b.start && a.prefix === b.prefix))) {
        for (const { server } of held()) disconnect(server);
      }
    }
    if (["solder.mcpServers", "solder.mcpAllowedPublicAddresses", "solder.mcpAllowLoopback", "solder.readOnly", "chat.mcp"].some((key) => event.affectsConfiguration(key))) reconcile();
  });

  /**
   * Connect: reserved at the click, then plain HTTP checked against the setting, a public address of the server or
   * its issuer allowed (the question, saved to the list), the token asked for, and the manager's connect (with
   * browser sign-in, the browser's part too) and tool list. After every wait it goes on only for the server it started
   * with, MCP still on and not cancelled; the manager checks again before each request.
   * @param {string} id @param {(text: string, kind?: "ok" | "bad" | "") => void} note
   */
  async function connect(id, note) {
    const off = offReason();
    if (off) return note(off, "bad");
    const server = servers().find((s) => s.id === id);
    if (!server || pending.has(id)) return;
    const stop = new AbortController();
    const started = identity(server);
    pending.set(id, { identity: started, stop });
    changed();
    const current = () => {
      const now = servers().find((s) => s.id === id);
      return !stop.signal.aborted && !offReason() && !!now && identity(now) === started;
    };
    const cancelled = () => note("Connect cancelled.");
    let ok = false;
    try {
      // The server's host, and for browser sign-in its issuer's: every request sign-in makes is to one of the two.
      const targets = [server.url, ...(server.auth === "oauth" ? [server.issuer] : [])].map((url) => where.checkUrl(url, { allowHttp: network().allowLoopback }));
      const deadline = Date.now() + CHECK_MS;
      /** @type {string[]} */
      const blocked = [];
      for (const target of targets.filter((t) => !t.loopback)) {
        try { await bounded(where.resolve(target, where.listOrNone(network().allowedPublic), lookupAll), stop.signal, deadline); }
        catch (error) {
          const more = /** @type {any} */ (error).blocked;
          if (!more) throw error;
          blocked.push(...more.filter((/** @type {string} */ a) => !blocked.includes(a)));
        }
        if (!current()) return cancelled();
      }
      if (blocked.length) {
        const allow = "Allow and connect";
        const who = server.auth === "oauth" ? `${server.name} or its identity provider` : server.name;
        const pick = await vscode.window.showWarningMessage(`${who} is at a public address: ${blocked.join(", ")}. Allow Solder to connect to it?`,
          { modal: true, detail: "It's added to Allowed public addresses in Settings > MCP, where you can remove it. Internal addresses need no entry." }, allow);
        if (pick !== allow) return;
        if (!current()) return cancelled();
        const next = [network().allowedPublic.trim(), ...blocked.map(where.entryFor)].filter(Boolean).join("\n");
        where.parseList(next);
        await solderSettings().update("mcpAllowedPublicAddresses", next, vscode.ConfigurationTarget.Global);
      }
      if (server.auth === "bearer") {
        if (!current()) return cancelled();
        // Cancel (or a change that cancels this Connect) closes the box.
        const box = new vscode.CancellationTokenSource();
        const close = () => box.cancel();
        stop.signal.addEventListener("abort", close, { once: true });
        let token;
        try {
          token = await vscode.window.showInputBox({ title: `Connect ${server.name}`, password: true, ignoreFocusOut: true,
            prompt: "The bearer token for this MCP server. Solder keeps it in memory until you disconnect or close the window, and never saves it." }, box.token);
        } finally { stop.signal.removeEventListener("abort", close); box.dispose(); }
        if (!current()) return cancelled();
        if (!token?.trim()) return;
        tokens.set(id, token.trim());
      }
      if (!current()) return cancelled();
      const result = await manager.connect(id, { signal: stop.signal });
      ok = result === "connected";
      if (ok) note(`Connected to ${server.name}.`, "ok");
      else if (result === "stopped" || stop.signal.aborted) cancelled();
      else if (result === "busy") note("Another MCP operation is still running. Try again when it finishes.", "bad");
      else note(http.problems.get(id) || (result === "sign-in" ? SIGN_IN.auth : "MCP couldn't connect. Check the server and its settings."), "bad");
    } catch (error) {
      if (stop.signal.aborted) return cancelled();
      http.problems.set(id, /** @type {Error} */ (error).message);
      note(/** @type {Error} */ (error).message, "bad");
    } finally {
      if (pending.get(id)?.stop === stop) pending.delete(id);
      if (!ok && !pending.has(id)) tokens.delete(id); // not a token a newer Connect of this server typed
      changed();
    }
  }

  return {
    manager,
    reconcile,

    /** What Settings > MCP shows: the tool list each server's session accepted, the one the model sees. */
    status() {
      const sessions = new Map(manager.status().map((s) => [s.server, s]));
      return {
        off: offReason(),
        servers: servers().map((s) => {
          const session = sessions.get(s.id);
          // A session that stopped serving (the server rejected it, or its tools changed) waits for Reconnect.
          const state = pending.has(s.id) ? "connecting" : session?.serving ? "connected" : session ? "lost" : "disconnected";
          const names = state === "connected" ? session?.tools ?? [] : [];
          return { id: s.id, name: s.name, url: s.url, auth: s.auth, tools: names.length, names, omitted: state === "connected" ? session?.omitted ?? 0 : 0,
            state, problem: http.problems.get(s.id) || (state === "lost" ? TEXT.changed : "") };
        }),
        ...network(),
      };
    },

    /**
     * A Settings > MCP action. view.mcpForm is the Add or Edit form while it's open.
     * @param {any} message @param {any} view @param {(text: string, kind?: "ok" | "bad" | "") => void} note
     */
    async action(message, view, note) {
      // Only text, as the webview typed it: anything else counts as empty.
      const field = (/** @type {string} */ key) => typeof message?.[key] === "string" ? message[key] : "";
      const config = solderSettings();
      const id = field("id");
      const saved = solderSettings().get("mcpServers", []);
      const list = Array.isArray(saved) ? saved : [];
      const server = servers().find((s) => s.id === id);
      switch (String(message.op || "")) {
        case "mcpAdd": view.mcpForm = { id: "", name: "", url: "", auth: "none", issuer: "", clientId: "", scope: "" }; return;
        case "mcpEdit":
          if (server) view.mcpForm = { id: server.id, name: server.name, url: server.url, auth: server.auth, issuer: server.issuer ?? "", clientId: server.clientId ?? "", scope: server.scope ?? "" };
          return;
        case "mcpCancel": view.mcpForm = null; return;
        case "mcpSave": {
          if (!view.mcpForm) return;
          const checked = where.checkServer(message);
          if ("problem" in checked) return note(checked.problem, "bad");
          const editing = view.mcpForm.id && list.some((s) => s?.id === view.mcpForm.id) ? view.mcpForm.id : "";
          if (!editing && list.length >= MAX_SERVERS) return note(`Solder supports up to ${MAX_SERVERS} MCP servers.`, "bad");
          let newId = editing;
          while (!newId || (!editing && list.some((s) => s?.id === newId))) newId = crypto.randomBytes(4).toString("hex");
          /** @type {Record<string, any>} */
          const entry = { id: newId, ...checked };
          // A saved app registration stays while the server's identity does (a rename keeps it), as in Alloy.
          const before = editing ? list.find((s) => s?.id === editing) : undefined;
          const was = servers().find((s) => s.id === editing);
          if (was && before?.registration !== undefined && identity(was) === identity(entry)) entry.registration = before.registration;
          if (editing) disconnect(editing);
          await config.update("mcpServers", editing ? list.map((s) => (s?.id === editing ? entry : s)) : [...list, entry], vscode.ConfigurationTarget.Global);
          view.mcpForm = null;
          return note(editing ? "Server saved." : "Server added. Connect it to use its tools.", "ok");
        }
        case "mcpForget": {
          if (!server) return;
          const pick = await vscode.window.showWarningMessage(`Forget ${server.name}?`, { modal: true, detail: "It's disconnected and removed from Settings." }, "Forget");
          if (pick !== "Forget") return;
          // The list as it is now: a registration another server saved while this asked must stay.
          const now = solderSettings().get("mcpServers", []);
          if (!Array.isArray(now) || !now.some((s) => s?.id === id)) return;
          disconnect(id);
          http.problems.delete(id);
          await config.update("mcpServers", now.filter((s) => s?.id !== id), vscode.ConfigurationTarget.Global);
          return;
        }
        case "mcpConnect": return connect(id, note);
        case "mcpDisconnect": disconnect(id); changed(); return;
        case "mcpAddresses": {
          const text = field("addresses").replace(/\r\n?/g, "\n").trim();
          try { where.parseList(text); } catch (error) { return note(/** @type {Error} */ (error).message, "bad"); }
          await config.update("mcpAllowedPublicAddresses", text, vscode.ConfigurationTarget.Global);
          return note("Allowed public addresses saved.", "ok");
        }
        case "mcpLoopback": await config.update("mcpAllowLoopback", message.value === "on", vscode.ConfigurationTarget.Global); return;
      }
    },

    dispose() {
      watch.dispose();
      manager.dispose();
      tokens.clear();
    },
  };
}

module.exports = { createMcp, offReason };
