// @ts-check
"use strict";
/**
 * MCP's manager (plan B1, B3.6, B3.10): a registry of transports. The panel registers HTTP (src/mcp-panel.js); with
 * none, nothing is offered, read or created and no wrapper is dispatched; tests use a fake under test/. It keeps each
 * connected server's session and tool list, the approvals waiting (tickets: private, single-use, at most 64, an hour
 * each) and the window's one network slot, and runs an approved call through mcp-flow's state machine.
 *
 * No vscode here: tested under plain node.
 */

/*
 * ---------------------------------------------------------------- the interface as built (plan B3.10)
 * What stage 1b and stage 2 can rely on. Nothing here is offered until a transport is registered.
 *
 * createManager({transports, profiles, policy, clock, random, timers}):
 *   transports  Map of transport name -> Transport (below). Empty in stage 1: capable() is false, offered() is 0,
 *               prepare() refuses with MCP.unavailable and connect() is false.
 *   profiles    {list(): profile[], onChange?(listener)}. A profile is a plain object with id and transport; its
 *               identity (identityOf) is id, transport, url, auth, issuer, clientId, scope and generation. Name, history
 *               and a saved registration are left out, so updating them changes nothing.
 *   policy      {revision: number, readAt: number, permits(profile): boolean, refresh(): Promise<void>, onChange?(listener)}.
 *               A card holds its revision; a call needs the same revision and a read no older than 60 s (read again
 *               first when older than 30 s). The window's policy reports every read as now, so these never read again.
 *   clock, random(bytes), timers {set, clear}: injectable for tests.
 *
 * The manager's methods:
 *   capable(), offered({eligible}) -> 0 | 2, secrets() -> string[] (every connected session's session.secrets).
 *   status() -> [{server, url, auth, identity, serving, tools, omitted}]: each server with a session, the profile it
 *     connected with, whether it still serves, and the tool list it accepted (the one mcp_tools gives).
 *   connect(server, {signal}) -> "connected", or why not: "unavailable" (not listed or permitted), "busy" (the slot is
 *     held), "stopped" (cancelled, or the profile changed), "sign-in" (the transport says sign-in failed) or "failed".
 *     Holds the window's one network slot, which names its server. Before each
 *     request the profile must still be listed and permitted with the identity it started with. It closes the
 *     session on any failure after it opened: a failed list, a stop, or a profile whose identity changed during the
 *     connect. It closes a session it replaces, then revalidate()s. A list JSON can't write is kept, but gets no card.
 *   disconnect(server): retires that server's tickets (changed), cancels a Connect pending for it (the slot is free at
 *     once), closes the session.
 *   revalidate() -> count: retires every waiting or approved ticket whose policy revision, profile identity, session
 *     instance and generation, or tool list changed. A waiting decision resolves {choice: "withdrawn", reason: "changed"}
 *     at once. Runs from connect, from decide, and from policy.onChange and profiles.onChange when given.
 *   tools(args): mcp_tools' answer, as Alloy gives it: the connected servers, a search of their tools, or one schema.
 *   prepare({chatId, callId, decoded, conditions}) -> {ticketId, card, decision, token} | {refusal}.
 *     decoded is mcp-json's decodeWrapper result; conditions are the engine's half of the guard. The ticket binds the
 *     entry, the session instance, the profile identity, the session generation, the policy revision and the catalogue
 *     fingerprint ("" is refused). token is a frozen object that execute requires.
 *   decide(ticketId, "run" | "skip", {cardId, chatOnScreen: true}) -> boolean. Only the card's own ID, on screen,
 *     before the hour is up, while stillBound.
 *   withdraw({chatId} | {server} | "all", reason) -> count.
 *   execute(ticketId, {token, signal, conditions, saveMarker}) -> {state, reason?, kind?, content?, marked, attemptKey}.
 *     It never throws. A foreign token gets unsent "changed" with attemptKey "", and the ticket is left alone.
 *   dispose(), counts().
 *
 * Transport (stage 2 provides HTTP; test/mcp-fake.js is the reference):
 *   connect(profile, op) -> session. The session carries generation (compared by identity, so a reconnect is a new
 *     session even with the same number; a transport changes it when the server rejects the session) and secrets
 *     (string[]: a call or a result that holds one is withheld). A tool list that changes at a call's relist drops the
 *     session too: it's closed and stays, not serving, until Reconnect or Disconnect.
 *   list(session, op) -> {tools: [{name, ...}]}. Tools with an invalid name are left out; at most 1,024.
 *   call(session, tool, body, callOp) -> {kind: "result", isError: boolean, text: string} | {kind: "rpc-error"}.
 *     body is the exact canonical text the card showed. callOp has signal, deadline and sendGuard() (G2), plus
 *     finalGuard() (G3) and handedOff(). handedOff() runs G3 itself and throws Unsent, before it marks the handoff.
 *     The transport calls handedOff() synchronously just before the first byte goes out. A throw before it is
 *     unsent; a throw after it, or an answer without it, is possibly sent.
 *   close(session): may throw; the session counts as closed either way.
 *   op (connect and list) has signal, deadline and sendGuard(). A transport may move op.deadline on (browser sign-in
 *     gives the browser its own time). An error with signIn: true is a sign-in failure. A list at a call's relist may
 *     throw Unsent("renewed") (the sign-in was renewed: this call isn't sent and the server's other approvals are
 *     withdrawn) or Unsent("signInExpired").
 *
 * The engine's side (host.mcp, built by the panel's mcpHooks): secrets, tools, prepare, execute and withdraw as above.
 *   context(chat) is store.approvedContextOf: every message hashed, the task marker's MCP record without the attempts
 *     in state sending or unsent.
 *   atContext(chat, hash) checks memory and the file.
 *   saveExpecting(chat, expected) -> {contextHash}: rechecks memory and file under the lock, and the hash describes
 *     the snapshot written. Throws ContextChanged. The engine compares that hash with the approved one and never adopts
 *     a different one.
 *   Recovery after a restart is mcp-flow's recoverMcpCall. An unreadable record is "possibly": not retried, MCP closed
 *     for the task.
 *
 * How the HTTP stage meets it (src/mcp-panel.js), lean as decided: profiles.list() reads the user settings as they are
 * now; IDs are random, so not reused after Forget and Add. Every change the window sees (settings, policy) bumps the
 * revision and calls revalidate(), disconnecting servers no longer allowed or changed and cancelling a Connect under
 * way for them. readAt is the moment it's asked (no separate fresh read): the policy reaches an open window at the
 * window's own reads (at start, every 30 minutes, and when Settings opens). Disconnect, Cancel and Forget call
 * disconnect(server). Settings shows status().
 */
