// @ts-check
"use strict";
/**
 * Test-only MCP pieces (plan B3.1): a fake transport whose every wait can be scripted, with a recording writer (what
 * was handed to the "socket", and when, among everything else that happened), and a scripted guard. Nothing here runs
 * on require. The VSIX ships no test files, so none of this can reach a user.
 */

/**
 * A fake transport. `script` decides what each step does; `log` records, in order, every step and every byte handed
 * to the socket ("write"). The call waits in `script.waits` (DNS, TCP, TLS stand-ins), calling sendGuard after each,
 * then runs finalGuard, then handedOff, then writes.
 * @param {{log?: any[], tools?: any[], fingerprint?: () => string, secrets?: string[], waits?: ((op: any) => Promise<void>)[],
 *   writeError?: boolean, answer?: (op: any) => any, list?: (op: any) => any, connect?: (op: any) => any}} [script]
 */
function fakeTransport(script = {}) {
  /** @type {any[]} */
  const log = script.log ?? [];
  let generation = 0;
  return {
    log,
    /** @param {any} profile @param {any} op */
    async connect(profile, op) {
      log.push({ what: "connect", server: profile.id });
      if (script.connect) await script.connect(op);
      return { server: profile.id, generation: ++generation, secrets: script.secrets ?? [] };
    },
    /** @param {any} session @param {any} op */
    async list(session, op) {
      op.sendGuard();
      log.push({ what: "list", server: session.server });
      if (script.list) return await script.list(op);
      return { tools: script.tools ?? [{ name: "lookup", inputSchema: { type: "object" } }], fingerprint: script.fingerprint ? script.fingerprint() : "f1" };
    },
    /** @param {any} session @param {string} tool @param {string} body @param {any} op */
    async call(session, tool, body, op) {
      log.push({ what: "call", server: session.server, tool });
      for (const wait of script.waits ?? []) {
        await wait(op);
        op.sendGuard();
      }
      op.finalGuard();
      op.handedOff();
      log.push({ what: "write", tool, body });
      if (script.writeError) throw new Error("The socket closed.");
      return script.answer ? await script.answer(op) : { kind: "result", isError: false, text: "Found 3 issues." };
    },
    /** @param {any} session */
    close(session) { log.push({ what: "close", server: session.server }); },
  };
}

/** A promise and its resolve, to hold a step until the test lets it go. */
function gate() {
  /** @type {(value?: any) => void} */
  let open = () => {};
  /** @type {(error: any) => void} */
  let fail = () => {};
  const promise = new Promise((resolve, reject) => { open = resolve; fail = reject; });
  return { promise, open, fail };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

module.exports = { fakeTransport, gate, settle };
