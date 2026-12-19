// @ts-check
"use strict";
/**
 * VS Code host for Solder's Managed Live Preview webview and Integrated Browser handoff.
 *
 * Local renderable files (.html, .htm, .svg, .md, .markdown) open in one reusable VS Code WebviewPanel
 * inside the active editor group (never splitting your layout) with strict local-only CSP (zero-JS for
 * Markdown), live reload on edits/saves, and JS/console error capture straight back to Solder's composer.
 * Native editor-title toolbar buttons offer Reload, Open Source, Send Errors to Solder, and (for HTML/SVG)
 * a one-click "Open in Browser" pop-out into VS Code's Integrated Browser.
 * Running `http://localhost:...` dev-server URLs open directly in VS Code's Integrated Browser.
 */
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { digest, sameLocalPath } = require("./visual.js");
const { within, realPath } = require("./tools.js");
const {
  MAX_PREVIEW_ERRORS,
  isPreviewablePath,
  isPreviewAssetPath,
  previewKind,
  isRenderableSource,
  isLocalhostUrl,
  preparePreviewHtml,
  sanitizePreviewError,
} = require("./preview.js");

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const RELOAD_DEBOUNCE_MS = 150;
const CLEAN_SETTLE_MS = 350;

/**
 * Why a file didn't open: not a kind Live Preview shows, outside the allowed folders, over MAX_PREVIEW_BYTES, not a
 * file that could be read, closed by the user (auto-open), not a standalone page (auto-open), a static inspection in
 * the way (auto-open), replaced by a newer open, or the host disposed.
 * @typedef {"unsupported" | "outside" | "tooLarge" | "unreadable" | "dismissed" | "notRenderable" | "busy" | "superseded" | "closed"} PreviewProblem
 */

class PreviewHost {
  /**
   * @param {{extensionUri?: vscode.Uri, onErrors?: (info: {full: string, shown: string, errors: any[]}) => void,
   *          onClean?: (info: {full: string, shown: string}) => void, log?: (line: string) => void}} options
   */
  constructor({ extensionUri, onErrors, onClean, log } = {}) {
    this.extensionUri = extensionUri;
    this.onErrors = onErrors || (() => {});
    this.onClean = onClean || (() => {});
    this.log = log || (() => {});
    /** @type {vscode.WebviewPanel | null} */
    this._panel = null;
    /** @type {import("./visual-preview.js").VisualPreview | null} */
    this.visual = null;
    /** `pinnedStatic`: scripts stay off for this file whatever its kind and the workspace's trust (a file from outside it).
     * @type {{full: string, shown: string, dir: string, kind: "html" | "svg" | "md", scripts: boolean, pinnedStatic?: boolean, roots: string[], snippet?: string, errors: any[], token: string, cleanTimer: any} | null} */
    this._current = null;
    this.renderedHash = "";
    /** Lowercased full paths whose preview tab the user explicitly closed (muted for auto-open this session). @type {Set<string>} */
    this._dismissed = new Set();
    /** @type {any} */
    this._reloadTimer = null;
    this._reloadSeq = 0;
    this._reloadReqSeq = 0;
    /** Monotonic open/dispose guard so slow async opens cannot clobber a newer target or revive after dispose. */
    this._openSeq = 0;
    this._disposed = false;
    /** @type {Promise<{openFile: boolean, open: boolean}> | null} */
    this._browserCaps = null;
  }

  /** Detect once whether this VS Code build ships Integrated Browser commands. */
  browserCapabilities() {
    if (!this._browserCaps) {
      this._browserCaps = Promise.resolve(vscode.commands.getCommands(true)).then((list) => {
        const set = new Set(Array.isArray(list) ? list : []);
        const caps = {
          openFile: set.has("workbench.action.browser.openFile"),
          open: set.has("workbench.action.browser.open"),
        };
        Promise.resolve(vscode.commands.executeCommand("setContext", "solder.hasIntegratedBrowser", caps.openFile || caps.open)).catch(() => {});
        return caps;
      }, () => ({ openFile: false, open: false }));
    }
    return this._browserCaps;
  }

  /** Current previewed file and captured errors, or null when clean/closed. */
  currentErrors() {
    if (!this._current || !this._current.errors.length) return null;
    return { full: this._current.full, shown: this._current.shown, errors: this._current.errors.slice() };
  }