const crypto = require("node:crypto");
const { MCP } = require("./prompt.js");
const flow = require("./mcp-flow.js");

const MAX_TICKETS = 64;
const TICKET_MS = 60 * 60 * 1000;
/** The policy is read again before a call when older than this, and must be no older than POLICY_MAX_MS at each guard. */
const POLICY_STALE_MS = 30 * 1000;
const POLICY_MAX_MS = 60 * 1000;
const MAX_TOOLS = 1024;
const TOOL_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/** No policy at all: nothing permitted. */
const NO_POLICY = Object.freeze({ revision: 0, readAt: 0, permits: () => false, refresh: async () => {} });

/**
 * A connected server, as Connect left it: the profile's identity when it connected (frozen), the session instance and
 * its generation then, and its tool list.
 * @typedef {{server: string, identity: string, profile: Readonly<any>, transport: any, session: any, generation: unknown,
 *   catalogue: {tools: Map<string, any>, fingerprint: string, omitted: number}, lost?: boolean}} Entry
 */

/**
 * @typedef {{id: string, cardId: string, chatId: string, callId: string, server: string, tool: string, key: string,
 *   body: string, display: string, policyRevision: number, entry: Entry, session: any, identity: string, sessionGeneration: unknown, token: object,
 *   catalogue: string, expiresAt: number, state: "waiting" | "approved" | "running", withdrawn: string,
 *   resolve: (decision: {choice: string, reason?: string}) => void, timer: any, controller: AbortController | null}} Ticket
 */

/**
 * The fields that make a profile's identity (plan B4.3 and B3.5): what it connects to, how it signs in and its shared
 * generation. Name and history aren't part of it, so another window updating history changes nothing. "" when it
 * can't be told (never equal to a real identity). @param {any} profile
 */
function identityOf(profile) {
  if (!profile || typeof profile !== "object") return "";
  try {
    return JSON.stringify(["id", "transport", "url", "auth", "issuer", "clientId", "scope", "generation"].map((key) => profile[key] ?? null));
  } catch { return ""; }
}

