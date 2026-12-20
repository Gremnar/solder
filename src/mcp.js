// @ts-check
"use strict";
/**
 * MCP stage 1's manager (plan B1, B3.6, B3.10): a registry of transports, empty in stage 1, so nothing is offered,
 * nothing is read or created and no wrapper is dispatched. With a transport (stage 2 registers HTTP; tests use a fake
 * under test/), it keeps each connected server's session and tool list, the approvals waiting (tickets: private,
 * single-use, at most 64, an hour each) and the window's one network slot, and runs an approved call through
 * mcp-flow's state machine.
 *
 * No vscode here: tested under plain node.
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
 * @typedef {{id: string, cardId: string, chatId: string, callId: string, server: string, tool: string, key: string,
 *   body: string, display: string, policyRevision: number, profileGeneration: unknown, sessionGeneration: unknown,
 *   catalogue: string, expiresAt: number, state: "waiting" | "approved" | "running", withdrawn: string,
 *   resolve: (decision: {choice: string, reason?: string}) => void, timer: any, controller: AbortController | null}} Ticket
 */

/**
 * A tool list as the manager keeps it: tools with a valid name (others left out whole), at most 1,024, and a
 * fingerprint of what was listed. @param {any} listing
 */
function catalogueOf(listing) {
  const tools = new Map();
  for (const tool of Array.isArray(listing?.tools) ? listing.tools : []) {
    if (tools.size >= MAX_TOOLS) break;
    if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || !TOOL_NAME.test(tool.name) || tools.has(tool.name)) continue;
    tools.set(tool.name, tool);
  }
  const listed = [...tools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let fingerprint;
  try { fingerprint = crypto.createHash("sha256").update(JSON.stringify(listed)).digest("hex"); }
  catch { fingerprint = ""; }
  return { tools, fingerprint };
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
  /** @type {Map<string, {profile: any, transport: any, session: any, generation: unknown, catalogue: {tools: Map<string, any>, fingerprint: string}}>} */
  const sessions = new Map();
  /** The window's one network slot: who holds it, and how to stop them. @type {{controller: AbortController} | null} */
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

    /** Known secret values held in this window (tokens, session IDs), for the check before a batch is saved. */
    secrets() {
      return [...sessions.values()].flatMap((entry) => Array.isArray(entry.session?.secrets) ? entry.session.secrets.filter((s) => typeof s === "string" && s) : []);
    },

    /**
     * Connect a permitted server and list its tools, holding the network slot (stage 2's Connect). False when it
     * can't: not permitted, the slot busy, or the connection or listing failed. @param {string} server @param {{signal?: AbortSignal}} [options]
     */
    async connect(server, { signal } = {}) {
      const profile = profileNow(server);
      if (!profile || slot) return false;
      const controller = new AbortController();
      const held = { controller };
      slot = held;
      const op = { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, deadline: clock() + 45_000,
        sendGuard() { if (op.signal.aborted || disposed) throw new flow.Unsent("stopped"); } };
      try {
        const transport = transports.get(profile.transport);
        const session = await transport.connect(profile, op);
        op.sendGuard();
        const catalogue = catalogueOf(await transport.list(session, op));
        op.sendGuard();
        sessions.set(server, { profile, transport, session, generation: session?.generation, catalogue });
        return true;
      } catch { return false; }
      finally { if (slot === held) slot = null; }
    },

    /** Close a server's session: its waiting approvals are withdrawn and a call holding the slot is stopped. @param {string} server */
    disconnect(server) {
      const entry = sessions.get(server);
      for (const ticket of tickets.values()) if (ticket.server === server) retire(ticket, "changed");
      if (!entry) return;
      sessions.delete(server);
      try { entry.transport.close(entry.session); } catch { /* closed either way */ }
    },

    /** mcp_tools. Listings are rendered from stage 2 on (plan C1.5); stage 1 has nothing to list. @param {any} _args */
    tools(_args) {
      return { output: MCP.unavailable, summary: "MCP · list tools · unavailable", failed: true };
    },

    /**
     * A card for one mcp_call, with no network: the server permitted and connected, the tool in its list, room for
     * another approval and G0 holding. Returns the ticket's ID, the card (a random ID of its own) and the decision to
     * wait for, or a refusal. @param {{chatId: string, callId: string, decoded: any, conditions: Record<string, () => unknown>}} request
     * @returns {{ticketId: string, card: {id: string, server: string, tool: string, display: string, marks: any[]}, decision: Promise<{choice: string, reason?: string}>} | {refusal: string}}
     */
    prepare({ chatId, callId, decoded, conditions }) {
      if (!capable()) return { refusal: MCP.unavailable };
      const server = decoded?.args?.server;
      const name = decoded?.args?.name;
      const entry = typeof server === "string" ? sessions.get(server) : undefined;
      const profile = entry && profileNow(server);
      if (!entry || !profile || !entry.catalogue.tools.has(name)) return { refusal: MCP.unknownTool };
      if (live() >= MAX_TICKETS) return { refusal: MCP.waiting };
      /** @type {Ticket} */
      const ticket = {
        id: random(16).toString("hex"), cardId: random(16).toString("hex"), chatId, callId, server, tool: name, key: decoded.key,
        body: decoded.body, display: decoded.display.text, policyRevision: policy.revision, profileGeneration: profile.generation,
        sessionGeneration: entry.generation, catalogue: entry.catalogue.fingerprint, expiresAt: clock() + TICKET_MS,
        state: "waiting", withdrawn: "", resolve: () => {}, timer: null, controller: null,
      };
      const failed = flow.guard("G0", { ...conditions, ...own(ticket) });
      if (failed) return { refusal: MCP.unsent(MCP.reasons[/** @type {keyof typeof MCP.reasons} */ (flow.reasonOf(failed))]) };
      /** @type {Promise<{choice: string, reason?: string}>} */
      const decision = new Promise((resolve) => { ticket.resolve = resolve; });
      ticket.timer = timers.set(() => retire(ticket, "expired"), TICKET_MS);
      tickets.set(ticket.id, ticket);
      return { ticketId: ticket.id, card: { id: ticket.cardId, server, tool: name, display: ticket.display, marks: decoded.display.marks }, decision };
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
     * the answer; a busy slot makes the call unsent. Never throws.
     * @param {string} ticketId @param {{signal: AbortSignal, conditions: Record<string, () => unknown>, saveMarker: () => Promise<void>}} owner
     * @returns {Promise<{state: string, reason?: string, kind?: string, content?: string, marked: boolean, attemptKey: string}>}
     */
    async execute(ticketId, owner) {
      const ticket = tickets.get(ticketId);
      if (!ticket || ticket.state !== "approved") return { state: "unsent", reason: "changed", marked: false, attemptKey: ticket?.key ?? "" };
      if (ticket.withdrawn) {
        tickets.delete(ticket.id);
        return { state: "unsent", reason: ticket.withdrawn, marked: false, attemptKey: ticket.key };
      }
      if (slot) {
        tickets.delete(ticket.id);
        return { state: "unsent", reason: "busy", marked: false, attemptKey: ticket.key };
      }
      const controller = new AbortController();
      const held = { controller };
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
            const listed = catalogueOf(await entry.transport.list(entry.session, op));
            return listed.fingerprint === ticket.catalogue && listed.fingerprint === entry.catalogue.fingerprint;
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
   * profile (still listed and permitted, same generation), session (the same one, same generation), ticket (consumed by
   * this flow, not withdrawn), catalogue (same fingerprint) and manager (not disposed). @param {Ticket} ticket
   */
  function own(ticket) {
    return {
      policy: () => policy.revision === ticket.policyRevision && clock() - policy.readAt <= POLICY_MAX_MS && !!profileNow(ticket.server),
      profile: () => profileNow(ticket.server)?.generation === ticket.profileGeneration,
      session: () => { const entry = sessions.get(ticket.server); return !!entry && entry.generation === ticket.sessionGeneration; },
      ticket: () => ticket.state === "running" && !ticket.withdrawn,
      catalogue: () => sessions.get(ticket.server)?.catalogue.fingerprint === ticket.catalogue,
      manager: () => !disposed,
    };
  }

  return manager;
}

/** A timer that doesn't keep the process (or the extension host) alive. @param {() => void} fn @param {number} ms */
function unrefTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

module.exports = { createManager, catalogueOf, MAX_TICKETS, TICKET_MS };