  /** Current previewed file path ("" when closed or snippet-only). */
  currentFile() {
    return this._current?.full || "";
  }

  /** Whether Add preview selection can read this preview: a file's HTML Live Preview with scripts on, whose bridge
   * answers. SVG, Markdown, a page pinned static, a snippet and Static Preview have none. Kept in the
   * `solder.previewCanSelect` context key, which shows the editor title's button. */
  selectable() {
    const target = this._current;
    return !!target?.full && !this.visual && target.kind === "html" && target.scripts;
  }

  /** Scripts run only for HTML in a trusted workspace; SVG, Markdown, and untrusted workspaces stay static. @param {"html" | "svg" | "md"} kind */
  _scriptsAllowed(kind) {
    return kind === "html" && !!vscode.workspace.isTrusted;
  }

  /** Allowed root folders for previewed files (caller-supplied roots, or workspace folders when omitted). @param {string[]} roots */
  _allowedRoots(roots) {
    const list = Array.isArray(roots) && roots.length
      ? roots
      : (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    return list.filter(Boolean);
  }

  /** @param {string} full @param {string[]} roots */
  _withinRoots(full, roots) {
    const realFull = realPath(full);
    return roots.some((root) => within(full, root) && within(realFull, realPath(root)));
  }

  /** Read only on an explicit editor-title action. A page can influence the text, never the path or action.
   * @returns {Promise<{text: string, current: () => boolean} | null>} */
  async selection() {
    const panel = this._panel, target = this._current;
    if (!panel?.visible || !this.selectable()) return null;
    const token = target.token, id = crypto.randomBytes(24).toString("hex");
    const current = () => panel === this._panel && this._current === target && token === target.token;
    return new Promise(resolve => {
      const done = (text = "") => {
        listener.dispose();
        clearTimeout(timer);
        resolve(text && current() ? { text, current } : null);
      };
      const listener = panel.webview.onDidReceiveMessage(msg => {
        if (msg?.type === "previewSelection" && msg.token === token && msg.id === id && typeof msg.text === "string")
          done(msg.text.slice(0, 2001));
      });
      const timer = setTimeout(done, 1800);
      panel.webview.postMessage({ type: "readPreviewSelection", token, id }).then(ok => { if (!ok) done(); }, () => done());
    });
  }

  /** Current previewed file summary, or null when closed or snippet-only. @returns {{full: string, shown: string, kind: "html" | "svg" | "md"} | null} */
  currentInfo() {
    if (!this._current?.full) return null;
    return { full: this._current.full, shown: this._current.shown, kind: this._current.kind };
  }

  /** Read a file preferring any live unsaved VS Code text document buffer, enforcing MAX_PREVIEW_BYTES, and say why not.
   * @param {string} full @returns {Promise<{text: string, problem?: undefined} | {text?: undefined, problem: "tooLarge" | "unreadable"}>} */
  async _readSource(full) {
    const key = path.resolve(full).toLowerCase();
    const openDoc = (vscode.workspace.textDocuments || []).find((d) => d.uri.scheme === "file"
      && path.resolve(d.uri.fsPath).toLowerCase() === key);
    if (openDoc) {
      const text = openDoc.getText();
      return Buffer.byteLength(text, "utf8") <= MAX_PREVIEW_BYTES ? { text } : { problem: "tooLarge" };
    }
    let stat;
    try { stat = await fs.promises.stat(full); } catch { return { problem: "unreadable" }; }
    if (!stat.isFile()) return { problem: "unreadable" };
    if (stat.size > MAX_PREVIEW_BYTES) return { problem: "tooLarge" };
    try { return { text: (await fs.promises.readFile(full, "utf8")).replace(/^\uFEFF/, "") }; } catch { return { problem: "unreadable" }; }
  }

  /** The file's text, or null when it's too large or can't be read. @param {string} full */
  async _readSourceAsync(full) {
    return (await this._readSource(full)).text ?? null;
  }

  /**
   * Open (or reuse and refresh) Live Preview for a local `.html`, `.htm`, `.svg`, `.md`, or `.markdown` file.
   * @param {string} fullPath
   * @param {{shown?: string, focus?: boolean, auto?: boolean, roots?: string[], scripts?: boolean}} [options]
   * @returns {Promise<boolean>} true when preview opened or refreshed
   */
  async openFile(fullPath, options = {}) {
    return (await this.open(fullPath, options)).ok;
  }

  /**
   * Open (or reuse and refresh) Live Preview for a local file, and say why not when it can't. `scripts: false` pins this
   * file static (scripts off whatever its kind and the workspace's trust) until another file or snippet replaces it.
   * @param {string} fullPath
   * @param {{shown?: string, focus?: boolean, auto?: boolean, roots?: string[], scripts?: boolean}} [options]
   * @returns {Promise<{ok: boolean, problem?: PreviewProblem}>}
   */
  async open(fullPath, { shown = "", focus = false, auto = false, roots = [], scripts = true } = {}) {
    /** @param {PreviewProblem} problem */
    const no = (problem) => ({ ok: false, problem });
    if (this._disposed) return no("closed");
    if (this.visual && auto) return no("busy");
    const kind = previewKind(fullPath);
    if (!kind) return no("unsupported");
    const full = path.resolve(fullPath);
    const allowedRoots = this._allowedRoots(roots);
    if (!allowedRoots.length || !this._withinRoots(full, allowedRoots)) return no("outside");
    const key = full.toLowerCase();
    if (auto && this._dismissed.has(key)) return no("dismissed");
    if (!auto) this._dismissed.delete(key);

    clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    const seq = ++this._openSeq;
    const read = await this._readSource(full);
    if (this._disposed) return no("closed");
    if (seq !== this._openSeq) return no("superseded");
    if (read.problem !== undefined) return no(read.problem);
    const source = read.text;
    if (auto && !isRenderableSource(full, source)) return no("notRenderable");

    const dir = path.dirname(full);
    const validRoots = [];
    const seen = new Set();
    for (const candidate of allowedRoots) {
      if (!candidate) continue;
      const resolved = path.resolve(candidate);
      const rkey = resolved.toLowerCase();
      if (seen.has(rkey)) continue;
      try { if (!(await fs.promises.stat(resolved)).isDirectory()) continue; } catch { continue; }
      seen.add(rkey);
      validRoots.push(resolved);
    }
    if (!validRoots.length) return no("unreadable");
    if (this._disposed) return no("closed");
    if (seq !== this._openSeq) return no("superseded");

    await this.browserCapabilities();
    if (this._disposed) return no("closed");
    if (seq !== this._openSeq) return no("superseded");

    if (this.visual) this.close();
    const prev = this._current;
    clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    this._clearCleanTimer();
    if (prev && prev.full && prev.full.toLowerCase() !== key) {
      this.onClean({ full: prev.full, shown: prev.shown });
    }
    const pinnedStatic = scripts === false;
    const allowScripts = !pinnedStatic && this._scriptsAllowed(kind);
    const panel = this._ensurePanel(validRoots, focus, allowScripts);
    const token = String(++this._reloadSeq);
    this._current = {
      full,
      shown: shown || path.basename(full),
      dir,
      kind,
      scripts: allowScripts,
      pinnedStatic,
      roots: validRoots,
      errors: [],
      token,
      cleanTimer: null,
    };
    this._setContext("solder.previewHasFile", true);
    this._setContext("solder.previewCanOpenBrowser", kind !== "md");
    this._setContext("solder.previewCanSelect", this.selectable());
    this._setContext("solder.previewHasErrors", false);
    this._render(panel, source);
    return { ok: true };
  }

  /**
   * Open Live Preview for a fenced HTML, SVG, or Markdown code snippet directly from chat (no file needed).
   * @param {string} code @param {string} lang @param {{label?: string}} [options]
   */
  async openSnippet(code, lang, { label = "" } = {}) {
    if (this._disposed) return false;
    const norm = String(lang || "").trim().toLowerCase();
    /** @type {"html" | "svg" | "md"} */
    const kind = norm === "svg" ? "svg" : (norm === "md" || norm === "markdown") ? "md" : "html";
    const text = String(code ?? "");
    if (!text.trim() || Buffer.byteLength(text, "utf8") > MAX_PREVIEW_BYTES) return false;
    clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    const seq = ++this._openSeq;
    await this.browserCapabilities();
    if (this._disposed || seq !== this._openSeq) return false;
    if (this.visual) this.close();
    const prev = this._current;
    clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    this._clearCleanTimer();
    if (prev) this.onClean({ full: prev.full, shown: prev.shown });
    const allowScripts = this._scriptsAllowed(kind);
    const panel = this._ensurePanel([], true, allowScripts);
    const token = String(++this._reloadSeq);
    const shown = label || (kind === "svg" ? "SVG snippet" : kind === "md" ? "Markdown snippet" : "HTML snippet");
    this._current = { full: "", shown, dir: "", kind, scripts: allowScripts, roots: [], snippet: text, errors: [], token, cleanTimer: null };
    this._setContext("solder.previewHasFile", false);
    this._setContext("solder.previewCanOpenBrowser", false);
    this._setContext("solder.previewCanSelect", false);
    this._setContext("solder.previewHasErrors", false);
    this._render(panel, text);
    return true;
  }

  /**
   * Called whenever Solder writes/edits a file or the user saves a file in VS Code.
   * Refreshes an open Live Preview in place when the previewed file or a sibling asset changes,
   * or proactively opens a newly written renderable HTML/SVG file when `bySolder && autoOpen`.
   * @param {string} fullPath
   * @param {{bySolder?: boolean, shown?: string, roots?: string[], autoOpen?: boolean}} [options]
   */
  async onFileChanged(fullPath, { bySolder = false, shown = "", roots = [], autoOpen = false } = {}) {
    if (this._disposed || !fullPath) return false;
    const full = path.resolve(fullPath);
    // Static inspection stays pinned. Its parent run refreshes once per settled batch.
    if (this.visual) {
      if (sameLocalPath(this.visual.full, full) && !this.visual.running) this._scheduleReload();
      return false;
    }
    const key = full.toLowerCase();

    if (this._panel && this._current && this._current.full) {
      const curKey = this._current.full.toLowerCase();
      if (key === curKey) {
        this._scheduleReload();
        return true;
      }
      // If Solder wrote/edited a different renderable HTML/SVG file while auto-open is enabled, switch preview to it.
      if (bySolder && autoOpen && isPreviewablePath(full)) {
        if (await this.openFile(full, { shown, focus: false, auto: true, roots })) return true;
        if (!this._current || this.visual) return false;
      }
      // Sibling asset change inside the previewed file's folder tree: live-reload in place (narrowed to dir to avoid
      // reloading on unrelated JS/JSON saves elsewhere in a large workspace; for Markdown, only image assets reload).
      const assetMatch = this._current.kind === "md"
        ? /\.(?:svg|png|jpe?g|gif|webp|ico)$/i.test(full)
        : isPreviewAssetPath(full);
      if (assetMatch && within(full, this._current.dir)) {
        this._scheduleReload();
        return true;
      }
      return false;
    }

    if (bySolder && autoOpen && isPreviewablePath(full)) {
      return this.openFile(full, { shown, focus: false, auto: true, roots });
    }
    return false;
  }

  /** Reload the active Live Preview tab in place (re-reading from live editor buffer or disk asynchronously). */
  async reload() {
    if (this._disposed || !this._panel || !this._current) return false;
    if (this.visual) {
      clearTimeout(this._reloadTimer);
      return this.visual.reload();
    }
    const target = this._current;
    const rseq = ++this._reloadReqSeq;
    let source = target.snippet ?? null;
    if (target.full) {
      try { source = await this._readSourceAsync(target.full); } catch { source = null; }
      if (this._disposed || rseq !== this._reloadReqSeq || this._current !== target || !this._panel) return false;
      if (source === null) return false;
    }
    if (source === null) return false;
    this._clearCleanTimer();
    target.errors = [];
    target.token = String(++this._reloadSeq);
    const allowScripts = !target.pinnedStatic && this._scriptsAllowed(target.kind);
    if (target.scripts !== allowScripts) {
      target.scripts = allowScripts;
      this._panel.webview.options = { enableScripts: allowScripts, localResourceRoots: target.roots.map((d) => vscode.Uri.file(d)) };
    }
    this._setContext("solder.previewCanSelect", this.selectable());
    this._setContext("solder.previewHasErrors", false);
    this._render(this._panel, source);
    return true;
  }

  /** Open the currently previewed file in VS Code's text editor. */
  async openSource() {
    if (!this._current?.full) return;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(this._current.full));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch {
      vscode.window.showWarningMessage(`Solder: couldn't open ${this._current.shown}.`);
    }
  }