/**
 * A tool list as the manager keeps it: tools with a valid name (others left out whole), at most 1,024, a fingerprint
 * of what was listed, and how many were left out here or by the transport. @param {any} listing
 */
function catalogueOf(listing) {
  const tools = new Map();
  const given = Array.isArray(listing?.tools) ? listing.tools : [];
  for (const tool of given) {
    if (tools.size >= MAX_TOOLS) break;
    if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || !TOOL_NAME.test(tool.name) || tools.has(tool.name)) continue;
    tools.set(tool.name, tool);
  }
  const listed = [...tools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // Keys in order at every depth: the same list with its keys in another order is the same list.
  const ordered = (/** @type {any} */ value) => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])])) : value;
  let fingerprint;
  try { fingerprint = crypto.createHash("sha256").update(JSON.stringify(ordered(listed))).digest("hex"); }
  catch { fingerprint = ""; }
  const omitted = (Number.isSafeInteger(listing?.omitted) && listing.omitted > 0 ? listing.omitted : 0) + given.length - tools.size;
  return { tools, fingerprint, omitted };
}

/**
 * @param {{transports?: Map<string, any>, profiles?: {list: () => any[]}, policy?: {revision: number, readAt: number,
 *   permits: (profile: any) => boolean, refresh: () => Promise<void>}, clock?: () => number, random?: (bytes: number) => Buffer,
 *   timers?: {set: (fn: () => void, ms: number) => any, clear: (timer: any) => void}}} [options]
 */
