// @ts-check
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const vscode = require("vscode");
const { WIDTH, HEIGHT, MAX_FRAMES, STALE, routeKey, readVisual, frameBytes, selected } = require("./visual.js");
const { keepImage, imageUrl } = require("./images.js");
const { CONTEXT } = require("./prompt.js");
const { savedTextHash } = require("./tools.js");

/** Host-owned chrome only. No base URL, resource roots, forms, page scripts or page markup.
 * @param {string} token @param {string} source @param {string} kind */
function visualHtml(token, source, kind) {
  const nonce = crypto.randomBytes(24).toString("hex");
  const script = fs.readFileSync(path.join(__dirname, "../media/visual.js"), "utf8");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
<style>
body{padding:12px;font:var(--vscode-font-size) var(--vscode-font-family);color:var(--vscode-foreground)}
button{font:inherit;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:1px solid var(--vscode-contrastBorder,transparent);padding:5px 10px;margin:0 5px 6px 0}
button:hover{background:var(--vscode-button-hoverBackground)}
:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}
#stage{position:relative;max-width:${WIDTH}px;margin:10px 0}
canvas{display:block;max-width:100%;height:auto;touch-action:none;cursor:crosshair}
#mark{position:absolute;outline:2px solid #1479fa;box-shadow:inset 0 0 0 2px white;pointer-events:none;background:#1479fa24}
#text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:12em;overflow:auto}
</style></head><body>
<strong>Static Preview · ${WIDTH} × ${HEIGHT}</strong>
<p id="status" role="status">Rendering saved source…</p>
<div id="controls" hidden>
<button id="inspect">Inspect with Solder…</button><button id="draft">Add selection to draft</button>
<div>Inspect adds the full image. Selection adds only coordinates or selected text. Describe the changes in chat, then press Send.</div>
<div id="stage"><canvas id="view" tabindex="0" aria-label="Mark an area. Arrows move, Shift and arrows resize, Escape clears." aria-describedby="status" width="${WIDTH}" height="${HEIGHT}"></canvas><div id="mark" hidden></div></div>
<details><summary>Page text · includes hidden text</summary><div tabindex="0" id="text"></div></details>
</div>
<script nonce="${nonce}" data-token="${token}" data-kind="${kind}" data-source="${Buffer.from(source).toString("base64")}">${script}</script></body></html>`;
}

/** Only positive, current membership in the filtered picker. Unknown vision requires a human affirmation.
 * @param {any} owner @param {any} chat */
function destination(owner, chat) {
  const settings = owner.settings();
  const model = settings.modelLocked ? settings.model : chat.model || settings.model;
  const item = owner.models.find((/** @type {any} */ m) => m.id === model);
  if (!model || !item || owner.onAssistModel(chat) || (settings.modelAllowed && !settings.modelAllowed(model)) || item.vision === false)
    throw new Error("Choose a listed Tool model with image input to inspect a preview.");
  const route = routeKey(owner.client().endpoint, model);
  if (item.route !== route) throw new Error("Refresh the model list for this endpoint first.");
  return { model, route, known: item.vision === true };
}

/** A preview may be resent only on its original route. Check again after a gateway cooldown,
 * including inside transport retries. Text-only side requests carry no image.
 * @param {any} owner @param {any} run @param {any} client @param {any} request */
function visualRequest(owner, run, client, request) {
  const main = run.visual && request.visualTurn;
  if (!main && !request.messages.some((/** @type {any} */ m) => Array.isArray(m.content))) return request;
  const beforeSend = () => {
    if (request.signal?.aborted || !vscode.workspace.isTrusted || !run.visualRoute
        || routeKey(client.endpoint, request.model) !== run.visualRoute
        || destination(owner, run.chat).route !== run.visualRoute) throw new Error(STALE);
    if (main) {
      const visual = run.visual;
      visual.checkRun();
      const bytes = visual.verify(visual.frame);
      const latest = request.messages.findLast((/** @type {any} */ m) => m.role === "user");
      if (!Array.isArray(latest?.content) ||
          latest.content.at(-1)?.image_url?.url !== "data:image/png;base64," + bytes.toString("base64")) throw new Error(STALE);
    }
  };
  beforeSend();
  return { ...request, beforeSend };
}

/** Untrusted text shares the ordinary removable paste path. It can neither run slash commands
 * nor grant file access. Keep the name outside the quoted content host-controlled.
 * @param {string} id @param {string} shown @param {string} text */
function selectionChip(id, shown, text) {
  return { id, kind: "paste", visual: true, name: "Preview selection · " + path.basename(shown),
    lines: text.split("\n").length + 1, text: shown + "\n" + text };
}

/** @typedef {{text: string, hash: string}} Source
 * @typedef {{token: string, hash: string, bytes?: Buffer, finish: (bytes?: Buffer) => void}} Frame */
class VisualPreview {
  /** @param {any} owner @param {string} full @param {() => string} nextId @param {number} limit */
  constructor(owner, full, nextId, limit) {
    this.owner = owner;
    this.chat = owner.chat;
    this.full = full;
    this.shown = String(owner.tools.shown(full));
    this.nextId = nextId;
    this.limit = limit;
    this.closed = false;
    this.asking = false;
    /** @type {vscode.WebviewPanel | null} */
    this.panel = null;
    /** @type {Frame | null} */
    this.frame = null;
    /** @type {{frame: Frame, id: string, route: string} | null} */
    this.grant = null;
    /** @type {any} */
    this.running = null;
    this.count = 0;
    this.route = "";
  }

  source() {
    if (this.closed || this.owner.chat !== this.chat || !vscode.workspace.isTrusted || vscode.env.remoteName
        || this.owner.tools.shown(this.full) !== this.shown) throw new Error("Static Preview requires the same chat and a trusted local workspace.");
    if (vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === "file"
        && d.uri.fsPath.toLowerCase() === this.full.toLowerCase())) throw new Error("Save the file before inspecting it.");
    return readVisual(this.full, [...this.owner.tools.roots(), this.owner.tools.scratchPath(this.chat.id)]);
  }

  /** @param {vscode.WebviewPanel} panel @param {Source} source */
  open(panel, source) {
    this.panel = panel;
    this.render(source).catch(warn);
  }

  async reload() {
    if (this.running) return false;
    this.revoke();
    try { await this.render(this.source()); return true; }
    catch (error) { warn(error); return false; }
  }

  /** @param {Source} source @param {AbortSignal} [signal] */
  async render(source, signal) {
    this.frame?.finish();
    this.revoke();
    const token = crypto.randomBytes(24).toString("hex");
    const html = visualHtml(token, source.text, /\.svg$/i.test(this.full) ? "svg" : "html");
    /** @type {Promise<Frame>} */
    const result = new Promise((resolve, reject) => {
      const abort = () => frame.finish();
      const timer = setTimeout(abort, 10000);
      let done = false;
      /** @type {Frame} */
      const frame = { token, hash: source.hash, finish: bytes => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (bytes && !signal?.aborted && this.frame === frame && !this.closed) {
          frame.bytes = bytes;
          resolve(frame);
        } else {
          if (this.frame === frame) this.frame = null;
          reject(new Error("No fresh static image. Check Preview and reload the saved file."));
        }
      } };
      this.frame = frame;
      if (!this.panel || signal?.aborted || this.closed) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      try { this.panel.webview.html = html; } catch { abort(); }
    });
    return result;
  }

  /** @param {any} msg */
  receive(msg) {
    const frame = this.frame;
    if (this.closed || !frame || msg?.token !== frame.token) return;
    if (!frame.bytes) {
      if (msg.type === "failed") frame.finish();
      if (msg.type === "frame") {
        try { frame.finish(frameBytes(msg.url)); } catch { frame.finish(); }
      }
      return;
    }
    if (!this.asking && this.panel?.visible && (msg.type === "draft" || msg.type === "inspect")) {
      this.asking = true;
      this.stage(frame, msg).catch(warn).finally(() => { this.asking = false; });
    }
  }

  /** @param {Frame} frame */
  verify(frame) {
    if (frame !== this.frame || !frame.bytes || this.source().hash !== frame.hash) throw new Error(STALE);
    return frame.bytes;
  }

  /** @param {string} model @param {boolean} known */
  async consent(model, known) {
    const action = known ? "Add to draft" : "I confirm image support";
    return await vscode.window.showWarningMessage(`Inspect ${this.shown} with ${model}?`, {
      modal: true,
      detail: (known ? "" : "The endpoint did not report image support. Confirm only if this model accepts images.\n\n")
        + "Send will share the full static image and up to three new views after Solder changes this file in this turn. Images are stored locally like attachments and may be resent with this chat to this model, at additional cost. Close Static Preview to stop inspection.",
    }, action) === action;
  }

  /** @param {Frame} frame @param {any} msg */
  async stage(frame, msg) {
    const owner = this.owner;
    const selection = selected(msg);
    const inspect = msg.type === "inspect";
    if (!selection && !inspect) return;
    this.verify(frame);
    if (owner.isChatBusy()) throw new Error("Wait for this reply to finish first.");
    const target = inspect ? destination(owner, this.chat) : null;
    if (target && !await this.consent(target.model, target.known)) return;
    await vscode.commands.executeCommand("solder.chat.focus");
    const bytes = this.verify(frame);
    if (owner.isChatBusy() || (target && destination(owner, this.chat).route !== target.route)) throw new Error(STALE);
    const list = owner.attachments;
    if (list.length + Number(inspect) + Number(!!selection) > this.limit) throw new Error("Remove an attachment first.");
    if (target) {
      if (list.some((/** @type {any} */ a) => a.kind === "image")) throw new Error("Remove other images before adding a visual inspection.");
      const image = this.keep(bytes, 1, target.route);
      const id = this.nextId();
      list.push({ id, kind: "image", visual: true, ...image, full: path.join(owner.imagesFolder(), image.file) });
      this.grant = { frame, route: target.route, id };
    }
    if (selection) list.push(selectionChip(this.nextId(), this.shown, selection));
    owner.post();
    owner.focusInput();
  }

  /** @param {Buffer} bytes @param {number} n @param {string} route */
  keep(bytes, n, route) {
    const folder = this.owner.imagesFolder();
    const kept = keepImage(folder, bytes);
    if (imageUrl(folder, kept.file) !== "data:image/png;base64," + bytes.toString("base64")) throw new Error(STALE);
    return { ...kept, name: this.shown + " #" + n, route };
  }

  /** Validate the single-use grant at deliberate Send. @param {any} chip */
  validate(chip) {
    const g = this.grant;
    if (!g || g.id !== chip.id || g.route !== chip.route || destination(this.owner, this.chat).route !== g.route
        || this.running || this.owner.isChatBusy()) throw new Error(STALE);
    this.verify(g.frame);
    this.budget(chip.bytes);
  }

  /** Never force older images out of the existing outbound budget to make room.
   * @param {number} bytes */
  budget(bytes) {
    let total = bytes;
    for (const m of this.chat.messages.slice(this.chat.compaction?.through || 0)) {
      for (const img of m.meta?.images || []) {
        const url = imageUrl(this.owner.imagesFolder(), img.file);
        if (url) total += Math.ceil(url.length * 0.75);
      }
    }
    if (total > 4_800_000) throw new Error("Too many images in this chat for another preview. Start a new chat.");
  }

  /** @param {any} run */
  start(run) {
    if (!this.grant) throw new Error(STALE);
    this.route = this.grant.route;
    this.grant = null;
    this.count = 1;
    this.running = run;
    run.visual = this;
  }

  checkRun() {
    if (this.closed || !this.running || this.owner.runs.get(this.chat.id) !== this.running
        || this.owner.chat !== this.chat || destination(this.owner, this.chat).route !== this.route) throw new Error(STALE);
  }

  /** @param {any[]} changes @param {AbortSignal} signal */
  async inspectChanges(changes, signal) {
    this.checkRun();
    const change = changes.filter(c => c?.path === this.full || c?.from === this.full).pop();
    if (!change) return null;
    if (this.count >= MAX_FRAMES) throw new Error("Four Preview images reached. Check the latest edit before continuing.");
    const source = this.source();
    if (signal.aborted || change.uncertain || change.after !== savedTextHash(source.text)) throw new Error(STALE);
    const frame = await this.render(source, signal);
    this.checkRun();
    if (signal.aborted) throw new Error(STALE);
    const bytes = this.verify(frame);
    this.budget(bytes.length);
    const image = this.keep(bytes, ++this.count, this.route);
    return { image, content: CONTEXT.image(image.name, image.width, image.height) };
  }

  /** Remove only this session's unsent image. A queued Send still carries its old id and is refused. */
  revoke() {
    const grant = this.grant;
    this.grant = null;
    if (!grant) return;
    const list = this.owner.drafts?.get(this.chat.id);
    const index = list?.findIndex((/** @type {any} */ a) => a.id === grant.id) ?? -1;
    if (index < 0) return;
    list.splice(index, 1);
    if (this.owner.chat === this.chat) this.owner.post();
  }

  dispose() {
    this.closed = true;
    this.frame?.finish();
    this.frame = null;
    this.revoke();
    this.running?.engine.stop();
  }
}

/** @param {unknown} error */
function warn(error) { vscode.window.showWarningMessage(error instanceof Error ? error.message : STALE); }

module.exports = { VisualPreview, destination, visualRequest, selectionChip };