  /** Pop the currently previewed file into VS Code's Integrated Browser (or OS browser fallback). */
  async openCurrentInBrowser() {
    if (!this._current?.full) return false;
    return this.openFileInBrowser(this._current.full);
  }

  /** Open a local HTML/SVG file in VS Code's Integrated Browser (falling back cleanly on older builds). @param {string} fullPath */
  async openFileInBrowser(fullPath) {
    const full = path.resolve(fullPath);
    const uri = vscode.Uri.file(full);
    const caps = await this.browserCapabilities();
    try {
      if (caps.openFile) {
        await vscode.commands.executeCommand("workbench.action.browser.openFile", uri);
        return true;
      }
      if (caps.open) {
        await vscode.commands.executeCommand("workbench.action.browser.open", { url: uri.toString(true), openToSide: false });
        return true;
      }
    } catch (error) {
      this.log(`Integrated Browser openFile fell back: ${error instanceof Error ? error.message : error}`);
    }
    return vscode.env.openExternal(uri);
  }

  /** Open a validated loopback dev-server URL (`http://localhost:...`) in VS Code's Integrated Browser. @param {string} rawUrl */
  async openLocalhostUrl(rawUrl) {
    const url = String(rawUrl ?? "").trim();
    if (!isLocalhostUrl(url)) return false;
    const caps = await this.browserCapabilities();
    try {
      if (caps.open) {
        await vscode.commands.executeCommand("workbench.action.browser.open", { url, openToSide: false });
        return true;
      }
    } catch (error) {
      this.log(`Integrated Browser open fell back: ${error instanceof Error ? error.message : error}`);
    }
    return vscode.env.openExternal(vscode.Uri.parse(url, true));
  }