function createManager({ transports = new Map(), profiles = { list: () => [] }, policy = NO_POLICY, clock = Date.now,
  random = (bytes) => crypto.randomBytes(bytes), timers = { set: unrefTimer, clear: clearTimeout } } = {}) {
  /** @type {Map<string, Ticket>} */
  const tickets = new Map();
  /** @type {Map<string, Entry>} */
  const sessions = new Map();
  /**
   * The window's one network slot: who holds it, and how to stop them. A Connect names its server, so Disconnect can
   * cancel it. @type {{controller: AbortController, kind: "connect" | "call", server: string} | null}
   */
  let slot = null;
  let disposed = false;

  const capable = () => !disposed && transports.size > 0;

  /** Saved profiles that use a registered transport and that policy allows. */
  function permitted() {
    if (!capable()) return [];
    let listed;
    try { listed = profiles.list(); } catch { return []; }
    return (Array.isArray(listed) ? listed : []).filter((profile) => {
      if (!profile || typeof profile !== "object" || typeof profile.id !== "string" || !transports.has(profile.transport)) return false;
      try { return policy.permits(profile) === true; } catch { return false; }
    });
  }

  /** A connected server's profile as it's listed and permitted now, or null. @param {string} server */
  const profileNow = (server) => permitted().find((profile) => profile.id === server) ?? null;

  /**
   * Whether a connected server can still serve: its profile listed and permitted now with the identity it connected
   * with, and its session's generation as it was then. @param {Entry} entry
   */
  const serving = (entry) => !entry.lost && !!entry.identity && identityOf(profileNow(entry.server)) === entry.identity && entry.session?.generation === entry.generation;

  /** Close a session; a transport that throws has closed it either way. @param {any} transport @param {any} session */
  function closeQuietly(transport, session) {
    try { transport.close(session); } catch { /* closed either way */ }
  }

  /** Tickets that count toward the limit. */
  const live = () => [...tickets.values()].filter((ticket) => !ticket.withdrawn).length;

  /** @param {Ticket} ticket @param {string} reason */
  function retire(ticket, reason) {
    if (ticket.withdrawn) return;
    ticket.withdrawn = reason;
    timers.clear(ticket.timer);
    if (ticket.state === "waiting") {
      tickets.delete(ticket.id);
      ticket.resolve({ choice: "withdrawn", reason });
    } else if (ticket.state === "running") {
      ticket.controller?.abort(); // never waits for the slot: whoever holds it is stopped
    }
  }

  const manager = {
    capable,

    /** 0, or 2 (mcp_tools and mcp_call) for an eligible chat while a permitted profile exists. @param {{eligible?: boolean}} snapshot */
    offered(snapshot) {
      if (!capable() || snapshot?.eligible !== true) return 0;
      return permitted().length ? 2 : 0;
    },

    /** For Settings: each server with a session, what it connected to, whether it still serves, and its accepted tool list. */
    status() {
      return [...sessions.values()].map((entry) => ({ server: entry.server, url: entry.profile.url, auth: entry.profile.auth, identity: entry.identity, serving: serving(entry),
        tools: [...entry.catalogue.tools.keys()], omitted: entry.catalogue.omitted }));
    },

    /** Known secret values held in this window (tokens, session IDs), for the check before a batch is saved. */
    secrets() {
      return [...sessions.values()].flatMap((entry) => Array.isArray(entry.session?.secrets) ? entry.session.secrets.filter((s) => typeof s === "string" && s) : []);
    },

    /**
     * Connect a permitted server and list its tools, holding the network slot (stage 2's Connect). "connected", or why
     * it couldn't: not permitted, the slot busy, stopped, sign-in or the connection failed.
     * @param {string} server @param {{signal?: AbortSignal}} [options]
     * @returns {Promise<"connected" | "unavailable" | "busy" | "stopped" | "sign-in" | "failed">}
     */
    async connect(server, { signal } = {}) {
      const profile = profileNow(server);
      if (!profile) return "unavailable";
      if (slot) return "busy";
      const identity = identityOf(profile);
      const snapshot = Object.freeze({ ...profile });
      const controller = new AbortController();
      /** @type {{controller: AbortController, kind: "connect", server: string}} */
      const held = { controller, kind: "connect", server };
      slot = held;
      // Before each request: not stopped, and the profile still listed and permitted as it was when Connect began.
      const op = { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, deadline: clock() + 45_000,
        sendGuard() { if (op.signal.aborted || disposed || identityOf(profileNow(server)) !== identity) throw new flow.Unsent("stopped"); } };
      const transport = transports.get(profile.transport);
      /** @type {any} */
      let session = null;
      let opened = false;
      try {
        session = await transport.connect(profile, op);
        opened = true;
        op.sendGuard();
        const catalogue = catalogueOf(await transport.list(session, op));
        op.sendGuard();
        // Connected for the profile that's listed now, not one replaced meanwhile.
        if (!identity || identityOf(profileNow(server)) !== identity) throw new flow.Unsent("changed");
        const old = sessions.get(server);
        sessions.set(server, { server, identity, profile: snapshot, transport, session, generation: session?.generation, catalogue });
        opened = false;
        if (old) closeQuietly(old.transport, old.session); // replaced: closed, and its cards retired below
        manager.revalidate();
        return "connected";
      } catch (error) {
        return op.signal.aborted || error instanceof flow.Unsent ? "stopped" : /** @type {any} */ (error)?.signIn === true ? "sign-in" : "failed";
      }
      finally {
        if (opened) closeQuietly(transport, session); // anything after the session opened that didn't install it
        if (slot === held) slot = null;
      }
    },

    /**
     * Close a server's session: its waiting approvals are withdrawn, a Connect pending for it is cancelled and a call
     * holding the slot is stopped. @param {string} server
     */
    disconnect(server) {
      const entry = sessions.get(server);
      for (const ticket of tickets.values()) if (ticket.server === server) retire(ticket, "changed");
      if (slot?.kind === "connect" && slot.server === server) { slot.controller.abort(); slot = null; }
      if (!entry) return;
      sessions.delete(server);
      closeQuietly(entry.transport, entry.session);
    },

    /**
     * Retire every card and approval whose policy, profile, session or tool list changed since it was made, resolving a
     * waiting decision as withdrawn (changed) at once. Runs on the policy's and the profiles' onChange when they have
     * one, and on Connect and a click; stage 1b calls it on every policy or profile change it sees. A call already
     * running is left to its guard. Returns how many were retired.
     */
    revalidate() {
      let count = 0;
      for (const ticket of [...tickets.values()]) {
        if (ticket.withdrawn || ticket.state === "running" || stillBound(ticket)) continue;
        retire(ticket, "changed");
        count++;
      }
      return count;
    },

    /**
     * mcp_tools, as Alloy answers it: the connected servers, a search of their tools (name and description), or one
     * tool's schema by exact server and name. Local: no network. @param {{server?: string, name?: string, query?: string}} args
     */
    tools(args) {
      if (!capable()) return { output: MCP.unavailable, summary: "MCP · list tools · unavailable", failed: true };
      const label = flow.mcpLabel("mcp_tools", args);
      const answer = (/** @type {string} */ output, failed = false) => ({ output, summary: failed ? `${label} · ${output}` : label, failed });
      const { server, name } = args || {};
      const query = typeof args?.query === "string" ? args.query.toLowerCase().trim() : "";
      let entries = [...sessions.values()].filter(serving);
      if (server) {
        entries = entries.filter((entry) => entry.server === server);
        if (!entries.length) return answer(MCP.list.notConnected, true);
      }
      const room = flow.MAX_OUTPUT_CHARS - 128;
      if (name) {
        const tool = entries[0]?.catalogue.tools.get(name);
        if (!server || query || !tool) return answer(MCP.list.schemaAlone, true);
        let text = JSON.stringify(Object.fromEntries(["name", "description", "inputSchema", "annotations"].filter((key) => Object.hasOwn(tool, key)).map((key) => [key, tool[key]])));
        if (text.length > room) text = JSON.stringify({ name, inputSchema: tool.inputSchema });
        if (text.length > room) return answer(MCP.list.schemaTooLarge, true);
        return answer(`${MCP.list.schema}\n${text}`);
      }
      if (!entries.length) return answer(MCP.list.none);
      if (!server && !query) {
        return answer(`${MCP.list.overview}\n${JSON.stringify(entries.map((entry) => ({ server: entry.server, name: entry.profile.name ?? "",
          tools: entry.catalogue.tools.size, omitted_tools: entry.catalogue.omitted })))}`);
      }
      const omitted = entries.reduce((sum, entry) => sum + entry.catalogue.omitted, 0);
      const lines = [MCP.list.search + (omitted ? MCP.list.omitted(omitted) : "")];
      let size = lines[0].length;
      for (const entry of entries) {
        for (const [toolName, tool] of entry.catalogue.tools) {
          const description = typeof tool.description === "string" ? tool.description : "";
          if (query && !toolName.toLowerCase().includes(query) && !description.toLowerCase().includes(query)) continue;
          const line = JSON.stringify({ server: entry.server, name: toolName, description: description.length > 220 ? description.slice(0, 220) + "…" : description });
          size += 1 + line.length;
          if (size > room) return answer(`${lines.join("\n")}\n${MCP.list.more}`);
          lines.push(line);
        }
      }
      return answer(lines.length > 1 ? lines.join("\n") : `${lines[0]}\n${MCP.list.noMatch}`);
    },

    /**
     * A card for one mcp_call, with no network: the server permitted and connected, the tool in its list, room for
     * another approval and G0 holding. Returns the ticket's ID, the card (a random ID of its own), the decision to
     * wait for and the owner's token, which execute requires (a ticket's ID alone runs nothing), or a refusal.
     * @param {{chatId: string, callId: string, decoded: any, conditions: Record<string, () => unknown>}} request
     * @returns {{ticketId: string, card: {id: string, server: string, name: string, url: string, tool: string, display: string, marks: any[]}, decision: Promise<{choice: string, reason?: string}>, token: object} | {refusal: string}}
     */
    prepare({ chatId, callId, decoded, conditions }) {
      if (!capable()) return { refusal: MCP.unavailable };
      const server = decoded?.args?.server;
      const name = decoded?.args?.name;
      const entry = typeof server === "string" ? sessions.get(server) : undefined;
      const profile = entry && profileNow(server);
      if (!entry || !profile) return { refusal: MCP.unknownTool };
      // Connected for a profile or a session generation that's no longer the one there: nothing is approved on it.
      if (!serving(entry)) return { refusal: MCP.unsent(MCP.reasons.changed) };
      // A list JSON couldn't write has no fingerprint, and two such lists would pass as the same at relist (G2).
      if (!entry.catalogue.fingerprint || !entry.catalogue.tools.has(name)) return { refusal: MCP.unknownTool };
      if (live() >= MAX_TICKETS) return { refusal: MCP.waiting };
      /** @type {Ticket} */
      const ticket = {
        id: random(16).toString("hex"), cardId: random(16).toString("hex"), chatId, callId, server, tool: name, key: decoded.key,
        body: decoded.body, display: decoded.display.text, policyRevision: policy.revision, entry, session: entry.session,
        identity: entry.identity, sessionGeneration: entry.generation, token: Object.freeze({}), catalogue: entry.catalogue.fingerprint,
        expiresAt: clock() + TICKET_MS, state: "waiting", withdrawn: "", resolve: () => {}, timer: null, controller: null,
      };
      const failed = flow.guard("G0", { ...conditions, ...own(ticket) });
      if (failed) return { refusal: MCP.unsent(MCP.reasons[/** @type {keyof typeof MCP.reasons} */ (flow.reasonOf(failed))]) };
      /** @type {Promise<{choice: string, reason?: string}>} */
      const decision = new Promise((resolve) => { ticket.resolve = resolve; });
      ticket.timer = timers.set(() => retire(ticket, "expired"), TICKET_MS);
      tickets.set(ticket.id, ticket);
      return { ticketId: ticket.id, card: { id: ticket.cardId, server, name: String(entry.profile.name ?? ""), url: String(entry.profile.url ?? ""), tool: name,
        display: ticket.display, marks: decoded.display.marks }, decision, token: ticket.token };
    },

    /**
     * Run once or Skip, from that card, in its own chat, on screen. Anything else (a stale card ID, another chat, a
     * chat not on screen, an expired approval) is ignored: false. @param {string} ticketId @param {"run" | "skip"} choice
     * @param {{cardId?: string, chatOnScreen?: boolean}} click
     */
    decide(ticketId, choice, click) {
      const ticket = tickets.get(ticketId);
      if (!ticket || ticket.state !== "waiting" || ticket.withdrawn) return false;
      if (clock() >= ticket.expiresAt) { retire(ticket, "expired"); return false; }
      if (click?.cardId !== ticket.cardId || click?.chatOnScreen !== true) return false;
      if (!stillBound(ticket)) { retire(ticket, "changed"); return false; }
      if (choice !== "run" && choice !== "skip") return false;
      timers.clear(ticket.timer);
      if (choice === "skip") tickets.delete(ticket.id);
      else ticket.state = "approved";
      ticket.resolve({ choice });
      return true;
    },

    /**
     * Withdraw approvals: those of a chat, of a server, or all. A waiting card's decision becomes withdrawn (unsent,
     * with this reason); a call running is stopped. @param {{chatId?: string, server?: string} | "all"} filter @param {string} reason
     */
    withdraw(filter, reason) {
      let count = 0;
      for (const ticket of [...tickets.values()]) {
        if (filter !== "all" && (filter.chatId === undefined || ticket.chatId !== filter.chatId) && (filter.server === undefined || ticket.server !== filter.server)) continue;
        if (ticket.withdrawn) continue;
        retire(ticket, reason);
        count++;
      }
      return count;
    },

    /**
     * Run an approved call (B3.7 steps 3–10) for its owner: the engine, with its guard conditions (run, stop, steer,
     * task, model, gateway, context), its signal and the marker's save. Holds the network slot from G1 to the end of
     * the answer; a busy slot makes the call unsent. Only the owner that prepared the ticket (its token) runs it: anyone
     * else is refused without touching the ticket. Never throws.
     * @param {string} ticketId @param {{token: object, signal: AbortSignal, conditions: Record<string, () => unknown>, saveMarker: () => Promise<void>}} owner
     * @returns {Promise<{state: string, reason?: string, kind?: string, content?: string, marked: boolean, attemptKey: string}>}
     */
    async execute(ticketId, owner) {
      const ticket = tickets.get(ticketId);
      if (!ticket || owner?.token !== ticket.token) return { state: "unsent", reason: "changed", marked: false, attemptKey: "" };
      if (ticket.state !== "approved") return { state: "unsent", reason: "changed", marked: false, attemptKey: ticket.key };
      if (ticket.withdrawn) {
        tickets.delete(ticket.id);
        return { state: "unsent", reason: ticket.withdrawn, marked: false, attemptKey: ticket.key };
      }
      if (slot) {
        tickets.delete(ticket.id);
        return { state: "unsent", reason: "busy", marked: false, attemptKey: ticket.key };
      }
      const controller = new AbortController();
      /** @type {{controller: AbortController, kind: "call", server: string}} */
      const held = { controller, kind: "call", server: ticket.server };
      slot = held;
      ticket.state = "running";
      ticket.controller = controller;
      const entry = sessions.get(ticket.server);
      try {
        if (!entry) return { state: "unsent", reason: "changed", marked: false, attemptKey: ticket.key };
        const signal = AbortSignal.any([owner.signal, controller.signal]);
        const conditions = { ...owner.conditions, ...own(ticket), stop: () => !signal.aborted && owner.conditions.stop?.() === true };
        const outcome = await flow.runCall({
          ticket,
          guard: (phase) => flow.guard(phase, conditions),
          refreshPolicy: async () => { if (clock() - policy.readAt > POLICY_STALE_MS) await policy.refresh(); },
          relist: async (op) => {
            let listing;
            try { listing = await entry.transport.list(entry.session, op); }
            catch (error) {
              // A renewed sign-in may be another principal or other scopes: every other approval for the server goes, as in Alloy.
              if (error instanceof flow.Unsent && error.reason === "renewed") for (const other of tickets.values()) if (other.server === ticket.server && other !== ticket) retire(other, "changed");
              throw error;
            }
            const listed = catalogueOf(listing);
            if (listed.fingerprint === ticket.catalogue && listed.fingerprint === entry.catalogue.fingerprint) return true;
            // The tools changed under a connected server: its session is dropped, as Alloy drops it (Settings: Reconnect).
            entry.lost = true;
            closeQuietly(entry.transport, entry.session);
            return false;
          },
          saveMarker: owner.saveMarker,
          transport: entry.transport,
          session: entry.session,
          signal,
          clock,
          // Every connected session's, and this call's own even if it was closed meanwhile.
          secrets: () => [...manager.secrets(), ...(Array.isArray(entry.session?.secrets) ? entry.session.secrets : [])],
        });
        return { ...outcome, attemptKey: ticket.key };
      } finally {
        if (slot === held) slot = null;
        tickets.delete(ticket.id);
        timers.clear(ticket.timer);
      }
    },

    /** The window closes: every approval withdrawn, a running call stopped, sessions closed. */
    dispose() {
      disposed = true;
      manager.withdraw("all", "stopped");
      slot?.controller.abort();
      for (const server of [...sessions.keys()]) manager.disconnect(server);
    },

    /** For tests and diagnostics: counts only. */
    counts() {
      return { tickets: live(), sessions: sessions.size, busy: !!slot };
    },
  };

  /**
   * The manager's own guard conditions for a ticket: policy (same revision, still permits, read within a minute),
   * profile (listed and permitted now with the identity the session connected with), session (the very entry and
   * session instance the card was made on, its live generation unchanged), ticket (consumed by this flow, not
   * withdrawn), catalogue (same fingerprint) and manager (not disposed). @param {Ticket} ticket
   */
  function own(ticket) {
    return {
      policy: () => policy.revision === ticket.policyRevision && clock() - policy.readAt <= POLICY_MAX_MS && !!profileNow(ticket.server),
      profile: () => !!ticket.identity && ticket.identity === ticket.entry.identity && identityOf(profileNow(ticket.server)) === ticket.identity,
      session: () => {
        const entry = sessions.get(ticket.server);
        return !!entry && !entry.lost && entry === ticket.entry && entry.session === ticket.session && entry.session?.generation === ticket.sessionGeneration;
      },
      ticket: () => ticket.state === "running" && !ticket.withdrawn,
      catalogue: () => !!ticket.catalogue && sessions.get(ticket.server)?.catalogue.fingerprint === ticket.catalogue,
      manager: () => !disposed,
    };
  }

  /**
   * Whether what a card was made on still holds: the policy revision and permission, the profile, the session and the
   * tool list (not the policy's freshness: a card may wait an hour). @param {Ticket} ticket
   */
  function stillBound(ticket) {
    const checks = own(ticket);
    try {
      return policy.revision === ticket.policyRevision && checks.profile() && checks.session() && checks.catalogue() && checks.manager();
    } catch { return false; }
  }

  // A policy or profile store that says when it changed: waiting cards are checked then, not only when clicked.
  for (const source of [policy, profiles]) {
    const onChange = /** @type {any} */ (source)?.onChange;
    if (typeof onChange === "function") {
      try { onChange.call(source, () => { manager.revalidate(); }); } catch { /* checked at the click and by the guard */ }
    }
  }

  return manager;
}

/** A timer that doesn't keep the process (or the extension host) alive. @param {() => void} fn @param {number} ms */
function unrefTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

module.exports = { createManager, catalogueOf, identityOf, MAX_TICKETS, TICKET_MS };
