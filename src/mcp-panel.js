// @ts-check
"use strict";
/**
 * MCP in this window (plan C1, C2): the HTTP transport and the manager, the servers you saved (solder.mcpServers in
 * your user settings), a bearer token typed at each Connect (kept in memory, never saved), the question at Connect when
 * a server is at a public address, and what Settings > MCP shows. A connected server serves every eligible chat in the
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
const { createManager } = require("./mcp.js");
const { createHttpTransport, lookupAll, bounded, TEXT } = require("./mcp-http.js");
const where = require("./mcp-address.js");
const { config: solderSettings, policy, readOnly } = require("./config.js");

const ID = /^[0-9a-f]{8}$/;
/** As in Alloy. */
const MAX_SERVERS = 32;
/** How long a Connect's own address check may take (the manager's Connect then has its own 45 seconds). */
const CHECK_MS = 45_000;
// VS Code's own MCP policies are read at every policy read, from the first (this loads before activation reads it).
policy.readsVscode = true;

/** The servers saved, as far as they read: an ID, a name, a URL and how it signs in. */
function servers() {
  const saved = solderSettings().get("mcpServers", []);
  return (Array.isArray(saved) ? saved : []).filter((s) => s && typeof s === "object" && typeof s.id === "string" && ID.test(s.id)
    && typeof s.name === "string" && typeof s.url === "string" && (s.auth === "none" || s.auth === "bearer"))
    .slice(0, MAX_SERVERS).map((s) => ({ id: s.id, name: s.name, url: s.url, auth: /** @type {"none" | "bearer"} */ (s.auth) }));
}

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
   * Each Connect under way, from the click to its end: what it started with, and its stop (Cancel, or a change that
   * cancels it). The manager knows connected servers. @type {Map<string, {url: string, auth: string, stop: AbortController}>}
   */
  const pending = new Map();
  const http = createHttpTransport({ settings: network, token: (id) => tokens.get(id) });
  const usable = (/** @type {string} */ url) => { try { where.checkUrl(url, { allowHttp: network().allowLoopback }); return true; } catch { return false; } };
  let revision = 1;
  const manager = createManager({
    transports: new Map([["http", http]]),
    profiles: { list: () => servers().map((s) => ({ ...s, transport: "http" })) },
    // Read when asked: the readAt is now. A change the window sees bumps the revision (reconcile).
    policy: {
      get revision() { return revision; },
      get readAt() { return Date.now(); },
      permits: (/** @type {any} */ profile) => !offReason() && usable(profile.url),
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
  const held = () => [...[...pending].map(([server, p]) => ({ server, url: p.url, auth: p.auth })), ...manager.status()];

  /** After a change to the servers, the policy or the settings: servers no longer allowed, or changed, disconnect. */
  function reconcile() {
    revision++;
    const off = offReason();
    const now = new Map(servers().map((s) => [s.id, s]));
    for (const was of held()) {
      const is = now.get(was.server);
      if (off || !is || is.url !== was.url || is.auth !== was.auth || !usable(is.url)) disconnect(was.server);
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
   * Connect: reserved at the click, then plain HTTP checked against the setting, a public address allowed (the
   * question, saved to the list), the token asked for, and the manager's connect and tool list. After every wait it
   * goes on only for the server it started with, MCP still on and not cancelled; the manager checks again before
   * each request. @param {string} id @param {(text: string, kind?: "ok" | "bad" | "") => void} note
   */
  async function connect(id, note) {
    const off = offReason();
    if (off) return note(off, "bad");
    const server = servers().find((s) => s.id === id);
    if (!server || pending.has(id)) return;
    const stop = new AbortController();
    pending.set(id, { url: server.url, auth: server.auth, stop });
    changed();
    const current = () => {
      const now = servers().find((s) => s.id === id);
      return !stop.signal.aborted && !offReason() && now?.url === server.url && now?.auth === server.auth;
    };
    const cancelled = () => note("Connect cancelled.");
    let ok = false;
    try {
      const target = where.checkUrl(server.url, { allowHttp: network().allowLoopback });
      if (!target.loopback) {
        try { await bounded(where.resolve(target, where.listOrNone(network().allowedPublic), lookupAll), stop.signal, Date.now() + CHECK_MS); }
        catch (error) {
          const blocked = /** @type {any} */ (error).blocked;
          if (!blocked) throw error;
          const allow = "Allow and connect";
          const pick = await vscode.window.showWarningMessage(`${server.name} is at a public address: ${blocked.join(", ")}. Allow Solder to connect to it?`,
            { modal: true, detail: "It's added to Allowed public addresses in Settings > MCP, where you can remove it. Internal addresses need no entry." }, allow);
          if (pick !== allow) return;
          if (!current()) return cancelled();
          const next = [network().allowedPublic.trim(), ...blocked.map(where.entryFor)].filter(Boolean).join("\n");
          where.parseList(next);
          await solderSettings().update("mcpAllowedPublicAddresses", next, vscode.ConfigurationTarget.Global);
        }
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
      ok = await manager.connect(id, { signal: stop.signal });
      if (ok) note(`Connected to ${server.name}.`, "ok");
      else if (stop.signal.aborted) cancelled();
      else note(http.problems.get(id) || "MCP couldn't connect. Another MCP request may still be running: try again when it finishes.", "bad");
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
        case "mcpAdd": view.mcpForm = { id: "", name: "", url: "", auth: "none" }; return;
        case "mcpEdit": if (server) view.mcpForm = { ...server }; return;
        case "mcpCancel": view.mcpForm = null; return;
        case "mcpSave": {
          if (!view.mcpForm) return;
          const checked = where.checkServer(message);
          if ("problem" in checked) return note(checked.problem, "bad");
          const editing = view.mcpForm.id && list.some((s) => s?.id === view.mcpForm.id) ? view.mcpForm.id : "";
          if (!editing && list.length >= MAX_SERVERS) return note(`Solder supports up to ${MAX_SERVERS} MCP servers.`, "bad");
          let newId = editing;
          while (!newId || (!editing && list.some((s) => s?.id === newId))) newId = crypto.randomBytes(4).toString("hex");
          const entry = { id: newId, ...checked };
          if (editing && (server?.url !== entry.url || server?.auth !== entry.auth)) disconnect(editing);
          await config.update("mcpServers", editing ? list.map((s) => (s?.id === editing ? entry : s)) : [...list, entry], vscode.ConfigurationTarget.Global);
          view.mcpForm = null;
          return note(editing ? "Server saved." : "Server added. Connect it to use its tools.", "ok");
        }
        case "mcpForget": {
          if (!server) return;
          const pick = await vscode.window.showWarningMessage(`Forget ${server.name}?`, { modal: true, detail: "It's disconnected and removed from Settings." }, "Forget");
          if (pick !== "Forget") return;
          disconnect(id);
          http.problems.delete(id);
          await config.update("mcpServers", list.filter((s) => s?.id !== id), vscode.ConfigurationTarget.Global);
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