  /** Use the same Preview tab surface, always a fresh webview isolated from any earlier page scripts.
   * @param {import("./visual-preview.js").VisualPreview} visual */
  openVisual(visual) {
    if (this._disposed) return;
    const source = visual.source();
    if (this._current) this.onClean(this._current);
    this.close();
    const panel = this._ensurePanel([], true);
    this.visual = visual;
    const { full, shown } = visual;
    this._current = { full, shown, dir: path.dirname(full), roots: [], kind: /\.svg$/i.test(full) ? "svg" : "html",
      scripts: false, errors: [], token: String(++this._reloadSeq), cleanTimer: null };
    this._setContext("solder.previewHasFile", true);
    this._setContext("solder.previewCanOpenBrowser", false);
    this._setContext("solder.previewCanSelect", false);
    this._setContext("solder.previewHasErrors", false);
    panel.title = "Static " + this._title();
    visual.open(panel, source);
  }

  /** @param {string[]} rootDirs @param {boolean} focus @param {boolean} [enableScripts] */
  _ensurePanel(rootDirs, focus, enableScripts = true) {
    const uris = rootDirs.map((d) => vscode.Uri.file(d));
    if (this._panel) {
      this._panel.webview.options = { enableScripts, localResourceRoots: uris };
      this._panel.reveal(undefined, !focus);
      return this._panel;
    }
    const panel = vscode.window.createWebviewPanel(
      "solder.preview",
      "Preview",
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: !focus },
      { enableScripts, retainContextWhenHidden: true, localResourceRoots: uris },
    );
    if (this.extensionUri) {
      panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "media", "solder.svg");
    }
    panel.webview.onDidReceiveMessage((msg) => {
      if (panel !== this._panel) return;
      if (this.visual) this.visual.receive(msg);
      else this._onMessage(msg);
    });
    panel.onDidDispose(() => {
      if (panel !== this._panel) return;
      this.visual?.dispose();
      this.visual = null;
      this._openSeq++;
      const was = this._current;
      this._clearCleanTimer();
      clearTimeout(this._reloadTimer);
      this._reloadTimer = null;
      this._panel = null;
      this._current = null;
      this._setContext("solder.previewHasFile", false);
      this._setContext("solder.previewCanOpenBrowser", false);
      this._setContext("solder.previewCanSelect", false);
      this._setContext("solder.previewHasErrors", false);
      if (was?.full) this._dismissed.add(was.full.toLowerCase());
    });
    this._panel = panel;
    return panel;
  }

  /** @param {vscode.WebviewPanel} panel @param {string} source */
  _render(panel, source) {
    if (!this._current) return;
    this.renderedHash = digest(source);
    let baseHref = "";
    if (this._current.dir) {
      const rawBase = panel.webview.asWebviewUri(vscode.Uri.file(this._current.dir)).toString(true);
      baseHref = rawBase.endsWith("/") ? rawBase : rawBase + "/";
    }
    panel.title = this._title();
    panel.webview.html = preparePreviewHtml(source, {
      kind: this._current.kind,
      baseHref,
      cspSource: panel.webview.cspSource,
      reloadToken: this._current.token,
      allowScripts: this._current.scripts,
    });
  }

  /** @param {any} msg */
  _onMessage(msg) {
    if (!this._current || !msg || typeof msg !== "object") return;
    if (String(msg.token || "") !== this._current.token) return;
    if (msg.type === "previewReady") {
      this._clearCleanTimer();
      const loadToken = this._current.token;
      this._current.cleanTimer = setTimeout(() => {
        if (!this._current || this._current.token !== loadToken) return;
        this._current.cleanTimer = null;
        if (this._current.errors.length === 0) {
          this._setContext("solder.previewHasErrors", false);
          this.onClean({ full: this._current.full, shown: this._current.shown });
        }
      }, CLEAN_SETTLE_MS);
      return;
    }
    if (msg.type !== "previewError") return;
    if (this._current.errors.length >= MAX_PREVIEW_ERRORS) return;
    const err = sanitizePreviewError(msg);
    if (!err) return;
    const dup = this._current.errors.some((e) => e.kind === err.kind && e.message === err.message && e.file === err.file && e.line === err.line);
    if (dup) return;
    this._clearCleanTimer();
    this._current.errors.push(err);
    this._setContext("solder.previewHasErrors", true);
    if (this._panel) this._panel.title = this._title();
    this.onErrors({ full: this._current.full, shown: this._current.shown, errors: this._current.errors.slice() });
  }

  _title() {
    if (!this._current) return "Preview";
    const name = this._current.full ? path.basename(this._current.full) : this._current.shown;
    const n = this._current.errors.length;
    return n ? `Preview: ${name} (${n} error${n === 1 ? "" : "s"})` : `Preview: ${name}`;
  }

  _scheduleReload() {
    clearTimeout(this._reloadTimer);
    this._reloadTimer = setTimeout(() => {
      this._reloadTimer = null;
      this.reload().catch(() => {});
    }, RELOAD_DEBOUNCE_MS);
  }

  _clearCleanTimer() {
    if (this._current?.cleanTimer) {
      clearTimeout(this._current.cleanTimer);
      this._current.cleanTimer = null;
    }
  }

  /** @param {string} key @param {boolean} value */
  _setContext(key, value) {
    Promise.resolve(vscode.commands.executeCommand("setContext", key, value)).catch(() => {});
  }

  /** Close the preview tab (used by tests and user reset) without permanently disposing the host. */
  close() {
    this._openSeq++;
    this.visual?.dispose();
    this.visual = null;
    this._clearCleanTimer();
    clearTimeout(this._reloadTimer);
    this._reloadTimer = null;
    // Replacement and chat switches are not user dismissals. VS Code may
    // invoke onDidDispose synchronously while the old tab is being closed.
    const panel = this._panel;
    this._panel = null;
    this._current = null;
    if (panel) {
      this._setContext("solder.previewHasFile", false);
      this._setContext("solder.previewCanOpenBrowser", false);
      this._setContext("solder.previewCanSelect", false);
      this._setContext("solder.previewHasErrors", false);
      panel.dispose();
    }
  }

  dispose() {
    this._disposed = true;
    this.close();
  }
}

module.exports = { PreviewHost };
