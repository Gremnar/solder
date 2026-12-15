// @ts-check
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const vscode = require("vscode");
const { WIDTH, HEIGHT, MAX_FRAMES, STALE, routeKey, readVisual, frameBytes, selected, digest, sameLocalPath } = require("./visual.js");
const { imageUrl } = require("./images.js");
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
#feedback{display:grid;overflow-wrap:anywhere}
body:has(#view:focus-visible) #feedback{position:sticky;top:0;z-index:1;background:var(--vscode-editor-background,Canvas);pointer-events:none}
#feedback::before,#status{grid-area:1/1}
#feedback::before{content:attr(data-guide);visibility:hidden}
#stage{position:relative;max-width:${WIDTH}px;margin:10px 0}
canvas{display:block;max-width:100%;height:auto;touch-action:none;cursor:crosshair}
#mark{position:absolute;outline:2px solid #1479fa;box-shadow:inset 0 0 0 2px white;pointer-events:none;background:#1479fa24}
#text{display:block;width:100%;box-sizing:border-box;resize:vertical;font:inherit;color:var(--vscode-input-foreground);background:var(--vscode-input-background);white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body>
<strong>Static Preview · ${WIDTH} × ${HEIGHT}</strong>
<p id="feedback"><span id="status" role="status">Rendering saved source…</span></p>
<div id="controls" hidden>
<button id="inspect">Inspect with Solder…</button><button id="draft">Add selection to draft</button>
<div>Inspect adds the full image. Selection adds only coordinates or selected text. Describe the changes in chat, then press Send.</div>
<div id="stage"><canvas id="view" tabindex="0" aria-label="Mark an area. Arrows move, Shift and arrows resize, Escape clears." aria-describedby="status" width="${WIDTH}" height="${HEIGHT}"></canvas><div id="mark" hidden></div></div>
<details><summary id="page-text">Page text · includes hidden text</summary><p id="text-help">Both buttons include the selected text. Close Page text to leave it out.</p><textarea id="text" readonly rows="6" aria-labelledby="page-text" aria-describedby="text-help"></textarea></details>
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

/** Check again after a gateway cooldown, including inside transport retries.
 * The run owns the pixels. Only a main request has access to them.
 * @param {any} owner @param {any} run @param {any} client @param {any} request */
function visualRequest(owner, run, client, request) {
  const visual = run.visual;
  if (!visual) return request;
  const frames = Array.from(visual.urls.values());
  const images = request.messages.flatMap((/** @type {any} */ m) => Array.isArray(m.content)
    ? m.content.filter((/** @type {any} */ p) => p.type === "image_url").map((/** @type {any} */ p) => p.image_url?.url) : []);
  if (!request.visualTurn) {
    if (frames.some(url => images.includes(url))) throw new Error(STALE);
    return request;
  }
  if (request.assist || !frames.length || frames.some((url, i) => url !== images.at(i - frames.length))) throw new Error(STALE);
  const revision = visual.revision();
  const route = routeKey(client.endpoint, request.model);
  const check = () => {
    if (request.signal?.aborted || owner !== visual.owner || run !== visual.running ||
        route !== visual.authorization?.route || routeKey(client.endpoint, request.model) !== route
        || revision !== visual.revision()) throw new Error(STALE);
    visual.checkRun();
    const bytes = visual.verify(visual.frame);
    if (frames.at(-1) !== "data:image/png;base64," + bytes.toString("base64")) throw new Error(STALE);
  };
  check();
  return { ...request, beforeSend() { request.beforeSend?.(); check(); } };
}

/** Untrusted text shares the ordinary removable paste path. It can neither run slash commands
 * nor grant file access. Keep the name outside the quoted content host-controlled.
 * @param {string} id @param {string} shown @param {string} text */
function selectionChip(id, shown, text) {
  return { id, kind: "paste", visual: true, name: "Preview selection · " + path.basename(shown),
    lines: text.split("\n").length + 1, text: shown + "\n" + text };
}

/** @typedef {{route: string, confirmedUnknown: boolean, scope: string}} Authorization
 * @typedef {{text: string, hash: string}} Source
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
    /** @type {{frame: Frame, id: string, authorization: Authorization, revision: string} | null} */
    this.grant = null;
    /** @type {Authorization | null} */
    this.authorization = null;
    /** Only the actual marker objects in this run can dereference pixels. No path or URL in the chat.
     * @type {Map<object, string>} */
    this.urls = new Map();
    /** @type {any} */
    this.running = null;
  }

  scope() {
    const { owner, chat } = this;
    return digest(JSON.stringify([chat.id, chat.project, chat.folder, owner.folderOf(chat), owner.tools.base(),
      owner.tools.roots(), owner.tools.scratchPath(chat.id), chat.project && owner.projects.has(chat.project)]));
  }

  revision() {
    // A combined note and inspection is prepared on a private copy until dispatch.
    const chat = this.running?.note?.chat || this.chat;
    return digest(JSON.stringify([chat.messages, chat.compaction, chat.notes]));
  }

  /** A positive listing may not silently become unknown. Only an actual user affirmation
   * of unknown support covers that case. @param {Authorization} auth @param {string} [revision] */
  checkAuthorization(auth, revision) {
    const now = destination(this.owner, this.chat);
    if (now.route !== auth.route || (!now.known && !auth.confirmedUnknown))
      throw new Error("The model, endpoint or image support changed. Confirm inspection again.");
    if (this.closed || this.chat !== this.owner.chat || this.scope() !== auth.scope ||
        (revision !== undefined && this.revision() !== revision) || !this.owner.store.atKnownRevision(this.chat.id)) throw new Error(STALE);
  }

  source(selection = false) {
    if (this.closed || this.owner.chat !== this.chat || !vscode.workspace.isTrusted || vscode.env.remoteName
        || this.owner.tools.shown(this.full) !== this.shown) throw new Error("Static Preview requires the same chat and a trusted local workspace.");
    if (vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === "file"
        && sameLocalPath(d.uri.fsPath, this.full))) throw new Error(selection
          ? "Save the file and reload Live Preview before adding a selection." : "Save the file before inspecting it.");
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
    if (this.closed) return;
    if (!frame || msg?.token !== frame.token) {
      if (this.panel?.visible && (msg?.type === "draft" || msg?.type === "inspect")) warn(new Error(STALE));
      return;
    }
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

  /** @param {Frame | null} frame */
  verify(frame) {
    if (!frame || frame !== this.frame || !frame.bytes || this.source().hash !== frame.hash) throw new Error(STALE);
    return frame.bytes;
  }

  /** @param {string} model @param {boolean} known */
  async consent(model, known) {
    const action = known ? "Add to draft" : "I confirm image support";
    const origin = new URL(this.owner.client().endpoint).origin;
    return await vscode.window.showWarningMessage(`Inspect ${this.shown} with ${model} at ${origin}?`, {
      modal: true,
      detail: (known ? "" : "The endpoint did not report image support. Confirm only if this model accepts images.\n\n")
        + "Send will share the full static image and up to three new views after Solder changes this file in this turn. Each step can resend those views at additional cost. The chat keeps text only for these images. Close Static Preview to stop inspection.",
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
    const revision = this.revision(), scope = this.scope();
    const authorization = target && { route: target.route, confirmedUnknown: !target.known, scope };
    if (target && authorization) {
      this.checkAuthorization(authorization, revision);
      if (!await this.consent(target.model, target.known)) return;
      this.checkAuthorization(authorization, revision);
    }
    await vscode.commands.executeCommand("solder.chat.focus");
    const bytes = this.verify(frame);
    if (owner.isChatBusy() || scope !== this.scope()) throw new Error(STALE);
    const list = owner.attachments;
    const replace = inspect && this.grant && list.some((/** @type {any} */ a) => a.id === this.grant?.id);
    if (list.length + Number(inspect && !replace) + Number(!!selection) > this.limit) throw new Error("Remove an attachment first.");
    if (authorization) {
      this.checkAuthorization(authorization, revision);
      if (list.some((/** @type {any} */ a) => a.kind === "image" && a.id !== this.grant?.id)) throw new Error("Remove other images before adding a visual inspection.");
      this.revoke();
      const id = this.nextId();
      list.push({ id, kind: "image", visual: true, name: this.shown + " #1", width: WIDTH, height: HEIGHT, bytes: bytes.length });
      this.grant = { frame, authorization, revision, id };
    }
    if (selection) list.push(selectionChip(this.nextId(), this.shown, selection));
    owner.post();
    owner.focusInput();
  }

  /** @param {Buffer} bytes */
  remember(bytes) {
    const image = Object.freeze({ visual: true, name: this.shown + " #" + (this.urls.size + 1) });
    this.urls.set(image, "data:image/png;base64," + bytes.toString("base64"));
    return image;
  }

  /** Validate the single-use grant at deliberate Send. @param {any} chip */
  validate(chip) {
    const g = this.grant;
    if (!g || g.id !== chip.id || this.running || this.owner.isChatBusy()) throw new Error(STALE);
    this.checkAuthorization(g.authorization, g.revision);
    this.budget(this.verify(g.frame).length);
  }

  /** Never force older images out of the existing outbound budget to make room.
   * @param {number} bytes */
  budget(bytes) {
    let total = bytes;
    for (const url of this.urls.values()) total += Math.ceil(url.length * 0.75);
    const limit = 4_800_000;
    const tooMany = new Error("Too many images in this chat for another preview. Start a new chat.");
    if (total > limit) throw tooMany;
    for (const m of this.chat.messages.slice(this.chat.compaction?.through || 0)) {
      if (m.role !== "user" || !Array.isArray(m.meta?.images)) continue;
      for (const img of m.meta?.images || []) {
        if (!img || img.visual || Object.hasOwn(img, "route")) continue;
        const url = imageUrl(this.owner.imagesFolder(), img.file);
        if (url) total += Math.ceil(url.length * 0.75);
        if (total > limit) throw tooMany;
      }
    }
  }

  /** @param {any} run */
  start(run) {
    if (!this.grant?.frame.bytes) throw new Error(STALE);
    this.authorization = this.grant.authorization;
    const image = this.remember(this.grant.frame.bytes);
    this.grant = null;
    this.running = run;
    run.visual = this;
    return image;
  }

  finish() {
    this.urls.clear();
    this.authorization = null;
    this.running = null;
    // Saves while inspecting skip ordinary auto-reload. Catch up locally even on
    // Stop, a rejected frame or the cap. No grant, history entry or model call.
    if (!this.closed && this.panel) {
      try {
        const source = this.source();
        if (!this.frame?.bytes || source.hash !== this.frame.hash) this.render(source).catch(warn);
      } catch (error) { this.frame = null; warn(error); }
    }
  }

  checkRun() {
    if (!this.authorization || !this.running || this.owner.runs.get(this.chat.id) !== this.running) throw new Error(STALE);
    this.checkAuthorization(this.authorization);
  }

  /** @param {any[]} changes @param {AbortSignal} signal */
  async inspectChanges(changes, signal) {
    this.checkRun();
    const change = changes.findLast(c => sameLocalPath(c?.path, this.full) || (!c?.copied && sameLocalPath(c?.from, this.full)));
    if (!change) return null;
    if (this.urls.size >= MAX_FRAMES) throw new Error("Four Preview images reached. Check the latest edit before continuing.");
    const source = this.source();
    if (signal.aborted || change.uncertain || change.after !== savedTextHash(source.text)) throw new Error(STALE);
    const frame = await this.render(source, signal);
    this.checkRun();
    if (signal.aborted) throw new Error(STALE);
    const bytes = this.verify(frame);
    this.budget(bytes.length);
    const image = this.remember(bytes);
    return { image, content: CONTEXT.image(image.name, WIDTH, HEIGHT) };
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
    this.finish();
  }
}

/** @param {unknown} error */
function warn(error) { vscode.window.showWarningMessage(error instanceof Error ? error.message : STALE); }

module.exports = { VisualPreview, destination, visualRequest, selectionChip };
