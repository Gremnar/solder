// @ts-check
"use strict";
const crypto = require("node:crypto");
const { KnowledgeError } = require("./knowledge.js");

const CANCEL = "The chat, folder or recipient changed before the request.";

/** Preflight may reconcile another window's turns or metadata into the
 * original. Never replace a newer copy with the staged one. @param {any} chat */
function fingerprint(chat) {
  return crypto.createHash("sha256").update(JSON.stringify(chat)).digest("hex");
}

/**
 * Engine.ask checkpoints before policy, compaction and the gateway cooldown.
 * Prepare a personal turn on an isolated copy until transport handoff, so even
 * a concurrent save, title, fork or crash can't retain an unsubmitted note.
 */
class KnowledgeSend {
  /** @param {any} panel @param {any} run @param {any} message @param {any} note */
  constructor(panel, run, message, note) {
    this.panel = panel;
    this.run = run;
    this.original = run.chat;
    this.baseline = fingerprint(run.chat);
    this.chat = structuredClone(run.chat);
    this.chat.notes = [];
    this.handle = message.knowledge;
    this.recipient = note.recipient;
    this.binding = note.binding;
    this.sent = false;
    // An earlier naming reply must not mutate the original during preflight.
    // Resume on dispatch, or after the rejected draft has been recovered.
    /** @type {() => void} */
    this.releaseTitles = () => {};
    this.outcome = new Promise(resolve => { this.releaseTitles = () => resolve(undefined); });
    /** @type {Promise<void> | undefined} */
    this.titleSave = undefined;
    this.prepared = false;
    this.view = panel.view;
    this.generation = panel.noteView;
    this.attachments = panel.attachments.slice();
  }

  /** @param {any} chat */
  async save(chat) {
    if (this.sent) return this.panel.store.save(chat);
    // Allow older saves to settle. Only the original, unmodified conversation
    // is eligible for normal metadata reconciliation before handoff.
    if (this.prepared) return;
    this.prepared = true;
    await this.panel.store.saving.get(chat.id);
    if (!this.panel.store.currentOnDisk(chat.id)) throw new KnowledgeError(CANCEL);
    if (this.original.messages.length) await this.panel.store.save(this.original);
    this.check();
  }

  check() {
    const { panel, chat, original, run } = this;
    const current = this.sent ? chat : original;
    panel.knowledge.gate();
    if (panel.runs.get(chat.id) !== run || !panel.store.currentOnDisk(chat.id) ||
        panel.knowledgeRecipient(current) !== this.recipient || panel.knowledgeRecipient(chat) !== this.recipient ||
        !panel.knowledge.choices(current).some((/** @type {any} */ s) => s.binding === this.binding))
      throw new KnowledgeError(CANCEL);
    if (!this.sent) {
      if (panel.chat !== original || panel.view !== this.view || panel.noteView !== this.generation || original.batchOwner ||
          fingerprint(original) !== this.baseline ||
          panel.attachments.length !== this.attachments.length ||
          this.attachments.some((/** @type {any} */ a, /** @type {number} */ i) => panel.attachments[i] !== a))
        throw new KnowledgeError(CANCEL);
      panel.knowledge.forSend(chat.id, this.handle, true);
    }
  }

  /** The transport has accepted the body. From here normal chat history applies. */
  dispatched() {
    if (this.sent) return;
    this.sent = true;
    const { panel, chat, run } = this;
    run.chat = chat;
    if (run.visual) run.visual.chat = chat;
    panel.chat = chat;
    panel.knowledge.pending.delete(chat.id);
    panel.attachments = [];
    panel._itemsGen++;
    this.dispatchSave = panel.store.save(chat);
    this.dispatchSave.catch(() => {}); // Engine also checkpoints every result or error.
    this.releaseTitles();
    panel.noteResult(chat.id, this.handle, true);
    panel.post();
  }

  /** Stop leaves the save running. A failed checkpoint must not unblock a
   * retry. @param {AbortSignal} [signal] */
  async beforeRetry(signal) {
    if (!this.dispatchSave) return;
    signal?.throwIfAborted();
    // Naming may have queued a checkpoint for this same admitted turn
    // during the handoff. Leave all other writes to the normal disk guard.
    const save = this.dispatchSave.then(() => this.titleSave);
    if (!signal) return save;
    await new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      save.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }

  /** @param {any} client @param {any} request */
  async reply(client, request) {
    const { model, endpoint, assist } = JSON.parse(this.recipient);
    const main = !request.sideRequest;
    if (this.sent) await this.panel.store.saving.get(this.chat.id);
    const beforeAttempt = () => {
      request.signal?.throwIfAborted();
      this.check();
      if (client.endpoint !== endpoint || (main && (request.model !== model || !!request.assist !== assist)))
        throw new KnowledgeError(CANCEL);
    };
    beforeAttempt();
    const result = await client.reply({ ...request, beforeAttempt,
      ...(main && !this.sent ? { onDispatch: () => { request.onDispatch?.(); this.dispatched(); }, beforeRetry: () => this.beforeRetry(request.signal) } : {}) });
    if (main && !this.sent) throw new KnowledgeError(CANCEL);
    return result;
  }
}

module.exports = { KnowledgeSend };
