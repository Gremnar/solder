// @ts-check
"use strict";
/* Solder's chat panel. It renders what the extension posts and sends back what you do; it holds no
   chat state of its own beyond what's on screen (and your unsent draft). */
(function () {
  // @ts-ignore: provided by VS Code's webview
  const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : { postMessage() {}, getState() {}, setState() {} };
  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const transcript = $("transcript");
  const input = /** @type {HTMLTextAreaElement} */ ($("input"));
  /** @type {any} */
  let state = null;
  const editor = { file: "", selection: "", version: "", place: "" };
  const chipsOn = { file: true, selection: true };
  /** @type {Set<string>} */
  const open = new Set(); // steps whose output is shown
  /** Per-chat active turn clock anchors (never carried across idle gaps or other chats).
   * @type {Map<string, {turnStartedAt: number, hostStartedAt: number, statusStartedAt: number}>} */
  const turnClocks = new Map();
  /** In-flight local sends shown honestly as "Sending…" until the host commits or rejects them (never persisted in setState).
   * @type {Map<string, {id: string, text: string, queued: boolean, note: boolean, startedAt: number, baseItemsKey: string, baseItemCount: number, baseSteerCount: number}>} */
  const pendingSends = new Map();
  let inApplyState = false;
  let stickToBottom = true;

  const saved = vscode.getState() || {};
  // The chips' choices. The file chip's holds for any file. The selection chip is off only for the selection you turned
  // off, by its file and exact range (`place`, an opaque name the extension gives each selection): any other selection
  // starts on and forgets it, and an editor event with no selection (no editor, or only a caret) changes nothing. The
  // page saves both, so one loaded again (Reload panel, or VS Code loading the panel again) starts from them, and its
  // editor events follow the same rule.
  let offPlace = saved.chips?.selection === false && typeof saved.chips.place === "string" ? saved.chips.place : "";
  if (saved.chips?.file === false) chipsOn.file = false;
  const chipChoices = () => ({ file: chipsOn.file, selection: !offPlace, place: offPlace });
  // Add to chat from the editor, from when the host took the selection (it then gives the panel focus) until it arrives:
  // a click on the selection chip in that time overrules it.
  const addsStarted = new Set(), addsOverruled = new Set();
  let savedChips = JSON.stringify(chipChoices());
  input.value = saved.drafts ? "" : saved.draft || "";
  // Text and attachments follow the same chat. Until the host accepts Send, save
  // the original alongside any further typing, including across a webview reload.
  const drafts = new Map(Object.entries(saved.drafts || Object.fromEntries(saved.noteDrafts || [])));
  if (!saved.drafts && saved.noteChat && saved.draft) {
    drafts.set(saved.noteChat, saved.draft);
    input.value = "";
  }
  /** @type {Map<string, {id: string, text: string, later?: string, target?: string}>} */
  const pendingDrafts = new Map(saved.pendingDrafts || []);
  const inherited = new Set(pendingDrafts.keys());
  for (const [key, pending] of pendingDrafts) {
    if (pending.later) drafts.set(key, pending.later);
    else drafts.delete(key);
  }
  let draftSequence = saved.draftSequence || 0;
  const receivedEdits = new Set(saved.receivedEdits || []);
  /** @param {string} first @param {string} rest */
  function joinDraft(first, rest) { return first && rest ? first + "\n\n" + rest : first || rest; }
  /** Move type-ahead only when the host has replaced a deleted chat.
   * @param {string} id */
  function takeDraft(id) {
    const current = state?.chat.id === id;
    const text = current ? input.value : drafts.get(id);
    if (current) input.value = "";
    drafts.delete(id);
    return text || "";
  }
  /** @param {string} target @param {string} text */
  function restoreDraft(target, text) {
    if (state?.chat.id === target) {
      input.value = joinDraft(text, input.value);
      autosize();
    } else drafts.set(target, joinDraft(text, drafts.get(target) || ""));
  }
  /** @type {Set<string>} */
  let reportedDrafts = new Set();
  function saveDraft() {
    if (!state) return;
    const chat = state.chat.id;
    if (input.value) drafts.set(chat, input.value); else drafts.delete(chat);
    const stored = new Map(drafts);
    for (const [key, pending] of pendingDrafts) stored.set(key, joinDraft(pending.text, stored.get(key) || ""));
    const chips = chipChoices();
    savedChips = JSON.stringify(chips);
    vscode.setState({ drafts: Object.fromEntries(stored), draft: stored.get(chat) || "",
      receivedEdits: [...receivedEdits], draftSequence, pendingDrafts: [...pendingDrafts].map(([key, item]) => [key, { ...item, later: drafts.get(key) }]), chips });
    // The host needs only IDs for draft-only navigation, including the interval
    // between clearing the composer and receiving an admission decision.
    const ids = new Set([...stored.keys()]);
    for (const [key, pending] of pendingDrafts) if (pending.target) {
      ids.delete(key);
      ids.add(pending.target);
    }
    if (ids.size !== reportedDrafts.size || [...ids].some(id => !reportedDrafts.has(id))) {
      reportedDrafts = ids;
      vscode.postMessage({ type: "draftPresence", ids: [...ids] });
    }
  }
  /** The receipt still names the original chat, even after a focus refresh
   * moves its attachments and type-ahead to a new chat. @param {string} chatId @param {string} target */
  function moveDraft(chatId, target) {
    const pending = pendingDrafts.get(chatId);
    if (pending) pending.target = target;
    clearPendingSend(chatId);
    const text = takeDraft(chatId);
    if (text) restoreDraft(target, text);
    saveDraft();
  }
  /** @param {string} chatId @param {string} id @param {string} text @param {boolean} queued @param {boolean} [note] */
  function beginPendingSend(chatId, id, text, queued, note = false) {
    if (!state || !chatId || !text) return;
    if (reveal.timer && reveal.pending && (!reveal.pending.busy || reveal.pending.finishing)) flushReveal();
    const now = Date.now();
    const curItems = Array.isArray(state.chat?.items) ? state.chat.items : [];
    let baseLastUserKey = "";
    for (let i = curItems.length - 1; i >= 0; i--) {
      if (curItems[i]?.kind === "user") { baseLastUserKey = String(curItems[i].key || ""); break; }
    }
    pendingSends.set(chatId, {
      id, text, queued, note, startedAt: now,
      baseItemsKey: String(state.chat?.itemsKey || ""),
      baseItemCount: curItems.length,
      baseLastUserKey,
      baseSteerCount: Array.isArray(state.steers) ? state.steers.length : 0,
    });
    if (!queued) turnClocks.set(chatId, { turnStartedAt: now, hostStartedAt: 0, statusStartedAt: now });
    if (state.chat.id === chatId && !state.setup && !state.settings && !state.projects) {
      stickToBottom = true;
      transcriptVer++;
      renderTranscript();
    }
  }
  /** @param {string} chatId @param {string} [id] */
  function clearPendingSend(chatId, id = "") {
    const cur = pendingSends.get(chatId);
    if (!cur || (id && cur.id !== id)) return;
    pendingSends.delete(chatId);
    if (!state?.busy || state.chat?.id !== chatId) turnClocks.delete(chatId);
    if (!inApplyState && state?.chat?.id === chatId && !state.setup && !state.settings && !state.projects) {
      transcriptVer++;
      renderTranscript();
    }
  }
  /** @param {any} message */
  function reconcilePendingSend(message) {
    const chatId = message?.chat?.id;
    const pending = chatId ? pendingSends.get(chatId) : null;
    if (!pending) return;
    const items = Array.isArray(message.chat.items) ? message.chat.items : [];
    if (pending.queued) {
      const steers = Array.isArray(message.steers) ? message.steers : [];
      if (steers.length > pending.baseSteerCount || !message.busy
        || (!pendingDrafts.has(chatId) && (steers.includes(pending.text) || (pending.baseItemsKey && message.chat.itemsKey && message.chat.itemsKey !== pending.baseItemsKey)))) {
        if (pending.text) bornInTranscript.set("q:" + pending.text, -Infinity);
        pendingSends.delete(chatId);
      }
      return;
    }
    let lastUserKey = "";
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]?.kind === "user") { lastUserKey = String(items[i].key || ""); break; }
    }
    const committedUser = (!!lastUserKey && lastUserKey !== pending.baseLastUserKey)
      || (items.length > pending.baseItemCount && items.slice(pending.baseItemCount).some((/** @type {any} */ i) => i.kind === "user"));
    if (committedUser || (!message.busy && !pendingDrafts.has(chatId)) || message.setup || message.settings || message.projects) {
      if (committedUser && lastUserKey) bornInTranscript.set("i:" + lastUserKey, -Infinity);
      pendingSends.delete(chatId);
    }
  }
  /** @param {string} chatId */
  function submitting(chatId) {
    return pendingDrafts.has(chatId) || [...pendingDrafts.values()].some(item => item.target === chatId);
  }
  /** @param {any} fields @param {{showPending?: boolean, displayText?: string}} [ui] */
  function submitDraft(fields, ui = {}) {
    const chatId = state.chat.id;
    if (submitting(chatId)) return;
    const draftId = Date.now().toString(36) + "-" + (++draftSequence);
    const raw = input.value;
    pendingDrafts.set(chatId, { id: draftId, text: raw });
    clearBox();
    if (ui.showPending) {
      beginPendingSend(chatId, draftId, ui.displayText || raw.trim() || "(See what I've attached.)", !!state.busy, false);
    }
    vscode.postMessage({ ...fields, composer: state.composer, editorVersion: editor.version, draftId, chatId, visualIds: state.visualIds || [] });
  }
  /** @param {any} result */
  function settleDraft(result) {
    const pending = pendingDrafts.get(result.chatId);
    if (!pending || result.draftId !== pending.id) return;
    pendingDrafts.delete(result.chatId);
    inherited.delete(result.chatId);
    if (!result.accepted) {
      clearPendingSend(result.chatId, result.draftId);
      const target = pending.target || result.target || result.chatId;
      restoreDraft(target, target === result.chatId ? pending.text : joinDraft(pending.text, takeDraft(result.chatId)));
      saveDraft();
      if (reveal.pending) flushReveal();
      return;
    }
    saveDraft();
  }

  // ---------------------------------------------------------------- markdown --

  /** @param {string} text */
  function escape(text) {
    return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  const PATHLIKE = /^(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,8}(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L?\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?)?$|^(?:[\w.-]+\/)+[\w.-]+(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L?\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?)?$/i;
  const FILE_URL_RE = /^file:\/\/[^\x00-\x1f\s"'<>`]+$/i;

  /** Code block languages that are a shell's: their blocks get Paste in terminal. */
  const SHELL_LANGS = new Set(["powershell", "ps", "ps1", "pwsh", "posh", "bash", "sh", "shell", "zsh", "console", "terminal", "cmd", "bat", "batch"]);
  /** Code block languages rendered in Solder Live Preview. */
  const PREVIEW_LANGS = new Set(["html", "htm", "svg", "md", "markdown"]);
  const PREVIEW_EXT_RE = /\.(?:html?|svg|md|markdown)$/i;
  const LOCALHOST_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(?::\d{2,5})?(?:\/[^\x00\s"'<>`)\]}]*)?$/i;
  const LOCALHOST_BARE_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(?::\d{2,5})?(?:\/[^\x00\s"'<>`)\]}]*)?/gi;

  /** Whether a non-http(s) Markdown link target is a safe file/path reference (blocks javascript:, command:, vscode:, etc.). @param {string} address */
  function isSafePathTarget(address) {
    const raw = String(address || "").trim();
    if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return false;
    if (/^solder:(?:help|docs|reference)$/i.test(raw)) return true;
    if (/^file:\//i.test(raw)) return true;
    if (/^[a-z]:[\\/]/i.test(raw)) return true;
    if (/^[\\/]{2}[.?][\\/]/.test(raw)) return false;
    if (/^(?:javascript|vbscript|data|command|vscode|vscode-insiders|blob|about|http|https|mailto|tel|sms|ftp|ftps|ssh|git|ws|wss|chrome|edge|ms-[a-z0-9-]+):/i.test(raw)) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return false;
    if (/^[a-z][a-z0-9+.-]+:/i.test(raw)) {
      return /^[a-z0-9._+-]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:#L?\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?)?$/i.test(raw);
    }
    return true;
  }

  /** Split a path or `file://` link into `{ path, line?, column?, endLine?, endColumn? }`. @param {string} raw */
  function splitPathRef(raw) {
    let text = String(raw || "").trim();
    const isFileUrl = /^file:/i.test(text);
    /** @type {number | undefined} */ let line;
    /** @type {number | undefined} */ let column;
    /** @type {number | undefined} */ let endLine;
    /** @type {number | undefined} */ let endColumn;
    const hashAt = text.indexOf("#");
    if (hashAt > 0) {
      const frag = text.slice(hashAt + 1);
      const lm = /^L(\d+)(?:[C:](\d+))?(?:-L?(\d+)(?:[C:](\d+))?)?$/i.exec(frag)
        || /^(\d+)(?:[:,](\d+))?(?:-(\d+)(?:[:,](\d+))?)?$/.exec(frag);
      if (lm) {
        line = Number(lm[1]);
        if (lm[2]) column = Number(lm[2]);
        if (lm[3]) endLine = Number(lm[3]);
        if (lm[4]) endColumn = Number(lm[4]);
        text = text.slice(0, hashAt);
      } else if (isFileUrl) {
        text = text.slice(0, hashAt);
      }
    }
    if (isFileUrl) {
      const qAt = text.indexOf("?");
      if (qAt > 0) text = text.slice(0, qAt);
    }
    if (line === undefined) {
      const cm = /^(.+?):(\d+)(?::(\d+))?(?:-(\d+)(?::(\d+))?)?$/.exec(text);
      if (cm && !/^[a-z]$/i.test(cm[1]) && !/^file:\/+$/i.test(cm[1])) {
        text = cm[1];
        line = Number(cm[2]);
        if (cm[3]) column = Number(cm[3]);
        if (cm[4]) endLine = Number(cm[4]);
        if (cm[5]) endColumn = Number(cm[5]);
      }
    }
    return { path: text, line, column, endLine, endColumn };
  }

  /** Inline Markdown on one escaped line. @param {string} raw */
  function inline(raw) {
    const codes = [];
    let text = raw.replace(/`([^`\n]+)`/g, (_m, code) => {
      codes.push(code);
      return `\u0000${codes.length - 1}\u0000`;
    });
    const emphasis = (/** @type {string} */ s) => s
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
    // Links are set aside first, so a link's address keeps its underscores and stars (only its label is formatted).
    const links = [];
    // Code inside a link is the link's own: plain code in its label (never a second, file link inside it), and its
    // backticks kept as text in its address (never markup inside an attribute).
    const codeIn = (/** @type {string} */ s, /** @type {"tag" | "text" | "bare"} */ as) => s.replace(/\u0000(\d+)\u0000/g, (m, n) => {
      const code = codes[Number(n)];
      if (code === undefined) return m;
      return as === "tag" ? `<code>${escape(code)}</code>` : as === "text" ? escape("`" + code + "`") : escape(code);
    });
    text = escape(text).replace(/\[([^\]\n]+)\]\((?:&lt;((?:(?!&lt;|&gt;)[^\n])+)&gt;|((?:[^()\s]|\([^()\s]*\))+))\)/g, (_m, label, angleHref, plainHref) => {
      const address = codeIn(angleHref ?? plainHref, "text");
      links.push(LOCALHOST_URL_RE.test(address)
        ? `<a href="#" class="local-link" data-local-url="${address}" title="Open ${address} in VS Code's Integrated Browser">${codeIn(emphasis(label), "tag")}</a>`
        : /^https?:\/\//i.test(address)
          ? `<a href="${address}" title="${address}">${codeIn(emphasis(label), "tag")}</a>`
          : isSafePathTarget(address)
            ? `<a href="#" class="path-link" data-path="${address}"><code class="path">${codeIn(label, "bare")}</code></a>`
            : codeIn(emphasis(label), "tag"));
      return `\u0001${links.length - 1}\u0001`;
    });
    // Bare localhost dev-server URLs in prose open directly in VS Code's Integrated Browser.
    text = text.replace(LOCALHOST_BARE_RE, (match) => {
      const cleaned = match.replace(/[.,;:!?'")\]}>]+$/g, "");
      const trail = match.slice(cleaned.length);
      if (!LOCALHOST_URL_RE.test(cleaned)) return match;
      links.push(`<a href="#" class="local-link" data-local-url="${cleaned}" title="Open ${cleaned} in VS Code's Integrated Browser">${cleaned}</a>`);
      return `\u0001${links.length - 1}\u0001${trail}`;
    });
    text = emphasis(text).replace(/\u0001(\d+)\u0001/g, (m, n) => links[Number(n)] ?? m);
    return text.replace(/\u0000(\d+)\u0000/g, (m, n) => {
      const code = codes[Number(n)];
      if (code === undefined) return m; // NULs in the text itself (a model can send them), not a placeholder
      const trimmed = code.trim();
      if (LOCALHOST_URL_RE.test(trimmed)) return `<a href="#" class="local-link" data-local-url="${escape(trimmed)}" title="Open ${escape(trimmed)} in VS Code's Integrated Browser"><code>${escape(code)}</code></a>`;
      return (PATHLIKE.test(trimmed) || FILE_URL_RE.test(trimmed)) ? `<a href="#" class="path-link" data-path="${escape(trimmed)}"><code class="path">${escape(code)}</code></a>` : `<code>${escape(code)}</code>`;
    });
  }

  const MAX_QUOTE_DEPTH = 8;
  /** Markdown → safe HTML (everything is escaped first; no raw HTML passes through). @param {string} source @param {number} [depth] how many quotes deep */
  function markdown(source, depth = 0) {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let i = 0;
    /** @type {string[]} */
    let paragraph = [];
    const flush = () => { if (paragraph.length) { out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`); paragraph = []; } };
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
      if (fence) {
        flush();
        // The block ends at a line of the same marks alone, at least as many as opened it. A line that only starts
        // with them (```js inside a heredoc, say) is still code: ending there would cut what Copy takes short.
        const closes = new RegExp("^\\s*" + (fence[1][0] === "`" ? "`" : "~") + "{" + fence[1].length + ",}\\s*$");
        const body = [];
        i++;
        while (i < lines.length && !closes.test(lines[i])) body.push(lines[i++]);
        i++;
        // A shell's code gets Paste in terminal too: into VS Code's terminal, for you to run (it never presses Enter).
        // HTML and SVG blocks get Preview: rendered in Solder's offline Live Preview tab.
        const lang = fence[2].toLowerCase();
        const shell = SHELL_LANGS.has(lang);
        const previewable = !shell && PREVIEW_LANGS.has(lang);
        out.push(`<pre${shell ? ' class="shell"' : previewable ? ' class="previewable"' : ""}>` +
          `<div class="code-acts">` +
          `${shell ? `<button class="paste" title="Paste into the terminal, to run it yourself (Enter runs it)">Paste in terminal</button>` : previewable ? `<button class="preview-code" data-lang="${escape(lang)}" title="Render this snippet in Solder Live Preview">Preview</button>` : ""}` +
          `<button class="save" data-lang="${escape(fence[2])}" title="Save code block to a file">Save</button><button class="copy">Copy</button>` +
          `</div><code>${escape(body.join("\n"))}</code></pre>`);
        continue;
      }
      const heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) { flush(); out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`); i++; continue; }
      if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { flush(); out.push("<hr>"); i++; continue; }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        flush();
        const cells = (/** @type {string} */ row) => {
          const trimmed = row.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1");
          /** @type {string[]} */
          const outCells = [];
          let cur = "";
          let ticks = 0;
          for (let k = 0; k < trimmed.length; k++) {
            const ch = trimmed[k];
            if (ch === "`") {
              let run = 1;
              while (trimmed[k + run] === "`") run++;
              ticks = ticks === 0 ? run : ticks === run ? 0 : ticks;
              cur += trimmed.slice(k, k + run);
              k += run - 1;
            } else if (!ticks && ch === "\\" && trimmed[k + 1] === "|") {
              cur += "|";
              k++;
            } else if (!ticks && ch === "|") {
              outCells.push(cur.trim());
              cur = "";
            } else {
              cur += ch;
            }
          }
          outCells.push(cur.trim());
          return outCells;
        };
        const head = cells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
        out.push(`<div class="table-wrap"><button class="table-copy" title="Copy table for Excel (tab-separated)">Copy for Excel</button>` +
          `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("") + "</tbody></table></div>");
        continue;
      }
      const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (item) {
        flush();
        const ordered = /\d/.test(item[2]);
        const startNum = ordered ? parseInt(item[2], 10) : 1;
        const items = [];
        while (i < lines.length) {
          const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (m) { items.push({ depth: m[1].length >= 2 ? 1 : 0, text: m[3] }); i++; continue; }
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) { items[items.length - 1].text += " " + lines[i].trim(); i++; continue; }
          break;
        }
        let html = ordered ? (startNum > 0 && startNum !== 1 ? `<ol start="${startNum}">` : "<ol>") : "<ul>";
        let depth = 0;
        for (const it of items) {
          if (it.depth > depth) html += "<ul>";
          if (it.depth < depth) html += "</ul>";
          depth = it.depth;
          html += `<li>${inline(it.text)}</li>`;
        }
        if (depth) html += "</ul>";
        out.push(html + (ordered ? "</ol>" : "</ul>"));
        continue;
      }
      // Quotes nest a few deep; past that the marks are just text (a line of thousands of > would otherwise run the
      // renderer out of stack, and the chat would stop drawing).
      if (depth < MAX_QUOTE_DEPTH && /^\s*>\s?/.test(line)) {
        flush();
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
        out.push(`<blockquote>${markdown(quote.join("\n"), depth + 1)}</blockquote>`);
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      paragraph.push(line);
      i++;
    }
    flush();
    return out.join("");
  }

  // --------------------------------------------------------------- rendering --

  // ------------------------------------------------------------- entrances --
  // The transcript is re-rendered whole on every state, so an element can't just animate when it's created: it
  // would replay each time. Things that should arrive with a little motion carry data-enter="key"; a key seen for
  // the first time gets .enter, and keeps it (with its age in --age, so the animation carries on rather than
  // restarting) for ENTER_MS. Keys: i: an item, d: a step's finished mark, o: an opened output, t: a steer,
  // q: a queued message, s: the status line, w: the welcome.

  const ENTER_MS = 1000;
  /** @type {Map<string, number>} */
  const bornInTranscript = new Map();
  /** @type {Map<string, number>} */
  const bornInComposer = new Map();

  /** @param {HTMLElement} root @param {Map<string, number>} born @param {boolean} quiet nothing animates but the welcome */
  function entrances(root, born, quiet) {
    const now = performance.now();
    const els = /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll("[data-enter]"));
    let fresh = 0;
    for (const el of els) if (!born.has(String(el.dataset.enter)) && String(el.dataset.enter).startsWith("i:")) fresh++;
    const bulkItems = quiet || fresh > 4; // a whole chat changed at once (chat switch or compaction): no row parade
    const present = new Set();
    for (const el of els) {
      const key = String(el.dataset.enter);
      present.add(key);
      // Never let fresh > 4 suppress d: checkmark pop/draw transitions during an active turn.
      const suppress = key.startsWith("w:") ? false
        : key.startsWith("d:") ? quiet
        : bulkItems;
      if (!born.has(key)) born.set(key, suppress ? -Infinity : now);
      const age = now - Number(born.get(key));
      if (age < ENTER_MS) {
        el.classList.add("enter");
        if (age >= 1) el.style.setProperty("--age", `-${Math.round(age)}ms`);
      } else {
        el.classList.remove?.("enter");
        el.style.removeProperty?.("--age");
      }
    }
    for (const key of [...born.keys()]) if (!present.has(key)) born.delete(key);
  }

  /** Restarts a one-shot animation class. @param {Element | null} el @param {string} name */
  function replay(el, name) {
    if (!el) return;
    el.classList.remove(name);
    void (/** @type {HTMLElement} */ (el).offsetWidth);
    el.classList.add(name);
  }

  // ---------------------------------------------------------- accessibility --
  // The transcript is a quiet log; what a screen reader should hear is said here, once, in short.

  /** @type {string[]} */
  let toAnnounce = [];
  /** @type {any} */
  let announceTimer = null;
  /** Says something through the status region (emptied first, so the same words can be said twice). @param {string} text */
  function announce(text) {
    if (!text) return;
    toAnnounce.push(text);
    if (announceTimer) return;
    $("announce").textContent = "";
    announceTimer = setTimeout(() => { $("announce").textContent = toAnnounce.join(" "); toAnnounce = []; announceTimer = null; }, 80);
  }

  /** What identifies an element across a redraw, most specific first. */
  const FOCUS_KEYS = ["data-mem", "data-step", "data-chip", "data-stab", "data-field", "data-docs-about", "data-about", "data-pick-model", "data-sact", "data-setup",
    "data-action", "data-switch", "data-preview-file", "data-review", "data-undo", "data-undo-task", "data-review-task", "data-preview", "data-turn", "data-unsteer", "data-model", "data-open", "id"];

  /**
   * Runs a redraw of root; if it replaced the focused element, focus goes to its new copy (or to fallback).
   * @param {HTMLElement} root @param {() => void} redraw @param {HTMLElement} [fallback]
   */
  function keepFocus(root, redraw, fallback) {
    const was = /** @type {HTMLElement | null} */ (document.activeElement);
    if (!was || was === document.body || !root.contains(was)) { redraw(); return; }
    let selector = "";
    if (was.dataset.sfield) selector = `[data-sfield="${CSS.escape(was.dataset.sfield)}"][data-value="${CSS.escape(String(was.dataset.value))}"]`;
    else {
      const key = FOCUS_KEYS.find((k) => was.hasAttribute(k));
      if (key) selector = `[${key}="${CSS.escape(was.getAttribute(key) || "")}"]` + (was.hasAttribute("data-index") ? `[data-index="${CSS.escape(String(was.dataset.index))}"]` : "");
    }
    const field = /** @type {HTMLInputElement} */ (was);
    /** @type {[number, number] | null} */
    let range = null;
    try { if (typeof field.selectionStart === "number") range = [field.selectionStart, Number(field.selectionEnd)]; } catch { /* not a text field */ }
    redraw();
    if (was.isConnected) return;
    const found = /** @type {HTMLElement | null} */ (selector ? root.querySelector(selector) : null);
    const next = found || fallback;
    if (!next) return;
    next.focus({ preventScroll: true });
    if (range && found) { try { /** @type {HTMLInputElement} */ (found).setSelectionRange(range[0], range[1]); } catch { /* not a text field */ } }
  }

  /** An answer as plain words, for the status region. @param {string} text */
  function plain(text) {
    const div = document.createElement("div");
    div.innerHTML = renderedOnce(text);
    for (const btn of div.querySelectorAll(".copy, .paste, .preview-code, .save, .table-copy")) btn.remove();
    for (const block of div.querySelectorAll("p, li, h1, h2, h3, h4, pre, tr, th, td, blockquote")) block.append(" ");
    for (const br of div.querySelectorAll("br")) br.replaceWith(" ");
    return (div.textContent || "").replace(/\s+/g, " ").trim();
  }

  /** A chat's items with folded turns opened out. @param {any[]} items @returns {any[]} */
  function flatItems(items) {
    return items.flatMap((item) => item.kind === "fold" ? item.items : [item]);
  }

  /** What changed between two states that a screen reader should hear. @param {any} was @param {any} now */
  function announceChanges(was, now) {
    if (!was || now.setup || was.chat.id !== now.chat.id) return;
    if (now.busy && !was.busy) announce("Working…");
    if (was.chat.items === now.chat.items) return;
    /** @type {Map<string, any>} */
    const before = new Map();
    const answers = new Set();
    for (const item of flatItems(was.chat.items)) {
      if (item.kind === "step") before.set(item.id, item);
      else if (item.kind === "answer") answers.add(item.text);
    }
    for (const item of flatItems(now.chat.items)) {
      if (item.kind !== "step" || item.pending) continue;
      const old = before.get(item.id);
      if (!old || old.pending) {
        if (item.name === "run" && item.runStatus) {
          const what = item.explanation || item.label;
          announce(what ? `${item.runStatus}: ${what}` : item.runStatus);
        } else announce((isRealStepFailure(item) ? "Failed: " : "") + (item.summary || item.label));
      } else if (item.undone && !old.undone) announce("Undone: " + (item.summary || item.label));
    }
    // a whole chat that shifted at once (a summary) isn't read out again
    const fresh = flatItems(now.chat.items).filter((/** @type {any} */ i) => i.kind === "answer" && !answers.has(i.text));
    if (fresh.length && fresh.length <= 2) announce("Solder: " + plain(fresh[fresh.length - 1].text));
    const asked = new Set(was.approvals.map((/** @type {any} */ a) => a.id));
    for (const a of now.approvals) {
      if (asked.has(a.id)) continue;
      if (a.kind === "ask_user" || a.name === "ask_user") {
        announce(a.total > 1 ? `Question ${a.index} of ${a.total}` : "Question");
      } else {
        announce("Approval needed: " + a.label);
      }
    }
  }

  const ICONS = {
    image: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="m3 11.5 3.2-3.2 2.3 2.3 1.6-1.6 3.4 3.4"/><circle cx="10.5" cy="6" r="1"/></svg>`,
    pencil: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.6 3.4l2 2L6 12H4v-2zM9.4 4.6l2 2"/></svg>`,
    clip: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.9 4.6 6.2 9.3a1.3 1.3 0 0 0 1.9 1.9l4.6-4.7a2.6 2.6 0 0 0-3.7-3.7L4.3 7.5a3.9 3.9 0 0 0 5.5 5.5l3.6-3.6"/></svg>`,
    clipboard: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5h-2v10h9v-10h-2M5.5 2.5h5v2h-5zM5.5 7.5h5M5.5 10h3.5"/></svg>`,
    terminal: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5 6.5 8 3 11.5M8 11.5h5"/></svg>`,
    preview: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M2 6h12"/></svg>`,
    bin: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 5h9M6.5 5V3.5h3V5M5 5l.6 7.5h4.8L11 5"/></svg>`,
    check: `<svg viewBox="0 0 16 16" aria-hidden="true"><path pathLength="1" d="M4.2 8.4 6.9 11l4.9-5.8"/></svg>`,
    cross: `<svg viewBox="0 0 16 16" aria-hidden="true"><path pathLength="1" d="M5 5l6 6M11 5l-6 6"/></svg>`,
    undo: `<svg viewBox="0 0 16 16" aria-hidden="true"><path pathLength="1" d="M5.5 6.5h4a2.6 2.6 0 0 1 0 5.2H7.5M7.6 4.4 5.5 6.5l2.1 2.1"/></svg>`,
    review: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h4.2v9H3zM8.8 3.5H13v9H8.8zM4.6 6.5h1M4.6 9h1M10.2 6.5h1.4M10.9 5.8v1.4"/></svg>`,
    more: `<svg class="more" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`,
    clock: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 5v3l2 1.3M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z"/></svg>`,
    alert: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 4.8v3.6M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z"/><circle cx="8" cy="11" r="0.85"/></svg>`,
    pause: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.6 6v4M9.4 6v4M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z"/></svg>`,
    shield: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 13 3.8V8c0 3-2.2 5.1-5 6.2C5.2 13.1 3 11 3 8V3.8z"/></svg>`,
    search: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.4 10.4 13.6 13.6M11.6 7.1a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z"/></svg>`,
    edit: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.2 12.8 6l-6.6 6.6H3.4V9.8zM8.6 4.6l2.8 2.8"/></svg>`,
    triangle: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.6 14.2 13.2H1.8zM8 6.6v3.2"/><circle cx="8" cy="11.4" r="0.8"/></svg>`,
    // Solder's mark (media/solder.svg): a pad, the S-shaped trace, and the joint at its end
    solder: `<svg viewBox="0 0 24 24" aria-hidden="true"><path class="trace" pathLength="1" d="M16.3 5.5H9.6L7.4 7.7v1.8l2.2 2.2h4.6l2.2 2.2v1.6l-2.2 2.2H7.7"/>` +
      `<circle class="pad" cx="16.4" cy="5.5" r="1.7"/><circle class="end" cx="7.6" cy="17.7" r="1.9"/></svg>`,
  };

  let focusInput = false; // leaving settings or setup: the cursor goes back to the box
  let awayFromChat = false; // settings or setup is showing in the chat's place

  let readOnlyShown = "";
  /** Read-only mode's strip under the bar, with Enable tools (redrawn only when it changes, so it's announced once). */
  function renderReadOnly() {
    const strip = $("read-only");
    const html = !state.readOnly ? "" : `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>` +
      (state.readOnlyLocked ? `<span class="msg"><b>Read-only mode</b>, set by your organization: Solder can look, not change files or run commands.</span>`
        : `<span class="msg"><b>Read-only mode</b>: Solder can look, not change files or run commands.</span><button class="link-button primary" data-action="allowChanges" title="Lets Solder change files. Tool chats can then ask to run commands, each after your approval.">Enable tools</button>`);
    if (html === readOnlyShown) return;
    readOnlyShown = html;
    strip.classList.toggle("hidden", !html);
    strip.innerHTML = html;
  }

  function render() {
    if (!state) return;
    // The Projects screen shows in the chat's place as Settings does (never over the setup or the settings).
    const projects = !state.setup && !state.settings && state.projects ? state.projects : null;
    $("chat-title-text").textContent = state.setup ? "Set up Solder" : state.settings ? "Settings" : projects ? (projects.page ? projects.page.name : "Projects") : state.chat.title;
    // An open dropdown follows the chats (a pin, rename or project move), keeping its focus (never tearing down mid-drag).
    if (!$("chat-menu").classList.contains("hidden") && !dragChat) keepFocus($("chat-menu"), renderChatMenu);
    // The project this chat is in, before its title (Work › Fix the build), so it shows without opening anything. Not on
    // the other screens, whose title is their own.
    const crumb = $("chat-project");
    const inProject = !state.setup && !state.settings && !projects && state.project ? state.project : null;
    crumb.classList.toggle("hidden", !inProject);
    $("chat-project-sep").classList.toggle("hidden", !inProject);
    $("btn-new").title = inProject ? "New chat (outside this project) — use the arrow beside it for a project chat" : "New chat";
    if (inProject) {
      const html = `${P_FOLDER}<span>${escape(inProject.name)}</span>`;
      if (crumb.innerHTML !== html) crumb.innerHTML = html;
      crumb.dataset.ppage = inProject.path;
      crumb.title = `This chat is in the project ${inProject.name}. Click to open the project.`;
      crumb.setAttribute("aria-label", `Project: ${inProject.name}. Open the project.`);
    }
    document.body.classList.toggle("in-setup", !!state.setup || !!state.settings || !!projects);
    document.body.classList.toggle("in-settings", !state.setup && (!!state.settings || !!projects));
    document.body.classList.toggle("in-projects", !!projects);
    // The title is the chats menu, except in Settings and Projects (it closes them) and the guided setup (it's only a title).
    const title = $("chat-title");
    title.title = state.setup ? "" : state.settings ? "Close the settings" : projects ? (projects.page ? "Back to all projects" : "Back to the chat") : "Your chats";
    $("btn-done").title = projects ? "Back to the chat" : "Close the settings";
    if (state.setup || state.settings || projects) title.removeAttribute("aria-haspopup"); else title.setAttribute("aria-haspopup", "menu");
    document.body.classList.toggle("busy", !!state.busy && !state.setup);
    renderBrain();
    if (!state.settings || state.setup) clearMemoryPage();
    renderReadOnly();
    // The setup and settings screens draw into the transcript's place: the chat is redrawn whole afterwards.
    if (!state.settings) { pendingKey = null; seenRejections.clear(); }
    if (state.setup) { shownParts = []; transcriptCache = ""; awayFromChat = true; renderSetup(); updateToBottom(); return; }
    if (state.settings) { shownParts = []; transcriptCache = ""; awayFromChat = true; shownProjects = ""; shownProjectsShape = ""; renderSettings(); updateToBottom(); return; }
    if (projects) { shownParts = []; transcriptCache = ""; awayFromChat = true; settingsShape = ""; settingsTabShown = ""; renderProjects(); updateToBottom(); return; }
    shownProjects = "";
    shownProjectsShape = "";
    // Back from settings or setup: the chat was redrawn from nothing, so it opens at its end, not its start.
    if (awayFromChat) { awayFromChat = false; stickToBottom = true; transcriptCache = ""; }
    settingsShape = "";
    settingsTabShown = "";
    setupDraft = null;
    setupShown = "";
    renderTranscript();
    renderComposer();
    if (focusInput) { focusInput = false; input.focus(); }
  }

  let brainTimer = 0;
  function renderBrain(action = "") {
    const button = $("btn-memory"), flash = $("memory-flash"), badge = $("memory-badge"), brain = state.brain;
    if (!brain) return;
    if (button.dataset.context !== brain.context || action) {
      clearTimeout(brainTimer);
      flash.textContent = action;
      if (action) brainTimer = window.setTimeout(() => { flash.textContent = ""; renderBrain(); }, 2300);
      button.dataset.context = brain.context;
    }
    button.dataset.mode = brain.mode;
    if (badge) {
      const count = Number(brain.pendingCount || 0);
      badge.textContent = count > 99 ? "99+" : count > 0 ? String(count) : "";
      badge.classList.toggle("hidden", count <= 0);
    }
    button.title = "Brain · " + (flash.textContent ? flash.textContent + " · " : "") + brain.label + ". Open Memory settings";
    button.setAttribute("aria-label", button.title);
  }

  // Brain UI state inside Settings -> Memory (never persisted in webview state).
  let brainContext = "", brainLastFolder = "", brainReqSeq = 0, brainSearchTimer = 0, brainRevision = -1;
  let brainOverviewReqId = 0, brainReadReqId = 0, brainTimelineReqId = 0, brainMaintReqId = 0;
  let brainViewGen = 0, brainWasOff = false;
  let brainFolderJustChanged = false, brainMemoryTabNotified = false;
  let brainSubTab = "pages", brainScope = "all", brainQuery = "", brainNotice = "", brainNoticeKind = "";
  let brainOverview = /** @type {any} */ (null);
  let brainActivePage = /** @type {any} */ (null);
  let brainDraft = /** @type {any} */ (null);
  let brainEditing = false;
  let brainTimeline = /** @type {any[]} */ ([]);
  let brainTimelineIssues = /** @type {[string, string][]} */ ([]);
  let brainTimelineNextStart = /** @type {number | null} */ (null);
  let brainTimelineTotal = 0;
  let brainLoadError = "";
  let brainMaintItems = /** @type {any[]} */ ([]);
  let brainBusyAction = "";
  let brainBusyReqId = 0;
  /** @type {Record<string, string>} */
  const BRAIN_BUSY = {
    save: "Saving…",
    archive: "Archiving…",
    restore: "Restoring…",
    startMaintenance: "Running maintenance…",
    embedNow: "Embedding…",
    rebuildCatalogs: "Rebuilding catalogs…",
    importLegacyPersonal: "Importing…",
    queueChat: "Queueing…",
  };

  function isMemoryEnabled() {
    const v = state?.settings?.automaticMemory;
    return v === "on" || v === true;
  }

  function invalidateBrainReads() {
    brainViewGen++;
    brainReadReqId = ++brainReqSeq;
  }

  function clearMemoryPage() {
    clearTimeout(brainSearchTimer);
    brainContext = "";
    brainMemoryTabNotified = false;
    brainActivePage = null;
    brainDraft = null;
    brainEditing = false;
    brainLoadError = "";
    brainBusyAction = "";
    brainBusyReqId = 0;
    invalidateBrainReads();
  }

  /** @param {string} action @param {Record<string, any>} [extra] */
  function postBrainUI(action, extra = {}) {
    const reqId = ++brainReqSeq;
    if (action === "overview" || action === "list") brainOverviewReqId = reqId;
    else if (action === "read") brainReadReqId = reqId;
    else if (action === "timeline") brainTimelineReqId = reqId;
    else if (action === "maintenance") brainMaintReqId = reqId;
    vscode.postMessage({ type: "brainUI", reqId, action, ...extra });
    return reqId;
  }

  function syncMemoryPage(redrawn = false) {
    if (settingsTab !== "memory" || !state.brain) { clearMemoryPage(); return; }
    // Gate automatic <brainFolder> scans when Automatic memory is Off; keep folder controls rendered & clickable.
    if (!isMemoryEnabled()) {
      const nextContext = state.brain.context;
      brainContext = nextContext;
      brainLastFolder = String(nextContext.split("|")[0] || "");
      brainRevision = state.brain.revision;
      brainOverview = null;
      brainActivePage = null;
      brainDraft = null;
      brainEditing = false;
      brainLoadError = "";
      brainBusyAction = "";
      brainBusyReqId = 0;
      brainWasOff = true;
      brainOverviewReqId = ++brainReqSeq;
      invalidateBrainReads();
      if (!brainMemoryTabNotified) {
        brainMemoryTabNotified = true;
        vscode.postMessage({ type: "settingsScreen", action: "tab", tab: "memory" });
      }
      drawBrainUI();
      return;
    }
    const turnedOn = brainWasOff;
    brainWasOff = false;
    const wantPage = state.settings?.brainOpenPage;
    if (wantPage) {
      delete state.settings.brainOpenPage;
      brainSubTab = "pages";
      brainDraft = null;
      brainEditing = false;
      brainContext = state.brain.context;
      brainLastFolder = String(brainContext.split("|")[0] || "");
      brainRevision = state.brain.revision;
      if (!brainMemoryTabNotified) {
        brainMemoryTabNotified = true;
        vscode.postMessage({ type: "settingsScreen", action: "tab", tab: "memory" });
      }
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
      postBrainUI("read", { id: wantPage });
      return;
    }
    const nextContext = state.brain.context;
    const nextFolder = String(nextContext.split("|")[0] || "");
    const contextChanged = brainContext !== nextContext || turnedOn;
    const revisionChanged = brainRevision !== state.brain.revision;
    if (contextChanged) {
      const folderChanged = !turnedOn && !!brainLastFolder && brainLastFolder !== nextFolder;
      clearMemoryPage();
      brainContext = nextContext;
      brainLastFolder = nextFolder;
      brainRevision = state.brain.revision;
      brainOverview = null;
      brainTimeline = [];
      brainMaintItems = [];
      if (folderChanged) {
        brainFolderJustChanged = true;
        brainNotice = "";
        brainNoticeKind = "";
      }
      drawBrainUI();
      brainMemoryTabNotified = true;
      vscode.postMessage({ type: "settingsScreen", action: "tab", tab: "memory" });
      if (brainSubTab === "timeline") postBrainUI("timeline");
      else if (brainSubTab === "maintenance") postBrainUI("maintenance");
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
      return;
    }
    if (!revisionChanged) {
      // Same context & revision after a Settings DOM redraw: re-mount existing view without re-scanning SMB!
      if (redrawn && $("memory-page") && !$("memory-page").firstChild) drawBrainUI();
      return;
    }
    if (brainEditing && $("memory-page")?.firstChild) captureBrainDraft();
    brainRevision = state.brain.revision;
    if (brainOverview && $("memory-page") && !$("memory-page").firstChild) drawBrainUI();
    if (!brainMemoryTabNotified) {
      brainMemoryTabNotified = true;
      vscode.postMessage({ type: "settingsScreen", action: "tab", tab: "memory" });
    }
    if (brainSubTab === "timeline") postBrainUI("timeline");
    else if (brainSubTab === "maintenance") postBrainUI("maintenance");
    postBrainUI("overview", { scope: brainScope, query: brainQuery });
  }

  transcript.addEventListener("input", event => {
    if (/** @type {HTMLElement} */ (event.target).id !== "brain-search") return;
    clearTimeout(brainSearchTimer);
    brainQuery = /** @type {HTMLInputElement} */ (event.target).value;
    brainSearchTimer = window.setTimeout(() => postBrainUI("list", { scope: brainScope, query: brainQuery }), 220);
  });

  transcript.addEventListener("click", event => {
    const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-brain]"));
    if (!el || settingsTab !== "memory") return;
    const act = String(el.dataset.brain || "");
    brainNotice = "";
    brainNoticeKind = "";
    if (act === "subtab") {
      invalidateBrainReads();
      brainSubTab = String(el.dataset.val || "pages");
      brainDraft = null;
      brainEditing = false;
      if (brainSubTab === "timeline") postBrainUI("timeline");
      else if (brainSubTab === "maintenance") postBrainUI("maintenance");
      else postBrainUI("list", { scope: brainScope, query: brainQuery });
      drawBrainUI();
      return;
    }
    if (act === "scope") {
      invalidateBrainReads();
      brainScope = String(el.dataset.val || "all");
      brainActivePage = null;
      brainDraft = null;
      brainEditing = false;
      postBrainUI("list", { scope: brainScope, query: brainQuery });
      return;
    }
    if (act === "read") {
      brainDraft = null;
      brainEditing = false;
      postBrainUI("read", { id: el.dataset.id || "" });
      return;
    }
    if (act === "readRev") {
      brainSubTab = "pages";
      brainDraft = null;
      brainEditing = false;
      postBrainUI("read", { id: el.dataset.id || "", revision: el.dataset.rev || "" });
      return;
    }
    if (act === "moreTimeline") {
      if (brainTimelineNextStart !== null) postBrainUI("timeline", { start: brainTimelineNextStart });
      return;
    }
    if (act === "retryOverview") {
      brainLoadError = "";
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
      drawBrainUI();
      return;
    }
    if (act === "back") {
      invalidateBrainReads();
      brainActivePage = null;
      brainDraft = null;
      brainEditing = false;
      drawBrainUI();
      return;
    }
    if (act === "new") {
      invalidateBrainReads();
      const defaultScope = brainOverview?.hasProject ? "project" : "global";
      brainActivePage = { id: "", revision: "", title: "", category: "Knowledge", scope: defaultScope, summary: "", body: "" };
      brainDraft = { title: "", category: "Knowledge", scope: defaultScope, summary: "", body: "" };
      brainEditing = true;
      drawBrainUI();
      return;
    }
    if (act === "edit") {
      invalidateBrainReads();
      brainDraft = brainActivePage
        ? {
          title: brainActivePage.title || "",
          category: brainActivePage.category || "Knowledge",
          scope: brainActivePage.scope || "global",
          summary: brainActivePage.summary || "",
          body: brainActivePage.body || "",
        }
        : null;
      brainEditing = true;
      drawBrainUI();
      return;
    }
    if (act === "cancelEdit") {
      invalidateBrainReads();
      if (!brainActivePage?.id) brainActivePage = null;
      brainDraft = null;
      brainEditing = false;
      drawBrainUI();
      return;
    }
    if (act === "savePage") {
      if (brainBusyAction === "save") return;
      const title = /** @type {HTMLInputElement | null} */ ($("brain-ed-title"))?.value || "";
      const category = /** @type {HTMLInputElement | null} */ ($("brain-ed-cat"))?.value || "Knowledge";
      const scope = /** @type {HTMLSelectElement | null} */ ($("brain-ed-scope"))?.value || brainDraft?.scope || brainActivePage?.scope || "global";
      const summary = /** @type {HTMLInputElement | null} */ ($("brain-ed-summary"))?.value || "";
      const body = /** @type {HTMLTextAreaElement | null} */ ($("brain-ed-body"))?.value || "";
      // Preserve typed draft separately from saved brainActivePage so Cancel restores saved values.
      brainDraft = { title, category, scope, summary, body };
      brainBusyAction = "save";
      brainNotice = BRAIN_BUSY.save;
      brainNoticeKind = "";
      brainBusyReqId = postBrainUI("save", { id: brainActivePage?.id || "", revision: brainActivePage?.revision || "", title, category, scope, summary, body });
      drawBrainUI();
      return;
    }
    if (act === "archive") {
      if (brainBusyAction === "archive") return;
      brainBusyAction = "archive";
      brainNotice = BRAIN_BUSY.archive;
      brainNoticeKind = "";
      brainBusyReqId = postBrainUI("archive", { id: el.dataset.id || "", revision: el.dataset.rev || "" });
      drawBrainUI();
      return;
    }
    if (act === "restore") {
      if (brainBusyAction === "restore") return;
      brainBusyAction = "restore";
      brainNotice = BRAIN_BUSY.restore;
      brainNoticeKind = "";
      brainBusyReqId = postBrainUI("restore", { id: el.dataset.id || "", revision: el.dataset.rev || "", expected: el.dataset.expected || "" });
      drawBrainUI();
      return;
    }
    if (["queueChat", "startMaintenance", "rebuildCatalogs", "embedNow", "importLegacyPersonal"].includes(act)) {
      if (brainBusyAction === act) return;
      captureBrainDraft();
      brainBusyAction = act;
      brainNotice = BRAIN_BUSY[act] || "";
      brainNoticeKind = "";
      brainBusyReqId = postBrainUI(act);
      drawBrainUI();
      return;
    }
    if (["consent", "exportLegacy", "dismissLegacy"].includes(act)) {
      captureBrainDraft();
      postBrainUI(act);
    }
  });

  /** Preserve live inline editor field values in `brainDraft` (without mutating saved `brainActivePage`). */
  function captureBrainDraft() {
    if (!brainEditing || !brainActivePage) return;
    const titleEl = /** @type {HTMLInputElement | null} */ ($("brain-ed-title"));
    const catEl = /** @type {HTMLInputElement | null} */ ($("brain-ed-cat"));
    const scopeEl = /** @type {HTMLSelectElement | null} */ ($("brain-ed-scope"));
    const summaryEl = /** @type {HTMLInputElement | null} */ ($("brain-ed-summary"));
    const bodyEl = /** @type {HTMLTextAreaElement | null} */ ($("brain-ed-body"));
    if (!titleEl && !bodyEl) return;
    const base = brainDraft || brainActivePage;
    brainDraft = {
      title: titleEl ? titleEl.value : (base.title || ""),
      category: catEl ? catEl.value : (base.category || "Knowledge"),
      scope: scopeEl ? scopeEl.value : (base.scope || "global"),
      summary: summaryEl ? summaryEl.value : (base.summary || ""),
      body: bodyEl ? bodyEl.value : (base.body || ""),
    };
  }

  /** @param {any} msg */
  function handleBrainUIMessage(msg) {
    if (!state?.settings || settingsTab !== "memory") return;
    // Drop stale out-of-order responses from an earlier folder or request (synthetic tests omit reqId).
    if (msg.reqId !== undefined) {
      if ((msg.action === "overview" || msg.action === "list") && brainOverviewReqId && msg.reqId !== brainOverviewReqId) return;
      if (msg.action === "read" && brainReadReqId && msg.reqId !== brainReadReqId) return;
      if (msg.action === "timeline" && brainTimelineReqId && msg.reqId !== brainTimelineReqId) return;
      if (msg.action === "maintenance" && brainMaintReqId && msg.reqId !== brainMaintReqId) return;
    }
    // Clear transient busy state when the active mutation/maintenance/embedding reply arrives.
    if (brainBusyAction && msg.action === brainBusyAction && (msg.reqId === undefined || !brainBusyReqId || msg.reqId === brainBusyReqId)) {
      brainBusyAction = "";
      brainBusyReqId = 0;
    }
    if (!msg.ok && msg.error) {
      captureBrainDraft();
      brainNotice = String(msg.error);
      brainNoticeKind = "bad";
      brainFolderJustChanged = false;
      if (!brainOverview && (msg.action === "overview" || msg.action === "list")) {
        brainLoadError = String(msg.error);
      }
      // On a failed background refresh while editing, surface the notice in-place without clobbering editor inputs.
      if (brainEditing && $("memory-page")?.firstChild && (msg.action === "overview" || msg.action === "list")) {
        const noticeEl = $("brain-notice");
        if (noticeEl) {
          noticeEl.className = "settings-notice bad";
          noticeEl.textContent = brainNotice;
          return;
        }
      }
      drawBrainUI();
      return;
    }
    if (msg.notice) { brainNotice = String(msg.notice); brainNoticeKind = "ok"; }
    if (msg.action === "overview" || msg.action === "list") {
      brainLoadError = "";
      brainOverview = msg;
      if (brainFolderJustChanged && msg.action === "overview") {
        brainFolderJustChanged = false;
        const count = Array.isArray(msg.pages) ? msg.pages.length : 0;
        brainNotice = `Using Brain folder ${msg.folder || ""} (${count} page${count === 1 ? "" : "s"}). Existing files in your previous folder were not moved or deleted.`;
        brainNoticeKind = "ok";
      }
      // Do not clobber open editor form inputs when a background overview/list refresh arrives while editing,
      // unless the Memory pane container was rebuilt empty by a Settings redraw.
      if (brainEditing && $("memory-page")?.firstChild) return;
    } else if (msg.action === "read") {
      // Never let a late read response overwrite an active + New or inline edit draft.
      if (brainEditing) return;
      brainActivePage = msg.page;
      brainEditing = false;
    } else if (msg.action === "save") {
      brainActivePage = msg.page;
      brainDraft = null;
      brainEditing = false;
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
    } else if (msg.action === "archive") {
      brainActivePage = null;
      brainDraft = null;
      brainEditing = false;
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
    } else if (msg.action === "timeline") {
      const items = msg.timeline || [];
      brainTimeline = msg.start > 0 ? [...brainTimeline, ...items] : items;
      brainTimelineIssues = msg.issues || [];
      brainTimelineTotal = Number(msg.total || brainTimeline.length);
      brainTimelineNextStart = msg.nextStart ?? null;
    } else if (msg.action === "restore") {
      brainActivePage = msg.page;
      brainDraft = null;
      brainEditing = false;
      brainSubTab = "pages";
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
    } else if (msg.action === "maintenance") {
      brainMaintItems = msg.items || [];
    } else if (msg.action === "queueChat" || msg.action === "startMaintenance") {
      postBrainUI("maintenance");
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
    } else if (msg.action === "consent" || msg.action === "importLegacyPersonal" || msg.action === "dismissLegacy") {
      postBrainUI("overview", { scope: brainScope, query: brainQuery });
    }
    if (brainEditing) captureBrainDraft();
    drawBrainUI();
  }

  function drawBrainUI() {
    const root = $("memory-page");
    if (!root || !state?.settings) return;
    const ov = brainOverview;
    const pill = $("brain-alloy-pill");
    if (pill) pill.innerHTML = ov?.alloyDetected ? `<span class="brain-pill ok">Alloy Brain</span>` : "";
    const embedBtn = /** @type {HTMLButtonElement | null} */ (transcript.querySelector('[data-brain="embedNow"]'));
    if (embedBtn) embedBtn.disabled = brainBusyAction === "embedNow";
    if (!isMemoryEnabled()) {
      root.innerHTML = `<div class="hint">Turn on Automatic memory above to browse or use your Brain.</div>`;
      return;
    }
    if (!ov) {
      const targetFolder = state.settings.brainFolder || state.settings.brainFolderDefault || "";
      root.innerHTML = brainLoadError
        ? `<div class="settings-notice bad">${escape(brainLoadError)}</div><div class="brain-banner-acts"><button class="link-button" data-brain="retryOverview">Retry</button></div>`
        : `<div class="hint">${targetFolder ? `Loading Brain from ${escape(targetFolder)}…` : "Loading Brain…"}</div>`;
      return;
    }
    const ro = !!ov.readOnly;
    const hasEndpoint = ov.hasEndpoint !== undefined ? !!ov.hasEndpoint : !!String(state.settings.endpoint || "").trim();
    const consentBanner = ov.enabled && !ov.consented
      ? (hasEndpoint
        ? `<div class="brain-banner">Confirm gateway <b>${escape(ov.origin)}</b> before Brain sends excerpts.<div class="brain-banner-acts"><button class="link-button primary" data-brain="consent">Confirm gateway…</button></div></div>`
        : `<div class="brain-banner">Configure a gateway in <button class="link" data-stab="connection">Connection settings</button> first before Brain can send excerpts.</div>`)
      : "";

    const legacyBanner = ov.legacy?.show
      ? `<div class="brain-banner"><b>Legacy memory found</b> (${ov.legacy.personal} personal, ${ov.legacy.project} project, ${ov.legacy.notes} notes). Your old database stays untouched on disk.` +
        `<div class="brain-banner-acts">` +
        (!ro && ov.legacy.personal > 0 ? `<button class="link-button primary" data-brain="importLegacyPersonal"${brainBusyAction === "importLegacyPersonal" ? " disabled" : ""}>Import Personal memories</button>` : "") +
        `<button class="link-button" data-brain="exportLegacy">Export legacy notes &amp; memories…</button>` +
        `<button class="link" data-brain="dismissLegacy">Dismiss</button></div></div>`
      : "";

    const noticeHtml = `<div id="brain-notice" role="status" class="settings-notice${brainNotice ? (brainNoticeKind === "bad" ? " bad" : brainNoticeKind === "ok" ? " ok" : "") : ""}">${escape(brainNotice)}</div>`;

    const subTabs = `<div class="segs brain-subtabs" role="group" aria-label="Brain views">` +
      [["pages", `Pages (${(ov.pages || []).length})`], ["timeline", "Timeline"], ["maintenance", `Maintenance${ov.pendingCount ? ` (${ov.pendingCount})` : ""}`]]
        .map(([id, text]) => `<button class="seg${brainSubTab === id ? " on" : ""}" data-brain="subtab" data-val="${id}" aria-pressed="${brainSubTab === id}">${escape(text)}</button>`).join("") + `</div>`;

    const roHint = ro ? `<div class="hint">Enable tools to create, edit, or import Brain pages.</div>` : "";
    let bodyHtml = "";
    if (brainSubTab === "pages") {
      if (brainEditing && brainActivePage) {
        const p = brainDraft ? { ...brainActivePage, ...brainDraft } : brainActivePage;
        const isNew = !brainActivePage.id;
        bodyHtml = `<div class="brain-card"><div class="memory-row"><b>${isNew ? "New Brain page" : "Edit page"}</b><button class="link" data-brain="cancelEdit">Cancel</button></div>` +
          `<div class="brain-editor">` +
          `<input class="field" id="brain-ed-title" placeholder="Title" maxlength="160" value="${escape(p.title || "")}">` +
          `<div class="memory-row"><input class="field" id="brain-ed-cat" placeholder="Category" maxlength="64" value="${escape(p.category || "Knowledge")}">` +
          (isNew ? `<select class="field" id="brain-ed-scope"><option value="global"${p.scope === "global" ? " selected" : ""}>Global</option>${ov.hasProject ? `<option value="project"${p.scope === "project" ? " selected" : ""}>Project</option>` : ""}<option value="chat"${p.scope === "chat" ? " selected" : ""}>Chat</option></select>` : `<span class="brain-pill">${escape(p.scope)}</span>`) +
          `</div>` +
          `<input class="field" id="brain-ed-summary" placeholder="Short summary (optional)" maxlength="280" value="${escape(p.summary || "")}">` +
          `<textarea class="field" id="brain-ed-body" placeholder="Markdown content…">${escape(p.body || "")}</textarea>` +
          `<div class="brain-banner-acts"><button class="link-button primary" data-brain="savePage"${brainBusyAction === "save" ? " disabled" : ""}>${brainBusyAction === "save" ? "Saving…" : "Save"}</button><button class="link" data-brain="cancelEdit">Cancel</button></div>` +
          `</div></div>`;
      } else if (brainActivePage) {
        const p = brainActivePage;
        const isHistorical = !!(p.current_revision && p.revision !== p.current_revision);
        const isArchived = p.action === "Archived";
        const isConflict = !!p.isConflict;
        const isNonCurrent = isHistorical || isArchived || isConflict;
        const revBadge = isConflict
          ? `<span class="brain-pill warn">Conflict revision</span>`
          : isArchived
            ? `<span class="brain-pill warn">Archived</span>`
            : isHistorical
              ? `<span class="brain-pill warn">Historical revision</span>`
              : "";
        const linksHtml = (p.links || []).length
          ? `<div class="memory-links"><span>Links:</span>${p.links.map((/** @type {any} */ l) => `<button class="link" data-brain="read" data-id="${escape(l.id)}">${escape(l.title)}</button>`).join("")}</div>` : "";
        const missingHtml = (p.missing || []).length
          ? `<div class="hint">Missing links: ${escape(p.missing.join(", "))}</div>` : "";
        const backHtml = (p.backlinks || []).length
          ? `<div class="memory-links"><span>Backlinks:</span>${p.backlinks.map((/** @type {any} */ l) => `<button class="link" data-brain="read" data-id="${escape(l.id)}">${escape(l.title)}</button>`).join("")}</div>` : "";
        const pageActions = ro
          ? roHint
          : isNonCurrent
            ? `<div class="brain-banner-acts"><button class="link-button primary" data-brain="restore" data-id="${escape(p.id)}" data-rev="${escape(p.revision)}" data-expected="${escape(p.current_revision || "")}"${brainBusyAction === "restore" ? " disabled" : ""}>Restore this revision</button></div>`
            : `<div class="brain-banner-acts"><button class="link-button primary" data-brain="edit">Edit</button><button class="link" data-brain="archive" data-id="${escape(p.id)}" data-rev="${escape(p.revision)}"${brainBusyAction === "archive" ? " disabled" : ""}>Archive</button></div>`;
        bodyHtml = `<div class="brain-card"><div class="memory-row"><button class="link" data-brain="back">← Pages</button><span><span class="brain-pill">${escape(p.scope)} · ${escape(p.category)}</span>${revBadge ? ` ${revBadge}` : ""}</span></div>` +
          `<div class="memory-row"><b>${escape(p.title)}</b><time>${escape(String(p.updated_at || "").slice(0, 10))}</time></div>` +
          `<div class="brain-body">${escape(p.body || "")}</div>` +
          linksHtml + missingHtml + backHtml +
          pageActions +
          `</div>`;
      } else {
        const scopes = `<div class="memory-links">${[["all", "All"], ["global", "Global"], ["project", "Project"], ["chat", "Chat"]]
          .map(([id, text]) => `<button class="link${brainScope === id ? " on" : ""}" data-brain="scope" data-val="${id}">${text}</button>`).join("")}</div>`;
        const rows = (ov.pages || []).map((/** @type {any} */ p) =>
          `<li><div class="memory-row"><button class="memory-topic" data-brain="read" data-id="${escape(p.id)}">${escape(p.title)}</button>` +
          `<span class="brain-pill">${escape(p.scope)}</span></div>` +
          `<div class="memory-links"><span>${escape(p.category)}</span><time>${escape(String(p.updated_at || "").slice(0, 10))}</time>` +
          (p.missingCount ? `<span class="brain-pill warn">${p.missingCount} missing link${p.missingCount === 1 ? "" : "s"}</span>` : "") + `</div>` +
          (p.summary ? `<div class="memory-text">${escape(p.summary)}</div>` : "") + `</li>`).join("");
        const emptyHint = brainQuery
          ? "No matching Brain pages."
          : (ro ? "No Brain pages yet." : "No Brain pages yet. Create one with + New or let Solder save durable knowledge.");
        bodyHtml = `<div class="memory-row"><input class="field" id="brain-search" type="search" placeholder="Search Brain pages…" value="${escape(brainQuery)}">` +
          (!ro ? `<button class="link-button" data-brain="new">+ New</button>` : "") + `</div>` +
          scopes + roHint +
          (rows ? `<ul>${rows}</ul>` : `<div class="hint">${emptyHint}</div>`);
      }
    } else if (brainSubTab === "timeline") {
      const issuesHtml = brainTimelineIssues.length
        ? `<div class="brain-banner"><b>Brain issues (${brainTimelineIssues.length})</b><ul>` +
          brainTimelineIssues.map(([where, what]) => `<li><span class="memory-text">${escape(what)}</span> <span class="grey">${escape(where)}</span></li>`).join("") +
          `</ul></div>`
        : "";
      const rows = brainTimeline.map((/** @type {any} */ item) =>
        `<li><div class="memory-row"><b>${escape(item.title)}</b><span class="brain-pill${item.isConflict || item.quarantined ? " warn" : ""}">${escape(item.action)}</span></div>` +
        `<div class="memory-links"><span>${escape(item.scope)}</span><time>${escape(String(item.updated_at || "").slice(0, 19).replace("T", " "))}</time>` +
        `<button class="link" data-brain="readRev" data-id="${escape(item.id)}" data-rev="${escape(item.revision)}">Inspect</button>` +
        (!ro ? `<button class="link" data-brain="restore" data-id="${escape(item.id)}" data-rev="${escape(item.revision)}" data-expected="${escape(item.current_revision || "")}"${brainBusyAction === "restore" ? " disabled" : ""}>Restore</button>` : "") + `</div>` +
        (item.summary ? `<div class="memory-text">${escape(item.summary)}</div>` : "") + `</li>`).join("");
      const moreHtml = brainTimelineNextStart !== null
        ? `<div class="brain-banner-acts"><button class="link-button" data-brain="moreTimeline">Load more (${brainTimeline.length} of ${brainTimelineTotal})</button></div>`
        : "";
      bodyHtml = roHint + issuesHtml + (rows ? `<ul>${rows}</ul>` : `<div class="hint">No revisions recorded yet.</div>`) + moreHtml;
    } else {
      const rows = brainMaintItems.map((/** @type {any} */ it) =>
        `<li><div class="memory-row"><b>${escape(it.kind)}</b><span class="brain-pill">${escape(it.scope)}</span></div>` +
        `<div class="memory-text">${escape(it.reason)}</div></li>`).join("");
      bodyHtml = `<div class="brain-banner-acts">` +
        (!ro
          ? `<button class="link-button" data-brain="queueChat"${brainBusyAction === "queueChat" ? " disabled" : ""}>Queue this chat</button>` +
            `<button class="link-button primary" data-brain="startMaintenance"${brainBusyAction === "startMaintenance" ? " disabled" : ""}>${brainBusyAction === "startMaintenance" ? "Running maintenance…" : "Start maintenance"}</button>` +
            `<button class="link" data-brain="rebuildCatalogs"${brainBusyAction === "rebuildCatalogs" ? " disabled" : ""}>${brainBusyAction === "rebuildCatalogs" ? "Rebuilding catalogs…" : "Rebuild catalogs"}</button>`
          : `<div class="hint">Switch out of read-only mode to run maintenance.</div>`) +
        `</div>` +
        (rows ? `<ul>${rows}</ul>` : `<div class="hint">No queued maintenance items.</div>`);
    }

    keepFocus(root, () => { root.innerHTML = consentBanner + legacyBanner + noticeHtml + subTabs + bodyHtml; }, $("stab-memory"));
  }

  // ------------------------------------------------------------- settings --
  // The extension holds the values; fields save when you leave them (or press Enter), and a small
  // "Saved" shows where. Progress updates (the docs index) refresh only the status, never your typing.

  let settingsShape = "";
  let settingsValues = "";
  let settingsSaved = "";
  /** The settings tabs, in order: id and label. Done is in the bar above, so it's always in reach. */
  const SETTINGS_TABS = [["connection", "Connection"], ["docs", "Docs / RAG"], ["skills", "Skills"], ["rules", "Rules"], ["memory", "Memory"], ["advanced", "Advanced"]];
  /** The tab that's open (kept while the panel lives, so Settings reopens where you left it), and the one last drawn. */
  let settingsTab = SETTINGS_TABS[0][0];
  let settingsTabShown = "";
  let settingsTabSeq = 0;
  let skillFormShown = false;
  // An unsaved key stays only in the password input, including while another tab is shown.
  let pendingKey = /** @type {HTMLInputElement | null} */ (null);
  const seenRejections = new Set();
  // Take the snapshot before blur can trigger another save. Keyboard activation has no pointer-down.
  let beforeBlur = /** @type {number[]} */ ([]);
  for (const id of ["btn-done", "chat-title"]) $(id).addEventListener("pointerdown", () => { beforeBlur = [...seenRejections]; });

  /** @param {MouseEvent} event */
  function closeSettings(event) {
    focusInput = true;
    vscode.postMessage({ type: "settingsScreen", action: "close", seenRejections: event.detail ? beforeBlur : [...seenRejections] });
  }

  /** @param {HTMLInputElement} el @param {boolean} [rebuilt] */
  function syncSetting(el, rebuilt = false) {
    const field = String(el.dataset.field);
    const rejected = state.settings.rejected?.[field];
    const want = String(rejected?.value ?? state.settings[field] ?? "");
    el.setAttribute("aria-invalid", String(!!rejected));
    if ((rebuilt || el !== document.activeElement) && el.value !== want) el.value = want;
  }

  function renderSettings() {
    const s = state.settings;
    const reveal = s.reveal && s.tabSeq !== settingsTabSeq;
    // Opened at a particular tab (/settings skills): apply on open or when host bumps tabSeq for an explicit open(tab).
    if (s.tab && SETTINGS_TABS.some(([id]) => id === s.tab) && (!settingsShape || (s.tabSeq && s.tabSeq !== settingsTabSeq))) {
      settingsTab = s.tab;
      if (s.tabSeq) settingsTabSeq = s.tabSeq;
    }
    const requested = s.rejected?.[s.reveal];
    const rejected = requested?.tab === settingsTab ? requested : Object.values(s.rejected || {})
      .filter(error => error.tab === settingsTab).sort((a, b) => b.seq - a.seq)[0];
    const noticeText = rejected?.notice || (!s.noticeTab || s.noticeTab === settingsTab ? s.notice : "") || "";
    const noticeKind = rejected ? "bad" : noticeText ? s.noticeKind : "";
    function showRejection() {
      const notice = $("settings-notice");
      if (!rejected || !notice) return;
      if (reveal) document.getElementById("sf-" + s.reveal)?.focus({ preventScroll: true });
      if (!reveal && notice.dataset.rejection === String(rejected.seq)) return;
      notice.dataset.rejection = String(rejected.seq);
      transcript.scrollTop = 0;
      // A tab switch or another failure can remove this notice before the browser paints it.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (notice.isConnected && notice.dataset.rejection === String(rejected.seq) && notice.textContent === rejected.notice
            && !document.hidden && notice.offsetHeight) seenRejections.add(rejected.seq);
      }));
    }
    // The form is rebuilt only when its structure changes; saved values are put in place, so focus stays where it is.
    const shape = JSON.stringify({ tab: settingsTab, noEndpoint: !s.endpoint, models: s.models, hasKey: s.hasKey, keyElsewhere: !!s.keyElsewhere, docs: s.docs.map((/** @type {any} */ d) => d.path), docsSearch: s.docsSearch, canTestEmbedding: s.canTestEmbedding,
      automaticMemory: s.automaticMemory, brainFolder: s.brainFolder, brainRecall: s.brainRecall, brainAutoReview: s.brainAutoReview, brainEmbed: s.brainEmbed,
      memoryMissing: !!s.memoryMissing, brainMissing: !!s.brainMissing, needsReload: !!s.needsReload,
      promptCaching: s.promptCaching, cacheActive: !!s.cacheActive, cacheDetected: s.cacheDetected?.value ?? null, compactAtCustom: !!s.compactAtCustom, compactAtDefault: s.compactAtDefault,
      maxRoundsCustom: !!s.maxRoundsCustom, maxRoundsDefault: s.maxRoundsDefault, hasScratchFolder: !!s.scratchFolder,
      locked: s.locked, orgDocs: s.orgDocs, docsLocked: s.docsLocked, orgRules: s.orgRules, policyError: s.policyError,
      skillsFolders: s.skillsFolders, orgSkills: s.orgSkills, skillsLocked: s.skillsLocked, skills: s.skills, skillForm: s.skillForm, kinds: s.kinds, instructionsHere: s.instructionsHere,
      model: s.models.some((/** @type {any} */ m) => m.id === s.model) ? "" : s.model });
    const values = JSON.stringify({ ...s, docsStatus: null, notice: null, noticeKind: null, checking: null, saved: null });
    const savedNow = s.saved && (s.saved !== settingsSaved || values !== settingsValues) ? s.saved : "";
    if (savedNow && settingsShape) announce("Saved");
    settingsSaved = s.saved || "";
    settingsValues = values;
    const status = docsStatusText(s.docsStatus);
    if (shape === settingsShape && transcript.querySelector(".settings")) {
      for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (transcript.querySelectorAll("[data-field]"))) {
        syncSetting(el);
      }
      for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (transcript.querySelectorAll("[data-docs-about]"))) {
        const want = s.docs[Number(el.dataset.docsAbout)]?.about ?? "";
        if (el !== document.activeElement && el.value !== want) el.value = want;
      }
      for (const el of /** @type {NodeListOf<HTMLElement>} */ (transcript.querySelectorAll("[data-sfield]"))) {
        const on = s[String(el.dataset.sfield)] === el.dataset.value;
        el.classList.toggle("on", on);
        el.setAttribute("aria-pressed", String(on));
      }
      if (savedNow || !s.saved) {
        for (const slot of /** @type {NodeListOf<HTMLElement>} */ (transcript.querySelectorAll("[data-saved-for]"))) {
          slot.innerHTML = slot.dataset.savedFor === savedNow ? `<span class="saved">Saved</span>` : "";
        }
      }
      if (savedNow === "key") {
        const keyEl = /** @type {HTMLInputElement | null} */ ($("settings-key"));
        if (keyEl) keyEl.value = "";
        pendingKey = null;
      }
      const el = $("docs-status");
      if (el) { el.textContent = status.text; el.className = "status-pill" + (status.busy ? " busy" : ""); }
      const today = $("embed-today");
      if (today) { const html = embedTodayHtml(s); if (today.innerHTML !== html) today.innerHTML = html; }
      const control = $("embed-control");
      if (control) { const html = embedControlHtml(s); if (control.innerHTML !== html) keepFocus(control, () => { control.innerHTML = html; }); }
      const shared = $("embed-shared");
      if (shared) { const html = embedSharedHtml(s); if (shared.innerHTML !== html) shared.innerHTML = html; }
      const notice = $("settings-notice");
      if (notice) {
        const nextText = noticeText;
        const nextClass = "settings-notice " + (noticeKind || "");
        const newBad = noticeKind === "bad" && nextText && (notice.textContent !== nextText || notice.className !== nextClass);
        notice.textContent = nextText;
        notice.className = nextClass;
        if (newBad) notice.scrollIntoView?.({ block: "nearest" });
      }
      const check = /** @type {HTMLButtonElement | null} */ (transcript.querySelector('[data-sact="check"]'));
      syncMemoryPage();
      if (check) { check.disabled = !!s.checking; check.innerHTML = (s.checking ? `<span class="spinner"></span>` : "") + (s.checking ? "Checking…" : "Check connection"); }
      showRejection();
      return;
    }
    const fresh = !settingsShape;
    settingsShape = shape;
    const saved = (/** @type {string} */ field) => `<span class="saved-slot" data-saved-for="${field}" aria-hidden="true">${s.saved === field ? `<span class="saved">Saved</span>` : ""}</span>`;
    const efforts = [["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "XHigh"]].map(([level, text]) =>
      `<button class="seg${s.effort === level ? " on" : ""}" data-sfield="effort" data-value="${level}" aria-pressed="${s.effort === level}">${text}</button>`).join("");
    const modelField = s.models.length
      ? `<select class="field" id="sf-model" data-field="model">${s.models.some((/** @type {any} */ m) => m.id === s.model) ? "" : `<option value="${escape(s.model)}">${escape(s.model || "Choose a model")}</option>`}` +
        modelOptions(s) + `</select>`
      : `<input class="field" id="sf-model" data-field="model" spellcheck="false" placeholder="The model's id" value="${escape(s.model)}">`;
    const docs = s.docs.map((/** @type {any} */ d, /** @type {number} */ i) => `<div class="doc"><div class="doc-path" title="${escape(d.path)}">` +
      `<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg><span>${escape(d.path)}</span>` +
      `<button data-sact="removeDocs" data-index="${i}" title="Stop searching this folder" aria-label="Remove ${escape(d.path)}">✕</button></div>` +
      `<input class="field about" data-docs-about="${i}" aria-label="What's in ${escape(d.path)}" placeholder="What's in it? It tells the model when to look here" value="${escape(d.about)}">${saved("docs-" + i)}` +
      (/^[A-Za-z]:[\\/]?$|^\/$/.test(d.path.trim()) ? `<div class="hint">A whole drive is slow to index and fills the 20,000-file limit with unrelated files: the folder your docs are in works better.</div>` : "") +
      `</div>`).join("");
    // One tab's worth at a time: what each tab holds (a tab with one subject has no heading of its own).
    /** @type {Record<string, string>} */
    const panels = {
      connection: section("Gateway",
        label("Gateway address", "endpoint", saved("endpoint")) + `<input class="field" id="sf-endpoint" data-field="endpoint" type="url" spellcheck="false" placeholder="https://gateway.example.com/v1/chat/completions" value="${escape(s.endpoint)}">` +
        label("API key", "key", saved("key"), "settings-key") + `<div class="row-field"><input class="field" id="settings-key" type="password" placeholder="${s.hasKey ? "A key is saved: type a new one to replace it" : "Paste your key"}">` +
        `<button class="link-button" data-sact="key">Save</button></div>` +
        (s.hasKey ? `<div class="hint">A key is saved. <button class="link" data-sact="clearKey">Remove it</button></div>`
          : s.keyElsewhere ? `<div class="hint">The key that's saved is another gateway's, so it isn't sent to this one. Enter this gateway's key.</div>` : "") +
        `<div class="actions-row"><button class="link-button" data-sact="check">Check connection</button></div>`) +
      section("Model",
        label("Default model", "model", saved("model")) + modelField +
        `<div class="field-label" id="sf-effort-label"><span>Effort</span>${orgMark("effort")}${saved("effort")}</div><div class="segs" role="group" aria-labelledby="sf-effort-label">${efforts}</div><div class="hint">Low is the default: quick answers and fewer tokens. High and XHigh are slower and use many more tokens (some endpoints map XHigh to High).</div>`) +
      section("Changes",
        `<div class="field-label" id="sf-access-label"><span>What Solder may do</span>${orgMark("access")}${saved("access")}</div><div class="segs" role="group" aria-labelledby="sf-access-label">` +
        [["read", "Read only"], ["change", "Read and change files"]].map(([value, text]) => `<button class="seg${s.access === value ? " on" : ""}" data-sfield="access" data-value="${value}" aria-pressed="${s.access === value}">${text}</button>`).join("") + `</div>` +
        `<div class="hint">Solder starts in read-only mode. It can read, search and explain your code. Changes and command execution are off.</div>` +
        `<div class="hint">With changes on, a Tool chat in a trusted local workspace can ask to run project commands unless your organization turns them off. Each new command needs your approval. For the separate Node.js test runner, set <b>Node Test Runner</b> in <button class="link" data-sact="vscodeSettings">VS Code’s settings</button>. Programs run outside Undo.</div>`),
      docs: section("",
        `<div class="docs-head"><span id="docs-status" class="status-pill${status.busy ? " busy" : ""}">${escape(status.text)}</span>` +
        (s.docs.length || (s.orgDocs || []).length ? `<button class="link" data-sact="reindex">Index again</button>` : "") + `</div>` +
        orgDocsHtml(s) +
        (s.docsLocked ? `<div class="hint">Your organization sets the docs folders.</div>`
          : `<div class="docs">${docs}</div><button class="link-button" data-sact="addDocs">Add a folder…</button>`) +
        `<div class="hint">Plain text of any kind, and Word, Excel and PowerPoint files; not PDFs or scans. Up to 20,000 files a folder, indexed on this PC.</div>` +
        `<div class="field-label" id="sf-docsSearch-label"><span>Search by</span>${orgMark("docsSearch")}${saved("docsSearch")}</div><div class="segs" role="group" aria-labelledby="sf-docsSearch-label">` +
        [["keyword", "Keywords"], ["hybrid", "Keywords + meaning"]].map(([value, text]) => `<button class="seg${s.docsSearch === value ? " on" : ""}" data-sfield="docsSearch" data-value="${value}" aria-pressed="${s.docsSearch === value}">${text}</button>`).join("") + `</div>` +
        `<div class="hint">The model and budget also serve optional memory search. Enable it separately in <button class="link" data-stab="memory">Memory</button>, even with docs on Keywords.</div>` +
        label("Embeddings model", "embeddingModel", saved("embeddingModel")) + `<div class="row-field"><input class="field" id="sf-embeddingModel" data-field="embeddingModel" spellcheck="false" placeholder="The gateway's embeddings model id" value="${escape(s.embeddingModel)}">` +
            (s.canTestEmbedding ? `<button class="link-button" data-sact="testEmbedding" title="Send a short test sentence to the embeddings model">Test</button>` : "") + "</div>" +
            label("Daily budget", "embedBudget", saved("embedBudget")) + `<div class="row-field"><input class="field" id="sf-embedBudget" data-field="embedBudget" inputmode="numeric" spellcheck="false" value="${escape(String(s.embedBudget))}"><span class="grey">tokens a day</span></div>` +
            `<div class="hint" id="embed-today">${embedTodayHtml(s)}</div>` +
            label("Pace", "embedRate", saved("embedRate")) + `<div class="row-field"><input class="field" id="sf-embedRate" data-field="embedRate" inputmode="numeric" spellcheck="false" value="${escape(String(s.embedRate))}"><span class="grey">tokens a minute</span></div>` +
            `<div class="hint">The most sent to the embeddings model in a minute, so a big folder goes at a steady pace under what your gateway allows. 0: no limit.</div>` +
        (s.docsSearch === "hybrid"
          ? `<div class="embed-control" id="embed-control">${embedControlHtml(s)}</div>` +
            label("Shared embeddings folder (optional)", "embeddingsCache", saved("embeddingsCache")) + `<input class="field" id="sf-embeddingsCache" data-field="embeddingsCache" spellcheck="false" placeholder="A folder your team shares, such as a network share" value="${escape(s.embeddingsCache || "")}">` +
            `<div class="hint">What one PC has embedded, the others take from this folder: no tokens, and nothing against the daily budget. It holds numbers only (no text, no file names), but they come from your docs, so share it only with people who may read them.</div>` +
            `<div class="hint" id="embed-shared">${embedSharedHtml(s)}</div>` +
            `<div class="hint">Meaning search finds passages that say the same thing in other words. It sends every passage of your docs folders to the gateway once to be turned into numbers, then only changed files, and each search's words. The log (Copy diagnostics) shows the tokens each run used.</div>`
          : `<div class="hint">Keyword docs search keeps the index on this PC. Only passages the model reads are sent.</div>`)),
      skills: section("", skillsHtml(s)),
      memory: section("",
        `<div class="memory-row"><div class="field-label" id="sf-automaticMemory-label"><span>Automatic memory</span>${orgMark("automaticMemory")}${saved("automaticMemory")}</div>` +
        `<div class="segs" role="group" aria-labelledby="sf-automaticMemory-label">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${s.automaticMemory === value ? " on" : ""}" data-sfield="automaticMemory" data-value="${value}" aria-pressed="${s.automaticMemory === value}">${text}</button>`).join("") + `</div>` +
        `</div><div class="hint">Versioned Markdown Brain pages, contextual recall, and optional local maintenance. Off keeps saved pages on disk.</div>` +
        (s.memoryMissing || s.brainMissing ? `<div class="settings-notice bad">${s.memoryMissing ? "Automatic memory isn’t" : "Some Brain settings aren’t"} registered yet after updating Solder. Click Reload Window — or close all VS Code windows and reopen VS Code. <button class="link-button primary" data-sact="reloadWindow">Reload Window</button></div>` : "") +
        `<div class="memory-row"><span class="field-label">Contextual recall${saved("brainRecall")}</span>` +
        `<div class="segs" role="group" aria-label="Contextual recall">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${(s.brainRecall || "on") === value ? " on" : ""}" data-sfield="brainRecall" data-value="${value}" aria-pressed="${(s.brainRecall || "on") === value}">${text}</button>`).join("") + `</div></div>` +
        `<div class="memory-row"><span class="field-label">Auto-review (Assist)${saved("brainAutoReview")}</span>` +
        `<div class="segs" role="group" aria-label="Auto-review">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${(s.brainAutoReview || "on") === value ? " on" : ""}" data-sfield="brainAutoReview" data-value="${value}" aria-pressed="${(s.brainAutoReview || "on") === value}">${text}</button>`).join("") + `</div></div>` +
        `<div class="memory-row"><span class="field-label">Meaning search${saved("brainEmbed")}</span>` +
        `<div class="segs" role="group" aria-label="Meaning search">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${(s.brainEmbed || "off") === value ? " on" : ""}" data-sfield="brainEmbed" data-value="${value}" aria-pressed="${(s.brainEmbed || "off") === value}">${text}</button>`).join("") + `</div></div>` +
        (s.brainEmbed === "on" ? `<div class="memory-links"><button class="link" data-brain="embedNow">Embed now</button><span class="grey">Uses Docs / RAG embeddings model</span></div>` : "") +
        `<div class="memory-row"><span class="field-label">Brain folder${saved("brainFolder")}</span><span id="brain-alloy-pill">${brainOverview?.alloyDetected ? `<span class="brain-pill ok">Alloy Brain</span>` : ""}</span></div>` +
        `<div class="brain-folder-path">${escape(s.brainFolder || s.brainFolderDefault || "")}</div>` +
        `<div class="memory-links"><button class="link" data-sact="pickBrainFolder">Choose folder…</button>` +
        (s.brainFolder ? `<button class="link" data-sact="resetBrainFolder">Reset to default</button>` : "") + `</div>` +
        `<div id="memory-page"></div>`),
      rules: section("",
        label("Your rules", "rules", saved("rules")) + `<textarea class="field area" id="sf-rules" data-field="rules" rows="4" placeholder="We target Python 3.10 and Node 18.&#10;Never edit files under generated/.">${escape(s.rules)}</textarea>` +
        `<div class="hint">Write About Me preferences here to apply them in every chat. Your rules take priority over preferences learned in <button class="link" data-stab="memory">Memory</button>.</div>` +
        (s.orgRules ? `<div class="field-label"><span>Added by your organization</span></div><div class="org-rules">${escape(s.orgRules)}</div>` : "") +
        label("Instruction files", "instructionFiles", saved("instructionFiles")) + `<input class="field" id="sf-instructionFiles" data-field="instructionFiles" spellcheck="false" value="${escape(s.instructionFiles)}">` +
        `<div class="hint">The names Solder looks for, separated by commas, such as AGENTS.md, CLAUDE.md.</div>` +
        instructionsHtml(s) +
        `<div class="hint">Rules and instruction files go into every chat. For instructions that only fit one kind of task, make <button class="link" data-stab="skills">a skill</button>: the model reads it only when a task needs it.</div>`),
      advanced: section("Cost",
        `<div class="field-label" id="sf-promptCaching-label"><span>Prompt caching</span>${orgMark("promptCaching")}${saved("promptCaching")}</div>` +
        `<div class="segs" role="group" aria-labelledby="sf-promptCaching-label">` +
        [["auto", "Auto"], ["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${(s.promptCaching || "auto") === value ? " on" : ""}" data-sfield="promptCaching" data-value="${value}" aria-pressed="${(s.promptCaching || "auto") === value}">${text}</button>`).join("") + `</div>` +
        `<div class="hint">${s.promptCaching === "on"
          ? "On: keeps earlier turns untouched (no mid-chat trimming, signature stripping, or image downgrades) so your gateway's prompt cache stays hot until compaction."
          : s.promptCaching === "off"
            ? "Off: trims older tool results and strips earlier signatures and image detail to keep uncached prompts small."
            : "Auto: watches your gateway's rate-limit headers for cache discounts (" + (s.cacheDetected
              ? (s.cacheDetected.value === "on" ? "detected: on — preserving prompt cache" : "detected: off — trimming for uncached prompts")
              : "not measured yet — trimming until detected") + ")."}</div>` +
        `<div class="pair"><div>${label("Compact at tokens", "compactAt", saved("compactAt"))}<input class="field" id="sf-compactAt" data-field="compactAt" type="number" min="30000" step="10000" value="${s.compactAt}"></div>` +
        `<div>${label("Max rounds", "maxRounds", saved("maxRounds"))}<input class="field" id="sf-maxRounds" data-field="maxRounds" type="number" min="0" max="1000" value="${s.maxRounds}"></div></div>` +
        `<div class="hint">${s.compactAtCustom && !s.locked?.compactAt
          ? `Compact at: custom. <button class="link" data-sact="resetCompactAt">Reset to auto (${Number(s.compactAtDefault || 100000).toLocaleString("en-US")})</button>. `
          : `Compact at auto: 225,000 with prompt caching on, 100,000 when off. `}${s.maxRoundsCustom && !s.locked?.maxRounds
          ? `Max rounds: custom. <button class="link" data-sact="resetMaxRounds">Reset to unlimited (0)</button>.`
          : `Max rounds: 0 = unlimited (default).`}</div>` +
        // The Assist lane's own limits, where there are Assist models: their tokens aren't billed, so they're looser.
        ((s.kinds || []).some((/** @type {any} */ k) => k.assist)
          ? `<div class="pair"><div>${label("Assist max rounds", "assistMaxRounds", saved("assistMaxRounds"))}<input class="field" id="sf-assistMaxRounds" data-field="assistMaxRounds" type="number" min="1" max="200" value="${s.assistMaxRounds}"></div>` +
            `<div>${label("Assist carry-over tokens", "assistCarryTokens", saved("assistCarryTokens"))}<input class="field" id="sf-assistCarryTokens" data-field="assistCarryTokens" type="number" min="20000" max="900000" step="10000" value="${s.assistCarryTokens}"></div></div>` +
            `<div class="hint">On gateways that don't bill Assist models, nothing of theirs is trimmed or summarised by itself, and a message may take more steps (billing depends on your gateway). Carry-over is how much of a chat goes to an Assist model in one request (on a switch to one, or when the gateway's session has ended): keep it well inside what the model can hold.</div>` : "")) +
      section("Models",
        label("Model filter", "modelFilter", saved("modelFilter")) + `<input class="field" id="sf-modelFilter" data-field="modelFilter" spellcheck="false" placeholder="A regular expression, such as -tools$" value="${escape(s.modelFilter)}">` +
        `<div class="hint">Only models whose id matches are offered.</div>` +
        `<div class="field-label"><span>Kinds of model</span>${orgMark("kinds")}${saved("kinds")}</div>` + kindsHtml(s) +
        `<div class="hint"><b>Tool models</b> work with Solder's tools directly: use these when you can. <b>Assist models</b> take plain text only; ` +
        `Solder reaches them through a written protocol, a little slower, and on some gateways they don't use your allowance. ` +
        `Most gateways have only Tool models: then leave every model on the right.</div>` +
        `<details class="more-settings"${s.toolModels || s.assistSessionBlock ? " open" : ""}><summary>For admins: by pattern, and Assist sessions</summary>` +
        label("Tool models pattern", "toolModels", saved("toolModels")) + `<input class="field" id="sf-toolModels" data-field="toolModels" spellcheck="false" placeholder="A regular expression, such as -tools$" value="${escape(s.toolModels)}">` +
        `<div class="hint">Used when no model has been moved above: models whose id matches are Tool models, the rest Assist models.</div>` +
        label("Assist session field", "assistSessionBlock", saved("assistSessionBlock")) + `<input class="field" id="sf-assistSessionBlock" data-field="assistSessionBlock" spellcheck="false" placeholder="Empty: no sessions" value="${escape(s.assistSessionBlock)}">` +
        `<div class="hint">Only if your gateway keeps Assist conversations in a session: the name of the field its answers carry it in (your gateway's admin knows it). Empty, Solder sends the whole conversation each time. Short names for models are set in <button class="link" data-sact="vscodeSettings">VS Code's settings</button>.</div></details>`) +
      section("Notifications",
        `<div class="field-label" id="sf-notifyWhenAway-label"><span>Notify when away</span>${orgMark("notifyWhenAway")}${saved("notifyWhenAway")}</div>` +
        `<div class="segs" role="group" aria-labelledby="sf-notifyWhenAway-label">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${s.notifyWhenAway === value ? " on" : ""}" data-sfield="notifyWhenAway" data-value="${value}" aria-pressed="${s.notifyWhenAway === value}">${text}</button>`).join("") + `</div>` +
        `<div class="hint">Show a VS Code notification when a reply finishes, fails, or needs approval while VS Code isn't focused or Solder's side bar is hidden.</div>`) +
      section("Live preview",
        `<div class="field-label" id="sf-autoPreview-label"><span>Auto-open Live Preview</span>${orgMark("autoPreview")}${saved("autoPreview")}</div>` +
        `<div class="segs" role="group" aria-labelledby="sf-autoPreview-label">` +
        [["on", "On"], ["off", "Off"]].map(([value, text]) => `<button class="seg${s.autoPreview === value ? " on" : ""}" data-sfield="autoPreview" data-value="${value}" aria-pressed="${s.autoPreview === value}">${text}</button>`).join("") + `</div>` +
        `<div class="hint">Automatically open Solder's offline Live Preview tab in the active editor group when Solder writes or edits a renderable HTML, SVG, or Markdown file (skips server templates, unbuilt bundler shells, and internal rule/skill/changelog files).</div>`) +
      section("Storage",
        label("Undo's storage limit (GB)", "storageLimit", saved("storageLimit")) + `<input class="field" id="sf-storageLimit" data-field="storageLimit" type="number" min="0.1" step="0.5" value="${s.storageLimit}">` +
        `<div class="hint">The most disk space the backups behind Review and Undo may use. Past it, the oldest go first.</div>` +
        label("Scratch folder (optional)", "scratchFolder", saved("scratchFolder")) +
        `<input class="field" id="sf-scratchFolder" data-field="scratchFolder" spellcheck="false" placeholder="${escape(s.scratchDefault || "Solder's storage folder (default)")}" value="${escape(s.scratchFolder || "")}">` +
        (s.locked?.scratchFolder ? "" : `<div class="actions-row"><button class="link-button" data-sact="pickScratchFolder">Browse…</button>` +
          (s.scratchFolder ? ` <button class="link-button" data-sact="clearScratchFolder">Reset to default</button>` : "") + `</div>`) +
        `<div class="hint">Each chat gets its own subfolder here for throwaway scripts, SQL queries or notes outside git (deleted when the chat is deleted). Leave blank for the default, or pick a local folder outside AppData if AppLocker blocks scripts there.</div>`),
    };
    if (!panels[settingsTab]) settingsTab = SETTINGS_TABS[0][0];
    // A tab that wants a look: no gateway or key yet, or a skill with something wrong with it.
    /** @type {Record<string, string>} */
    const attention = { connection: !s.endpoint || !s.hasKey || s.policyError ? "needs setting up" : "",
      docs: s.docsStatus?.meaning?.waiting && !s.docsStatus.meaning.held ? "passages are waiting for you to start embedding" : "",
      skills: s.skills.some((/** @type {any} */ k) => k.problem) ? "a skill needs a look" : "" };
    const tabs = SETTINGS_TABS.map(([id, text]) => `<button role="tab" id="stab-${id}" class="stab${id === settingsTab ? " on" : ""}" data-stab="${id}" ` +
      `aria-selected="${id === settingsTab}" aria-controls="settings-panel" tabindex="${id === settingsTab ? 0 : -1}"` +
      (attention[id] ? ` aria-label="${text}: ${attention[id]}" title="${attention[id][0].toUpperCase() + attention[id].slice(1)}"` : "") +
      `>${text}${attention[id] ? `<i class="stab-dot" aria-hidden="true"></i>` : ""}</button>`).join("");
    const html = `<div class="setup settings${fresh ? " enter" : ""}">` +
      `<div class="settings-top"><div class="stabs" role="tablist" aria-label="Settings">${tabs}</div></div>` +
      `<div id="settings-panel" class="settings-panel${!fresh && settingsTabShown !== settingsTab ? " swap" : ""}" role="tabpanel" aria-labelledby="stab-${settingsTab}">` +
      (s.version ? `<div class="settings-version">Solder ${escape(s.version)}</div>` : "") +
      `<div id="settings-notice" class="settings-notice ${noticeKind || ""}" role="status">${escape(noticeText)}</div>` +
      (s.needsReload && !(settingsTab === "memory" && (s.memoryMissing || s.brainMissing)) ? `<div class="actions-row"><button class="link-button primary" data-sact="reloadWindow">Reload Window</button></div>` : "") +
      (s.policyError ? `<div class="settings-notice bad">${escape(s.policyError)}</div>` : "") +
      panels[settingsTab] + `</div></div>`;
    const before = transcript.scrollTop;
    // Restore rejected text via DOM properties, never as raw HTML. A pending key stays in its password field.
    if (savedNow === "key") pendingKey = null;
    captureBrainDraft();
    keepFocus(transcript, () => {
      transcript.innerHTML = html;
      if (pendingKey) { pendingKey.remove(); document.getElementById("settings-key")?.replaceWith(pendingKey); }
      for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (transcript.querySelectorAll("[data-field]"))) {
        if (s.rejected?.[String(el.dataset.field)]) syncSetting(el, true);
      }
    });
    for (const el of /** @type {NodeListOf<HTMLInputElement>} */ (transcript.querySelectorAll("[data-field], [data-sfield]"))) {
      const field = String(el.dataset.field || el.dataset.sfield);
      if (field === "automaticMemory" && s.memoryMissing) {
        el.disabled = true;
        el.title = "Run Developer: Reload Window";
      } else if (s.locked?.[field]) {
        el.disabled = true;
        el.title = unreadLock(field) ? "Your organization's settings for Solder couldn't be read, so Solder stays read-only until they can be." : "Set by your organization";
      }
    }
    // A new tab starts at its top; the same tab redrawn (a folder added, say) stays where you were.
    transcript.scrollTop = settingsTabShown === settingsTab ? before : 0;
    settingsTabShown = settingsTab;
    syncMemoryPage(true);
    if (fresh) /** @type {HTMLElement | null} */ (document.getElementById("stab-" + settingsTab))?.focus();
    // The New skill form, as it opens: the cursor goes to its name.
    if (s.skillForm && !skillFormShown) /** @type {HTMLElement | null} */ (document.getElementById("sf-skillName"))?.focus();
    skillFormShown = !!s.skillForm;
    showRejection();
  }

  /** Settings' New skill form: what's typed goes to the extension, which makes the skill (or says what's wrong). */
  function createSkill() {
    const value = (/** @type {string} */ id) => /** @type {HTMLInputElement | null} */ (document.getElementById(id))?.value ?? "";
    vscode.postMessage({ type: "settingsScreen", action: "createSkill", name: value("sf-skillName"), when: value("sf-skillWhen") });
  }
  // Enter in the form's fields creates it; Escape closes it.
  transcript.addEventListener("keydown", (event) => {
    const field = /** @type {HTMLElement} */ (event.target);
    if (field.id !== "sf-skillName" && field.id !== "sf-skillWhen") return;
    if (event.key === "Enter") { event.preventDefault(); createSkill(); }
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); vscode.postMessage({ type: "settingsScreen", action: "cancelSkill" }); }
  });

  /** Show a settings tab (a click, or the arrow keys in the tab bar). @param {string} id @param {boolean} [focus] */
  function showSettingsTab(id, focus = false) {
    if (!state?.settings || !SETTINGS_TABS.some(([tab]) => tab === id)) return;
    settingsTab = id;
    vscode.postMessage({ type: "settingsScreen", action: "tab", tab: id });
    renderSettings();
    if (focus) /** @type {HTMLElement | null} */ (document.getElementById("stab-" + id))?.focus();
  }

  // The tab bar's keys, as a tab list has them: the arrows (and Home, End) move between tabs, Tab goes into the tab's fields.
  transcript.addEventListener("keydown", (event) => {
    const tab = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('[role="tab"][data-stab]')); // a link in a tab's text isn't a tab
    if (!tab) return;
    const at = SETTINGS_TABS.findIndex(([id]) => id === tab.dataset.stab);
    const last = SETTINGS_TABS.length - 1;
    const to = event.key === "ArrowRight" ? (at + 1) % (last + 1) : event.key === "ArrowLeft" ? (at + last) % (last + 1) : event.key === "Home" ? 0 : event.key === "End" ? last : -1;
    if (to < 0) return;
    event.preventDefault();
    showSettingsTab(SETTINGS_TABS[to][0], true);
  });

  /**
   * An on/off switch (a button with role="switch"). @param {string} attrs its data attributes and id, already escaped
   * @param {boolean} on @param {string} label what it switches, for screen readers and the tooltip @param {boolean} [locked]
   */
  function switchHtml(attrs, on, label, locked = false) {
    return `<button class="switch" role="switch" aria-checked="${!!on}" ${attrs} title="${escape(label)}" aria-label="${escape(label)}"${locked ? " disabled" : ""}><span aria-hidden="true"></span></button>`;
  }

  /** A titled group of settings (no title: the tab's name says it). @param {string} title @param {string} body */
  function section(title, body) {
    return `<section class="settings-section">${title ? `<h3>${escape(title)}</h3>` : ""}${body}</section>`;
  }

  /** A field's label, tied to its field (id sf-<field> unless given). @param {string} text @param {string} field @param {string} [extra] @param {string} [id] */
  function label(text, field, extra = "", id = "sf-" + field) {
    return `<label class="field-label" for="${id}"><span>${escape(text)}</span>${orgMark(field)}${extra}</label>`;
  }

  /** Settings' Default model choices: Tool models, then Assist models, each under its own heading when both are offered. @param {any} s */
  function modelOptions(s) {
    const option = (/** @type {any} */ m) => `<option value="${escape(m.id)}"${m.id === s.model ? " selected" : ""}>${escape(m.name)}${m.name !== m.id ? ` (${escape(m.id)})` : ""}</option>`;
    const assist = new Set((s.kinds || []).filter((/** @type {any} */ k) => k.assist).map((/** @type {any} */ k) => k.id));
    const tools = s.models.filter((/** @type {any} */ m) => !assist.has(m.id));
    const assists = s.models.filter((/** @type {any} */ m) => assist.has(m.id));
    if (!tools.length || !assists.length) return s.models.map(option).join("");
    return `<optgroup label="Tool models">${tools.map(option).join("")}</optgroup>` +
      `<optgroup label="Assist models (free — depends on gateway)">${assists.map(option).join("")}</optgroup>`;
  }

  /** "Set by your organization", for a field the policy enforces. @param {string} field */
  function orgMark(field) {
    return state?.settings?.locked?.[field] ? `<span class="org">${unreadLock(field) ? "Your organization's settings couldn't be read" : "Set by your organization"}</span>` : "";
  }

  /** While policy cannot be read, stay read-only with automatic memory off. @param {string} field */
  function unreadLock(field) {
    return (field === "access" || field === "automaticMemory") && !!state?.settings?.policyError;
  }

  /**
   * Which models are which: Assist models on the left, Tool models on the right (where every model starts), each with an
   * arrow to move it across. Refresh asks the gateway for its models. @param {any} s
   */
  function kindsHtml(s) {
    const locked = !!s.locked?.kinds;
    const row = (/** @type {any} */ m) => `<li><span class="kind-name" title="${escape(m.id)}">${escape(m.name)}</span>` +
      (locked ? "" : m.assist
        ? `<button class="kind-move" data-sact="moveModel" data-name="${escape(m.id)}" data-index="0" title="Make it a Tool model" aria-label="Make ${escape(m.name)} a Tool model">→</button>`
        : `<button class="kind-move" data-sact="moveModel" data-name="${escape(m.id)}" data-index="1" title="Make it an Assist model" aria-label="Make ${escape(m.name)} an Assist model">←</button>`) + `</li>`;
    const kinds = s.kinds || [];
    const assist = kinds.filter((/** @type {any} */ m) => m.assist);
    const tool = kinds.filter((/** @type {any} */ m) => !m.assist);
    if (!kinds.length) return `<div class="hint">No models yet: set up the connection, then <button class="link" data-sact="refreshModels">get the models</button>.</div>`;
    return `<div class="kinds"><div class="kind-col"><div class="kind-head">Assist models</div><ul>${assist.map(row).join("") || `<li class="empty">None</li>`}</ul></div>` +
      `<div class="kind-col"><div class="kind-head">Tool models</div><ul>${tool.map(row).join("") || `<li class="empty">None</li>`}</ul></div></div>` +
      `<div class="actions-row"><button class="link-button" data-sact="refreshModels">Refresh models</button></div>`;
  }

  /** Settings' skills: each skill found (with anything wrong with it), then the folders they're in (the organisation's apart). @param {any} s */
  function skillsHtml(s) {
    const folderIcon = `<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg>`;
    const org = (s.orgSkills || []).map((/** @type {string} */ f) => `<div class="doc org-doc"><div class="doc-path" title="${escape(f)}">${folderIcon}` +
      `<span>${escape(f)}</span><span class="org">From your organization</span></div></div>`).join("");
    const mine = (s.skillsFolders || []).map((/** @type {string} */ f, /** @type {number} */ i) => `<div class="doc"><div class="doc-path" title="${escape(f)}">${folderIcon}` +
      `<span>${escape(f)}</span><button data-sact="removeSkills" data-index="${i}" title="Stop using this folder (its files stay)" aria-label="Stop using ${escape(f)}">✕</button></div></div>`).join("");
    const skills = s.skills || [];
    const list = skills.map((/** @type {any} */ k, /** @type {number} */ i) => {
      const note = k.problem ? `<div class="hint warn">${escape(k.problem)}</div>`
        : `<div class="hint">${escape(k.when)}${k.cut ? " (Only its first 20,000 characters are used.)" : ""}</div>`;
      return `<li class="skill${k.on === false ? " off" : ""}"><div class="skill-head"><button class="link skill-name" data-sact="openSkill" data-name="${escape(k.name)}" title="Open ${escape(k.name)}.md to edit it">${escape(k.name)}</button>` +
        (k.org ? `<span class="org">From your organization</span>` : "") + (k.on === false ? `<span class="org">Off</span>` : k.offered ? "" : `<span class="org">Not offered to the model</span>`) +
        (k.org ? "" : `<span class="grow"></span>` + switchHtml(`data-sact="skillSwitch" data-name="${escape(k.name)}" data-index="${i}"`, k.on !== false, k.on !== false ? `${k.name} is on: the model is told about it. Click to switch it off.` : `${k.name} is off: the model isn't told about it. Click to switch it on.`) + `<button class="skill-delete" data-sact="deleteSkill" data-name="${escape(k.name)}" title="Delete this skill" aria-label="Delete the skill ${escape(k.name)}">✕</button>`) +
        `</div>${note}</li>`;
    }).join("");
    const over = skills.filter((/** @type {any} */ k) => !k.offered && !k.problem && k.on !== false).length;
    const folders = org + (s.skillsLocked ? "" : mine);
    // The skills first (what you came for), then how to add one, then where they're kept.
    return (list ? `<ul class="skills">${list}</ul>` : `<div class="hint">No skills yet.</div>`) +
      (over ? `<div class="hint warn">Only the first ${s.skillsOffered} skills are offered to the model.</div>` : "") +
      (s.skillsLocked ? `<div class="hint">Your organization sets the skills.</div>`
        : s.skillForm
          // New skill: its name and when to use it, here; then it opens in the editor for the instructions.
          ? `<div class="skill-form"><label class="field-label" for="sf-skillName"><span>Name</span></label>` +
            `<input class="field" id="sf-skillName" spellcheck="false" placeholder="powershell scripts" maxlength="60">` +
            `<label class="field-label" for="sf-skillWhen"><span>When the model should use it</span></label>` +
            `<input class="field" id="sf-skillWhen" placeholder="Writing or changing a PowerShell script.">` +
            `<div class="hint">One sentence: it's all the model sees until it reads the skill. After Create, write the instructions in the editor.</div>` +
            `<div class="actions-row"><button class="link-button primary" data-sact="createSkill">Create</button> <button class="link-button" data-sact="cancelSkill">Cancel</button></div></div>`
          : `<div class="actions-row"><button class="link-button" data-sact="newSkill">New skill…</button> <button class="link-button" data-sact="addSkills">Use a folder of skills…</button></div>` +
            `<button class="link-button wide idea" data-sact="interviewSkill">I have an idea for a skill, but I don't know how to write it</button>` +
            `<div class="hint">Solder asks you a few questions, shows you a draft, and saves it once you're happy with it.</div>`) +
      `<div class="hint">A skill is your instructions for a kind of task. The model sees each skill's name and when to use it, and reads the whole skill before a task it covers.` +
      (s.skillsLocked || !s.skillsHome ? "" : ` New skills are saved in ${escape(s.skillsHome)}.`) + `</div>` +
      (folders ? `<div class="field-label"><span>Skills folders</span></div><div class="docs">${folders}</div>` : "");
  }

  /** The docs folders the organisation sets, shown but not changeable. @param {any} s */
  function orgDocsHtml(s) {
    const list = (s.orgDocs || []).map((/** @type {any} */ d) => `<div class="doc org-doc"><div class="doc-path" title="${escape(d.path)}">` +
      `<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg><span>${escape(d.path)}</span><span class="org">From your organization</span></div>` +
      (d.about ? `<div class="hint">${escape(d.about)}</div>` : "") + `</div>`).join("");
    return list ? `<div class="docs">${list}</div>` : "";
  }

  /** @param {any} d */
  /**
   * Settings → Rules: what an instruction file is (one you make yourself: people look for it and it isn't there), whether
   * this workspace has one, and a button that makes it or opens it. @param {any} s
   */
  function instructionsHtml(s) {
    const here = s.instructionsHere || { folder: "", name: "AGENTS.md", found: [] };
    const name = escape(here.name);
    const status = !here.folder ? `Open a folder to give its project one.`
      : here.found.length ? `This workspace has ${here.found.map((/** @type {string} */ f) => `<code>${escape(f)}</code>`).join(", ")}.`
      : `<b>${escape(here.folder)}</b> has no ${name} yet: it isn't made for you.`;
    const button = !here.folder ? "" : `<div class="actions-row"><button class="link-button" data-sact="openInstructions">${here.found.length ? "Open " + escape(here.found[0].split("/").pop()) : "Create " + name}</button></div>`;
    return `<div class="about-file"><div class="hint"><b>${name} is a file you write yourself,</b> in a project's top folder: plain text saying what the model should always know about that project ` +
      `(what it is, the languages and versions, what not to touch). Solder reads it at the start of every chat there, and one in a subfolder when it first reads a file in that subfolder. ` +
      `Your rules above go with every project; this file goes with one, and can be kept with the code.</div>` +
      `<div class="hint">${status}</div>${button}</div>`;
  }

  /** The daily budget applies even without a docs index. @param {any} s */
  function embedTodayHtml(s) {
    const m = s.docsStatus?.embedUsage;
    if (!m) return "";
    if (m.free) return "Solder excludes this local gateway from the daily embedding budget.";
    return `Used today: ${m.today.toLocaleString("en-US")} of ${m.budget.toLocaleString("en-US")} embedding tokens${m.raised ? " (raised for today)" : ""}. ` +
      (s.locked?.embedBudget ? "Set by your organization. Resets at midnight UTC." : !s.canTestEmbedding ? "" :
        `<button class="link" data-sact="raiseEmbedBudget">Raise for today</button> (until midnight UTC).`);
  }

  /**
   * Embedding's own row: where it stands in a line, and one button, Start or Stop. A big run waits here for Start (it
   * used to ask in a notification that went away); Stop holds everything until Start. @param {any} s
   */
  function embedControlHtml(s) {
    const m = s.docsStatus?.meaning;
    if (!m) return `<span class="embed-state">Search by meaning starts once the embeddings model is set and a docs folder is indexed.</span>`;
    const n = (/** @type {number} */ value) => Number(value || 0).toLocaleString("en-US");
    const left = Math.max(0, Number(m.passages || 0) - Number(m.embedded || 0));
    const start = (/** @type {string} */ text) => `<button class="link-button primary" data-sact="startEmbedding">${text}</button>`;
    const stop = `<button class="link-button" data-sact="stopEmbedding">Stop embedding</button>`;
    if (m.held) return `<span class="embed-state"><b>Embedding is stopped.</b> ${n(m.embedded)} of ${n(m.passages)} passages have theirs${left ? "; search by meaning covers those" : ""}.</span>${start("Start embedding")}`;
    if (m.waiting) return `<span class="embed-state"><b>${n(m.waiting.passages)} passages are waiting to be embedded:</b> about ${compact(m.waiting.tokens)} tokens, sent to the gateway once${m.free ? "" : ", within the daily budget above"}.</span>${start("Start embedding")}`;
    if (m.error) return `<span class="embed-state warn"><b>Embedding stopped:</b> ${escape(m.error)} (${n(m.embedded)} of ${n(m.passages)} passages are done.)</span>${start("Try again")}`;
    if (m.paused) return `<span class="embed-state"><b>Waiting for tomorrow's budget.</b> ${n(m.embedded)} of ${n(m.passages)} passages are done.</span>${stop}`;
    if (left) return `<span class="embed-state"><b>${s.docsStatus.active ? "Embedding…" : "Embedding shortly:"}</b> ${n(m.embedded)} of ${n(m.passages)} passages${m.pacing ? ", at the pace below" : ""}.</span>${stop}`;
    return `<span class="embed-state"><b>All ${n(m.passages)} passages are embedded.</b> New and changed files are embedded as they're indexed.</span>${stop}`;
  }

  /** What the shared embeddings folder has done since VS Code started, or why it isn't used. @param {any} s */
  function embedSharedHtml(s) {
    const m = s.docsStatus?.meaning;
    if (!m || !m.shared) return "";
    if (m.sharedProblem) return `<span class="warn">The shared folder isn't being used: ${escape(m.sharedProblem)}</span>`;
    const count = (/** @type {number} */ n) => Number(n).toLocaleString("en-US") + (Number(n) === 1 ? " passage" : " passages");
    return m.reused || m.given ? `Since VS Code started: ${count(m.reused || 0)} taken from the shared folder, ${count(m.given || 0)} put there.` : "";
  }

  function docsStatusText(d) {
    if (!d) return { text: "", busy: false };
    if (!d.available) return { text: "Needs a newer VS Code", busy: false };
    if (!d.folders) return { text: "No folders yet", busy: false };
    const m = d.meaning;
    const meaning = !m ? "" : m.error ? " · meaning: stopped, see the log"
      : m.paused ? ` · meaning: ${Number(m.embedded).toLocaleString()} of ${Number(m.passages).toLocaleString()} passages, paused (today's embedding budget is used up)`
      : m.held ? ` · meaning: ${Number(m.embedded).toLocaleString()} of ${Number(m.passages).toLocaleString()} passages, stopped`
      : m.waiting ? ` · meaning: ${Number(m.waiting.passages).toLocaleString()} passages waiting for you to start` : m.passages
      ? ` · meaning: ${Number(m.embedded).toLocaleString()} of ${Number(m.passages).toLocaleString()} passages${m.tokens ? `, ${compact(m.tokens)} tokens` : ""}` : "";
    if (d.active) return { text: `Indexing… ${Number(d.indexed).toLocaleString()} files so far${meaning}`, busy: true };
    return { text: `Ready · ${Number(d.indexed).toLocaleString()} file${d.indexed === 1 ? "" : "s"} indexed${meaning}`, busy: false };
  }

  /** A settings field was left (or Enter pressed, or a choice made): save it. @param {HTMLElement} el */
  function saveSetting(el) {
    if (!state?.settings) return;
    const input = /** @type {HTMLInputElement} */ (el);
    if (input.dataset.field) {
      const now = input.value;
      const before = String(state.settings.rejected?.[input.dataset.field]?.value ?? state.settings[input.dataset.field] ?? "");
      if (now !== before) {
        vscode.postMessage({ type: "settingsScreen", action: "set", field: input.dataset.field, value: now });
      }
    } else if (input.dataset.docsAbout !== undefined) {
      const index = Number(input.dataset.docsAbout);
      if (input.value !== (state.settings.docs[index]?.about ?? "")) vscode.postMessage({ type: "settingsScreen", action: "docsAbout", index, value: input.value });
    }
  }

  transcript.addEventListener("input", (event) => {
    const el = /** @type {HTMLInputElement} */ (event.target);
    if (el.id !== "settings-key" || !state?.settings) return;
    const dirty = !!el.value.trim();
    if (dirty !== !!pendingKey) {
      pendingKey = dirty ? el : null;
      vscode.postMessage({ type: "settingsScreen", action: "keyDirty", dirty });
    }
  });

  transcript.addEventListener("change", (event) => {
    const el = /** @type {HTMLElement} */ (event.target);
    if (state?.settings && el.matches("select[data-field], input[data-field], textarea[data-field], [data-docs-about]")) saveSetting(el);
  });
  transcript.addEventListener("keydown", (event) => {
    const el = /** @type {HTMLElement} */ (event.target);
    if (!state?.settings || event.key !== "Enter" || el.tagName !== "INPUT") return;
    event.preventDefault();
    if (el.id === "brain-search") {
      clearTimeout(brainSearchTimer);
      brainQuery = /** @type {HTMLInputElement} */ (el).value;
      postBrainUI("list", { scope: brainScope, query: brainQuery });
      return;
    }
    if (el.id === "settings-key") /** @type {HTMLElement | null} */ (transcript.querySelector('[data-sact="key"]'))?.click();
    else el.blur();
  });

  // ------------------------------------------------------------ guided setup --
  // The extension holds the wizard's state; what you type stays here (draft) until you go on.

  /** @type {Record<string, string> | null} */
  let setupDraft = null;
  let setupShown = "";
  let setupLast = { error: "", busy: false, at: 0 }; // what the last render showed: for the direction of the slide and the shake

  const SETUP_TEXT = {
    endpoint: ["Where's your gateway?", "The full Chat Completions address, ending in <code>/chat/completions</code>. Any OpenAI-compatible endpoint with tool calling works."],
    key: ["Your API key", "Kept in VS Code's secret storage, never in settings. Solder checks it by listing the models."],
    model: ["Your default model", "New chats start with it; each chat can switch beside Send."],
    docs: ["Your own docs", "Optional. Folders of reference docs that live only on your PC: APIs, schematics, specifications. They're indexed here; only the passages the model reads are sent. Plain text and Word, Excel and PowerPoint files; not PDFs."],
    rules: ["About you and your code", "Optional. A few plain lines the model always follows: languages and versions, style, what not to touch."],
    changes: ["Let Solder make changes?", "Solder starts in read-only mode: it reads, searches and explains your code, but can't create, edit, move or delete files. Enable tools to let it make changes too. Each one is saved at once, and you can review and undo it; deleting asks you first. A Tool chat can then also ask to run a project command, which waits for your approval."],
    done: ["You're set", "Solder is ready. You can change any of this in Settings, or run this again from the ⋯ menu."],
  };

  function renderSetup() {
    const s = state.setup;
    for (const key of [...bornInTranscript.keys()]) if (key.startsWith("w:")) bornInTranscript.delete(key); // the welcome after it arrives anew
    if (!setupDraft) setupDraft = {};
    // A key typed is kept only while its step is shown: back on the address, it goes, so a key typed for one gateway
    // is never there, unseen behind the dots, when another gateway's key step opens.
    if (s.step !== "key") delete setupDraft["setup-key"];
    // A model picked from a list that's since changed (another gateway's): the one setup chose stands.
    if (setupDraft["setup-model"] !== undefined && !s.models.some((/** @type {any} */ m) => m.id === setupDraft["setup-model"])) delete setupDraft["setup-model"];
    const keep = (/** @type {string} */ id, /** @type {string} */ value) => escape(setupDraft?.[id] ?? value ?? "");
    const order = s.steps.filter((/** @type {string} */ name) => name !== "done");
    const at = s.steps.indexOf(s.step);
    const dots = order.map((/** @type {string} */ name, /** @type {number} */ i) =>
      `<span class="dot${i < at ? " done" : i === at ? " on" : ""}" title="${escape(SETUP_TEXT[name][0])}"></span>`).join("");
    const [title, intro] = SETUP_TEXT[/** @type {keyof typeof SETUP_TEXT} */ (s.step)];
    let body = "";
    const labelled = ` aria-labelledby="setup-title" aria-describedby="setup-intro"`;
    if (s.step === "endpoint") {
      body = `<input id="setup-endpoint" class="field"${labelled} type="url" spellcheck="false" placeholder="https://gateway.example.com/v1/chat/completions" value="${keep("setup-endpoint", s.endpoint)}">`;
    } else if (s.step === "key") {
      body = `<input id="setup-key" class="field" aria-labelledby="setup-title" aria-describedby="setup-intro setup-hint" type="password" placeholder="${s.hasKey ? "A key is saved: leave empty to keep it" : "Paste your key"}" value="${keep("setup-key", "")}">` +
        `<div class="hint" id="setup-hint">${s.hasKey ? "A key is already saved." : "A local server may not need one: leave it empty."}</div>`;
    } else if (s.step === "model") {
      const chosen = setupDraft["setup-model"] ?? s.model;
      const any = s.models.some((/** @type {any} */ m) => m.id === chosen);
      const option = (/** @type {any} */ m, /** @type {number} */ i) =>
        `<button class="option${m.id === chosen ? " on" : ""}" role="radio" aria-checked="${m.id === chosen}" tabindex="${m.id === chosen || (!any && i === 0) ? 0 : -1}" data-pick-model="${escape(m.id)}">` +
        `<span class="radio" aria-hidden="true"></span><span>${escape(m.name)}</span>${m.name !== m.id ? `<span class="grey">${escape(m.id)}</span>` : ""}</button>`;
      // Both kinds on offer: the Tool models, then the Assist models (folded until one is chosen), with what tells
      // them apart, said as it is: neither is the lesser choice. One kind only: just the list.
      const tools = s.models.filter((/** @type {any} */ m) => !m.assist);
      const assists = s.models.filter((/** @type {any} */ m) => m.assist);
      const both = tools.length > 0 && assists.length > 0;
      const fallbackOpen = setupDraft.fallbackOpen === "1" || assists.some((/** @type {any} */ m) => m.id === chosen);
      body = !s.models.length
        ? `<input id="setup-model-typed" class="field" aria-labelledby="setup-title" aria-describedby="setup-intro setup-hint" spellcheck="false" placeholder="The model's id" value="${keep("setup-model-typed", s.model)}">` +
          `<div class="hint" id="setup-hint">The models couldn't be listed, so type the id your gateway uses.</div>`
        : !both ? `<div class="pick" role="radiogroup" aria-labelledby="setup-title" aria-describedby="setup-intro">${s.models.map(option).join("")}</div>`
        : `<div class="pick" role="radiogroup" aria-labelledby="setup-title" aria-describedby="setup-intro">` +
          `<div class="pick-head">Tool models</div>${tools.map(option).join("")}` +
          `<details class="fallback"${fallbackOpen ? " open" : ""}><summary>Assist models (${assists.length}) — free (depends on gateway)</summary>${assists.map((m, i) => option(m, tools.length + i)).join("")}</details></div>` +
          `<details class="compare" open><summary>Tool or Assist: what's the difference?</summary><table>` +
          `<thead><tr><th></th><th>Tool</th><th>Assist</th></tr></thead><tbody>` +
          [["Works by", "Using Solder's tools directly", "Writing requests as text for Solder to run"],
            ["Each step", "Faster", "A few seconds more"],
            ["A long task", (Number(s.maxRounds) > 0 ? `${Number(s.maxRounds)} steps a message` : "Unlimited steps by default") + " (configurable in Settings); caches prompt prefix when supported",
              `${Number(s.assistMaxRounds) > 0 ? Number(s.assistMaxRounds) : 60} steps a message; nothing is trimmed`],
            ["Effort", "Low to XHigh", "None"],
            ["Your allowance", "Uses it", "Free (depends on gateway)"],
            ["Good for", "Quick, exact changes", "Long work, and when your allowance is low"]]
            .map(([what, tool, assist]) => `<tr><th scope="row">${what}</th><td>${tool}</td><td>${assist}</td></tr>`).join("") +
          `</tbody></table></details>`;
      // The chosen model answered without calling a tool: it's one the gateway serves without tool calling.
      if (s.assistOffer) {
        body = `<div class="settings-notice warn" role="status"><b>${escape(s.assistOffer.name)}</b> answered without calling a tool, so it looks like an Assist model: ` +
          `one your gateway serves without tool calling. Solder can still use it, with all its tools, once it's marked as one: it describes its tools in your ` +
          `message, and the model asks for them in its reply. Left as a Tool model, it would answer without looking at your files.</div>`;
      }
    } else if (s.step === "docs") {
      body = `<div class="docs">${s.docs.map((/** @type {any} */ d, /** @type {number} */ i) => `<div class="doc"><div class="doc-path" title="${escape(d.path)}">` +
          `<svg viewBox="0 0 16 16"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg><span>${escape(d.path)}</span>` +
          `<button data-setup="removeDocs" data-index="${i}" title="Remove" aria-label="Remove ${escape(d.path)}">✕</button></div>` +
          `<input class="field about" data-about="${i}" aria-label="What's in ${escape(d.path)}" placeholder="What's in it? For example: PX-40 schematics and the FooBus API" value="${keep("about-" + i, d.about)}"></div>`).join("")}</div>` +
        `<button class="link-button" data-setup="addDocs">Add a folder…</button>`;
    } else if (s.step === "rules") {
      body = `<textarea id="setup-rules" class="field area"${labelled} rows="5" placeholder="We target Python 3.10 and Node 18.&#10;Use tabs, not spaces.&#10;Never edit files under generated/.">${keep("setup-rules", s.rules)}</textarea>`;
    } else if (s.step === "done") {
      let host = s.endpoint;
      try { host = new URL(s.endpoint).host; } catch { /* as typed */ }
      body = `<ul class="summary"><li><span>Gateway</span>${escape(host)}</li><li><span>Key</span>${s.hasKey ? "saved" : "none"}</li>` +
        `<li><span>Model</span>${escape(s.model)}</li><li><span>Docs</span>${s.docs.length ? s.docs.length + " folder" + (s.docs.length === 1 ? "" : "s") : "none"}</li>` +
        `<li><span>Rules</span>${s.rules ? s.rules.split("\n").filter(Boolean).length + " line" + (s.rules.split("\n").filter(Boolean).length === 1 ? "" : "s") : "none"}</li>` +
        `<li><span>Skills</span>${s.skills ? s.skills + " skill" + (s.skills === 1 ? "" : "s") : "none yet"}</li>` +
        `<li><span>Changes</span>${s.readOnly ? "read-only mode" : "on"}</li></ul>` +
        `<div class="hint">Skills are your instructions for a kind of task, such as how you write PowerShell scripts. The model reads one only when a task needs it. Make one any time in Settings → Skills.</div>`;
    }
    const fresh = setupShown !== s.step;
    const shake = !!s.error && (fresh || s.error !== setupLast.error || setupLast.busy);
    const back = fresh && setupShown !== "" && at < setupLast.at;
    const error = s.error ? `<div class="setup-error${shake ? " enter" : ""}" role="alert">${ICONS.alert}<div>${escape(s.error)}` +
      `${s.step === "key" ? ` <button class="link" data-setup="skipCheck">Continue without checking</button>` : ""}</div></div>` : "";
    const next = s.step === "done" ? "Start chatting" : s.step === "key" ? (s.busy ? "Checking…" : "Check and continue")
      : s.step === "model" && s.busy ? "Checking it can use tools…"
      : (s.step === "docs" && !s.docs.length) || (s.step === "rules" && !(setupDraft["setup-rules"] ?? s.rules)) ? "Skip" : "Continue";
    const buttons = s.step === "model" && s.assistOffer ? `<div class="setup-buttons"><button class="link-button" data-setup="keepTool">Keep it as a Tool model</button>` +
      `<span class="grow"></span><button class="link-button primary" data-setup="markAssist">Mark it as an Assist model</button></div>`
      : s.step === "changes" ? `<div class="setup-buttons">` +
      (at > 0 ? `<button class="link-button" data-setup="back">Back</button>` : `<button class="link-button" data-setup="cancel">Not now</button>`) +
      `<span class="grow"></span><button class="link-button" data-setup="next">Keep read-only</button><button class="link-button primary" data-setup="allowChanges">Enable tools</button></div>`
      : `<div class="setup-buttons">` +
      (at > 0 && s.step !== "done" ? `<button class="link-button" data-setup="back"${s.busy ? " disabled" : ""}>Back</button>` : `<button class="link-button" data-setup="cancel">Not now</button>`) +
      `<span class="grow"></span><button class="link-button primary" data-setup="${s.step === "done" ? "finish" : "next"}"${s.busy ? " disabled" : ""}>` +
      (s.busy ? `<span class="spinner"></span>` : "") + `${next}</button></div>`;
    setupShown = s.step;
    setupLast = { error: s.error || "", busy: !!s.busy, at };
    const progress = s.step === "done"
      ? `<div class="done-mark">${ICONS.check}</div>`
      : `<div class="progress"><div class="dots" aria-hidden="true">${dots}</div><span class="count">${at + 1} of ${order.length}</span></div>`;
    const html = `<div class="setup${fresh ? " enter" : ""}${back ? " back" : ""}">${progress}<h2 id="setup-title" tabindex="-1">${escape(title)}</h2>` +
      `<p class="intro" id="setup-intro">${intro}</p>${body}${error}${buttons}</div>`;
    keepFocus(transcript, () => { transcript.innerHTML = html; });
    // a new step: the cursor goes to its field, its chosen option, its main button, or its title
    const first = /** @type {HTMLElement | null} */ (transcript.querySelector(".field, [role=radio][tabindex='0']") ||
      (s.step === "done" ? transcript.querySelector('[data-setup="finish"]') : s.step === "changes" ? transcript.querySelector('[data-setup="allowChanges"]') : transcript.querySelector("#setup-title")));
    if (fresh && first) setTimeout(() => first.focus(), 60);
  }

  // The setup's fallback models, opened or closed by you: kept so a redraw doesn't fold them away again.
  transcript.addEventListener("toggle", (event) => {
    const el = /** @type {HTMLElement} */ (event.target);
    if (setupDraft && el.classList?.contains("fallback")) setupDraft.fallbackOpen = /** @type {HTMLDetailsElement} */ (el).open ? "1" : "";
  }, true);

  /** Chooses a model on the setup's list. @param {HTMLElement} el */
  function pickModel(el) {
    if (setupDraft) setupDraft["setup-model"] = String(el.dataset.pickModel);
    for (const option of transcript.querySelectorAll("[data-pick-model]")) {
      option.classList.toggle("on", option === el);
      option.setAttribute("aria-checked", String(option === el));
      option.setAttribute("tabindex", option === el ? "0" : "-1");
    }
  }

  /** What the current step's "next" sends: its inputs. */
  function setupValues() {
    const s = state.setup;
    const value = (/** @type {string} */ id) => /** @type {HTMLInputElement | null} */ (document.getElementById(id))?.value ?? "";
    if (s.step === "endpoint") return { endpoint: value("setup-endpoint") };
    if (s.step === "key") return { key: value("setup-key") };
    if (s.step === "model") return { model: s.models.length ? (setupDraft?.["setup-model"] ?? s.model) : value("setup-model-typed") };
    if (s.step === "docs") return { abouts: [...document.querySelectorAll("[data-about]")].map((el) => /** @type {HTMLInputElement} */ (el).value) };
    if (s.step === "rules") return { rules: value("setup-rules") };
    return {};
  }

  transcript.addEventListener("input", (event) => {
    const el = /** @type {HTMLInputElement} */ (event.target);
    if (!state?.setup || !setupDraft) return;
    if (el.id) setupDraft[el.id] = el.value;
    if (el.dataset.about !== undefined) setupDraft["about-" + el.dataset.about] = el.value;
    if (el.id === "setup-rules") {
      const button = transcript.querySelector('[data-setup="next"]');
      if (button) button.textContent = el.value.trim() ? "Continue" : "Skip";
    }
  });
  transcript.addEventListener("keydown", (event) => {
    const el = /** @type {HTMLElement} */ (event.target);
    if (state?.setup && event.key === "Enter" && el.tagName === "INPUT") {
      event.preventDefault();
      /** @type {HTMLElement | null} */ (transcript.querySelector('[data-setup="next"]'))?.click();
    }
    // the model list is a radio group: the arrows move the choice
    if (state?.setup && el.dataset?.pickModel !== undefined && ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) {
      const options = /** @type {HTMLElement[]} */ ([...transcript.querySelectorAll("[data-pick-model]")]).filter((option) => !option.closest("details:not([open])"));
      const at = options.indexOf(el);
      const n = options.length;
      const to = event.key === "Home" ? 0 : event.key === "End" ? n - 1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? (at + 1) % n : (at - 1 + n) % n;
      event.preventDefault();
      pickModel(options[to]);
      options[to].focus();
    }
  });

  const TRANSCRIPT_WINDOW = 40;
  const TRANSCRIPT_STEP = 40;
  const WINDOW_STRIDE = 20;
  /**
   * Slice top-level transcript items for DOM rendering: keeps the active epoch (from the latest compaction divider)
   * capped to `TRANSCRIPT_WINDOW + extraShown` recent items, stepping in chunks of `WINDOW_STRIDE` so appending
   * new steps doesn't shift the slice and force positional DOM rebuilds on every step.
   * @param {any[]} items @param {number} [extraShown]
   */
  function visibleWindow(items, extraShown = 0) {
    const total = Array.isArray(items) ? items.length : 0;
    if (!total) return { start: 0, hidden: 0, slice: [] };
    if (extraShown === Infinity) return { start: 0, hidden: 0, slice: items };
    let lastCompact = -1;
    for (let i = total - 1; i >= 0; i--) {
      if (items[i]?.kind === "note" && items[i].summary) { lastCompact = i; break; }
    }
    const rawStart = Math.max(0, total - TRANSCRIPT_WINDOW);
    const stepped = Math.floor(rawStart / WINDOW_STRIDE) * WINDOW_STRIDE;
    const baseStart = lastCompact >= 0
      ? Math.max(lastCompact, stepped)
      : stepped;
    let start = Math.max(0, baseStart - Math.max(0, extraShown));
    if (start <= 2) start = 0; // never hide just 1-2 items behind a button
    return { start, hidden: start, slice: start ? items.slice(start) : items };
  }

  let shownChat = ""; // the chat the transcript last showed: a different one arrives without a parade
  let transcriptExtra = 0; // extra earlier top-level items loaded via "Show earlier" (Infinity = all)
  let transcriptVer = 0; // local UI toggle counter (folds, expanded steps, step outputs, load-earlier)
  let transcriptCache = "";
  let transcriptCoreCache = "";
  /** @type {{prevHeight: number, prevTop: number} | null} */
  let pendingScrollAnchor = null;
  /** @type {any[] | null} */
  let lastTranscriptItems = null;
  /** Lazy-loaded tool step outputs for the open chat (cleared on chat switch). @type {Map<string, string>} */
  const stepOutputs = new Map();
  /** Revision key of each cached step output so changed/finalized results invalidate stale provisional text. @type {Map<string, string>} */
  const stepOutputRevs = new Map();
  /** @param {any} item */
  function stepOutRev(item) {
    if (typeof item?.outRev === "string" && item.outRev) return item.outRev;
    return `${item?.pending ? "p" : "c"}:${item?.at ?? ""}:${item?.failed ? 1 : 0}:${item?.summary || ""}`;
  }

  function renderTranscript() {
    const items = state.chat.items;
    const busy = !!state.busy;
    const pending = pendingSends.get(state.chat.id) || null;
    const finishing = !!state.finishing || !!reveal.pending?.finishing || reveal.pending?.busy === false;
    const pendingKey = pending ? `${pending.id}|${pending.queued ? 1 : 0}` : "";
    const steersKey = busy && state.steers?.length ? state.steers.join("\0") : "";
    const welcomeKey = !items.length && !busy && !pending
      ? `${state.modelsProblem || ""}|${state.locks?.endpoint ? 1 : 0}|${state.project?.path || ""}|${state.starters?.length || 0}`
      : "";
    const hasServerHidden = typeof state.chat.itemsHidden === "number";
    const serverHidden = hasServerHidden ? Math.max(0, state.chat.itemsHidden) : 0;
    const waitingApproval = (state.approvals?.length || 0) > 0;
    const coreSig = `${state.chat.id}|${transcriptVer}|${state.chat.itemsKey ?? items.length}|${serverHidden}|${busy ? 1 : 0}|${finishing ? 1 : 0}|${waitingApproval ? 1 : 0}|${busy ? reveal.shown.length : 0}|${busy ? failFlash.active : ""}|${steersKey}|${pendingKey}|${welcomeKey}|${transcriptExtra}`;
    const statusText = busy && !finishing ? formatLiveStatus(state) : "";
    const sig = `${coreSig}|${statusText}|${busy ? state.statusUntil || 0 : 0}`;
    if (items === lastTranscriptItems && sig === transcriptCache) return;
    // Fast path: when only the working status text changed (e.g. 400 ms drafting ticks), update `#status .what` in place
    // instead of rebuilding or patching the transcript.
    if (items === lastTranscriptItems && coreSig === transcriptCoreCache && busy && !finishing && !failFlash.active) {
      const target = document.querySelector(reveal.shown ? "#after-live .what" : "#status .what");
      if (target) {
        target.textContent = statusText || (reveal.shown ? quietLabel() : "Working…");
        const clock = document.querySelector(reveal.shown ? "#after-live .clock" : "#status .clock");
        if (clock) clock.textContent = state.statusUntil ? "" : currentTurnClockText();
        transcriptCache = sig;
        return;
      }
    }
    lastTranscriptItems = items;
    transcriptCoreCache = coreSig;
    transcriptCache = sig;

    const quiet = shownChat !== state.chat.id;
    if (quiet && shownChat) replay(transcript, "swap");
    shownChat = state.chat.id;
    /** @type {string[]} one top-level element each, so only the ones that changed are redrawn */
    const parts = [];
    if (!items.length && !busy && !pending) parts.push(welcome());
    const win = hasServerHidden ? { start: 0, hidden: serverHidden, slice: items } : visibleWindow(items, transcriptExtra);
    if (win.hidden > 0) {
      const more = Math.min(TRANSCRIPT_STEP, win.hidden);
      parts.push(`<div class="load-earlier">` +
        `<button data-load-earlier="more">Show earlier (${more} of ${win.hidden} hidden)</button>` +
        (win.hidden > TRANSCRIPT_STEP ? `<button data-load-earlier="all">Show all</button>` : "") +
        `</div>`);
    }
    /** @type {string[]} consecutive steps share one timeline */
    let timeline = [];
    const endSteps = () => { if (timeline.length) parts.push(`<div class="steps">${timeline.join("")}</div>`); timeline = []; };
    win.slice.forEach((/** @type {any} */ item) => {
      if (item.kind === "step") {
        timeline.push(step(item));
        return;
      }
      endSteps();
      if (item.kind === "fold") {
        parts.push(foldHtml(item));
        return;
      }
      parts.push(itemHtml(item));
    });
    endSteps();
    if (pending && !pending.queued) {
      const pClock = formatClock(Date.now() - pending.startedAt);
      parts.push(`<div class="user sending" data-pending-send="${escape(pending.id)}" data-enter="i:pending:${escape(pending.id)}">${escape(pending.text)}<div class="sending-note"><span class="spinner" aria-hidden="true"></span><span>Sending…</span><span class="clock">${pClock}</span></div></div>`);
    }
    if (busy) {
      const stepRunning = win.slice.some((/** @type {any} */ i) => i.kind === "step" && i.running);
      const clockText = state.statusUntil ? "" : currentTurnClockText();
      if (failFlash.active) {
        if (reveal.shown) {
          parts.push(`<div class="answer" id="live" aria-busy="true">${liveHtml()}</div>`);
        }
        parts.push(`<div class="status fail" id="status" data-enter="s:fail"><span class="fail-dot"></span><span class="what">${escape(failFlash.active)}</span></div>`);
      } else if (reveal.shown && !finishing) {
        parts.push(`<div class="answer" id="live" aria-busy="true">${liveHtml()}</div>`);
        const quietSec = (Date.now() - liveMovedAt) / 1000;
        const showAfter = !!statusText || (!reveal.buffer && quietSec >= 2);
        parts.push(`<div class="status after-live${showAfter ? "" : " waiting"}" id="after-live"><span class="spinner"></span><span class="what">${escape(statusText || quietLabel(quietSec))}</span><span class="clock">${clockText}</span></div>`);
      }
      else if (!finishing && !(pending && !pending.queued && !statusText) && (!waitingApproval || statusText) && (!stepRunning || statusText)) {
        // own top-level node so 400 ms drafting ticks never rebuild the trailing steps list
        parts.push(`<div class="status" id="status" data-enter="s:status"><span class="spinner"></span><span class="what">${escape(statusText || "Working…")}</span><span class="clock">${clockText}</span></div>`);
      }
    }
    // 2. What you typed meanwhile, waiting to go with the next step (✕ takes it back into the box).
    for (const [index, text] of (busy ? state.steers || [] : []).entries()) {
      parts.push(`<div class="user queued" data-enter="q:${escape(text)}">${escape(text)}<div class="queued-note">${ICONS.clock}<span>Goes with the next step</span>` +
        `<button data-unsteer="${index}" title="Take it back (into the box)" aria-label="Take it back">✕</button></div></div>`);
    }
    if (pending && pending.queued) {
      parts.push(`<div class="user queued sending" data-pending-send="${escape(pending.id)}" data-enter="q:pending:${escape(pending.id)}">${escape(pending.text)}<div class="queued-note"><span class="spinner" aria-hidden="true"></span><span>Sending…</span></div></div>`);
    }
    const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    if (quiet) { transcript.innerHTML = ""; shownParts = []; }
    // An empty part draws nothing, so it would throw the patch's count out and redraw everything each time.
    const drawn = parts.filter(Boolean);
    let changed = false;
    keepFocus(transcript, () => { changed = patch(transcript, drawn); });
    if (!items.length && !busy) {
      // The starter cards come in one after another (set here: the CSP drops a style attribute set through innerHTML).
      transcript.querySelectorAll(".starter").forEach((el, i) => /** @type {HTMLElement} */ (el).style.setProperty("--i", String(i)));
    }
    if (changed) entrances(transcript, bornInTranscript, quiet);
    if (pendingScrollAnchor) {
      const anchor = pendingScrollAnchor;
      pendingScrollAnchor = null;
      transcript.scrollTop = anchor.prevTop + (transcript.scrollHeight - anchor.prevHeight);
    } else if (atBottom || stickToBottom) {
      transcript.scrollTop = transcript.scrollHeight;
    }
    stickToBottom = false;
    updateToBottom();
  }

  /** Render a persisted `meta.ask` record as a collapsed `<details class="ask-history">` card. @param {any} item */
  function askHistoryHtml(item) {
    const rec = item.ask;
    if (!rec) return "";
    const status = String(rec.status || "interrupted");
    const options = Array.isArray(rec.options) ? rec.options : [];
    const selected = Array.isArray(rec.selected) ? rec.selected : [];
    const rawText = typeof rec.text === "string" ? rec.text : "";
    const labels = selected.map((/** @type {number} */ idx) => options[idx]).filter((/** @type {any} */ v) => typeof v === "string" && v);
    const noteLine = rawText.replace(/\s+/g, " ").trim();
    const outcome = status === "answered"
      ? ([...labels, ...(noteLine ? [noteLine] : [])].join(" · ") || "Answered")
      : status === "skipped" ? "Skipped"
      : status === "cancelled" ? "Cancelled"
      : "Interrupted";
    const summaryText = `${String(rec.question || "").replace(/\s+/g, " ").trim()} — ${outcome}`;
    const akey = (state?.chat?.id || "") + "|" + (item.id || item.key || "");
    const isOpen = asksOpen.has(akey);
    const badge = rec.total > 1 ? `<span class="ask-history-meta">Question ${Number(rec.index) || 1} of ${Number(rec.total)}</span>` : "";
    const optsHtml = options.length
      ? `<ul class="ask-history-opts">${options.map((/** @type {string} */ opt, /** @type {number} */ idx) => {
          const picked = status === "answered" && selected.includes(idx);
          const recTag = rec.recommended === idx ? " (recommended)" : "";
          return `<li class="${picked ? "picked" : ""}">${picked ? "✓ " : "· "}${escape(opt)}${escape(recTag)}</li>`;
        }).join("")}</ul>`
      : "";
    const ansHtml = status === "answered"
      ? (rawText.trim()
        ? `<div class="ask-history-ans"><span class="ask-history-ans-label">${options.length ? "Note:" : "Answer:"}</span> <span class="ask-history-ans-text">${escape(rawText)}</span></div>`
        : `<div class="ask-history-ans"><span class="ask-history-ans-label">Answered:</span> ${escape(labels.join(" · "))}</div>`)
      : `<div class="ask-history-ans muted">${escape(outcome)}</div>`;
    const steered = item.steer ? `<div class="steered" data-enter="t:${escape(item.id || item.key || "")}"><span class="who">You, with this step</span>${escape(item.steer)}</div>` : "";
    return `<details class="ask-history status-${escape(status)}" data-ask-history="${escape(item.id || item.key || "")}" data-enter="i:${escape(item.id || item.key || "")}"${isOpen ? " open" : ""}>` +
      `<summary class="ask-history-summary"><span class="ask-history-summary-text" title="${escape(summaryText)}">${escape(summaryText)}</span>${ICONS.more}</summary>` +
      `<div class="ask-history-body">${badge}<div class="ask-history-q">${escape(String(rec.question || ""))}</div>${optsHtml}${ansHtml}</div>` +
      `</details>${steered}`;
  }

  /** One chat item (not a step: those share a timeline) as HTML. Its entrance key is its message's, so it's stable. @param {any} item */
  function itemHtml(item) {
    const key = "i:" + (item.key ?? "x");
    if (item.kind === "ask") return askHistoryHtml(item);
    if (item.kind === "user") {
      // Edit and Delete, on hover or focus, on your own messages (not while this chat is working, nor once summarised).
      const acts = item.changeable && !state.busy ? `<div class="msg-acts"><button data-edit-msg="${item.index}" title="Edit: take this message and everything after it back to the box" aria-label="Edit this message">${ICONS.pencil}</button>` +
        `<button data-delete-msg="${item.index}" title="Delete this message and its reply" aria-label="Delete this message">${ICONS.bin}</button></div>` : "";
      const recalledPages = Array.isArray(item.brainRecall?.pages) ? item.brainRecall.pages : [];
      const recallHtml = recalledPages.length
        ? `<details class="brain-recall"><summary>Recalled ${recalledPages.length} Brain page${recalledPages.length === 1 ? "" : "s"}</summary>` +
          `<div class="brain-recall-list">${recalledPages.map((/** @type {any} */ p) =>
            `<div class="brain-recall-item"><button class="link" data-open-brain="${escape(p.id)}">${escape(p.title)}</button> ` +
            `<span class="brain-recall-meta">${escape(p.scope)} · ${escape(p.reason)}</span>` +
            (typeof p.excerpt === "string" && p.excerpt.trim() ? `<div class="brain-recall-excerpt">${escape(p.excerpt)}</div>` : "") +
            `</div>`).join("")}</div></details>`
        : "";
      return `<div class="user${item.resume ? " resume" : ""}" data-enter="${key}">${escape(item.text)}` +
        (item.chips.length ? `<div class="chips">${item.chips.map((/** @type {string} */ c) => `<span class="chip">${escape(c).replace(/^✂/, `<span aria-hidden="true">✂</span>`)}</span>`).join("")}</div>` : "") +
        recallHtml + acts + "</div>";
    }
    // no entrance: an answer arrives word by word, through the fade-in
    if (item.kind === "answer") return `<div class="answer${item.incomplete ? " incomplete" : ""}">${renderedOnce(item.text)}</div>`;
    if (item.kind === "note") {
      if (item.summary) {
        const nkey = (state?.chat?.id || "") + "|" + key;
        return `<details class="note-fold" data-enter="${key}" data-note="${escape(key)}"${notesOpen.has(nkey) ? " open" : ""}>` +
          `<summary class="note" title="Click to read the summary kept for this chat"><span class="note-label">${escape(item.text)}</span>${ICONS.more}</summary>` +
          `<div class="note-body answer">${renderedOnce(item.summary)}</div></details>`;
      }
      return `<div class="note" data-enter="${key}">${escape(item.text)}</div>`;
    }
    return "";
  }

  /** Turns you've opened (by chat and turn): they stay open when the chat is redrawn. */
  const openTurns = new Set();
  /** Compaction dividers you've opened (by chat and note key): they stay open when the chat is redrawn. */
  const notesOpen = new Set();
  /** Clarification history cards you've opened (by chat and item id): they stay open when the chat is redrawn. */
  const asksOpen = new Set();

  /**
   * A finished turn's steps as one row: how many, how many changed something, how long; click to see them (Review and
   * Undo work as ever inside). Review sits on the row when the turn changed anything (one diff a file, from before the
   * turn to now), and Undo all when two or more changes can still be undone. @param {any} item
   */
  function foldHtml(item) {
    const key = state.chat.id + ":" + item.id;
    const open = openTurns.has(key);
    const time = item.worked >= 1000 ? `Worked for ${workedFor(item.worked)}` : "";
    const countOf = (/** @type {number} */ n, /** @type {string} */ label) =>
      !n ? "" : item.steps === 1 && n === 1 ? label : `${n} ${label}`;
    const facts = [
      `${item.steps} step${item.steps === 1 ? "" : "s"}`,
      item.changes ? `${item.changes} change${item.changes === 1 ? "" : "s"}` : "",
      item.failed ? `${item.failed} failed` : "",
      countOf(item.stopped, "stopped"),
      countOf(item.declined, "declined"),
      countOf(item.notRun, "not run"),
      time,
    ].filter(Boolean);
    const label = facts.map(fact => `<span>${escape(fact)}</span>`).join(" · ");
    let inner = "";
    if (open) {
      /** @type {string[]} */
      let run = [];
      const flush = () => { if (run.length) inner += `<div class="steps">${run.join("")}</div>`; run = []; };
      item.items.forEach((/** @type {any} */ sub) => {
        if (sub.kind === "step") { run.push(step(sub)); return; }
        flush();
        inner += itemHtml(sub);
      });
      flush();
    }
    return `<div class="turn-fold${open ? " open" : ""}"><div class="fold-row">` +
      `<button class="fold-head" data-turn="${escape(item.id)}" aria-expanded="${open}" title="${escape(facts.join(" · "))}">${ICONS.more}<span>${label}</span></button>` +
      (item.reviewAll ? `<button class="fold-undo" data-review-task="${item.reviewAll.at}" title="See everything this turn changed: one diff a file, from before the turn to now">${ICONS.review}Review${item.changes > 1 ? " all" : ""}</button>` : "") +
      (item.undoAll ? `<button class="fold-undo" data-undo-task="${item.undoAll.at}" title="Put back every file this turn changed">${ICONS.undo}Undo all ${item.undoAll.count}</button>` : "") +
      `</div>${open ? `<div class="fold-wrap" data-enter="f:${escape(item.id)}"><div class="fold-body">${inner}</div></div>` : ""}</div>`;
  }

  /** An edit's old and new text as lines taken out (−) and put in (+), escaped. @param {string} removed @param {string} added */
  function changeLines(removed, added) {
    const lines = (/** @type {string} */ text, /** @type {string} */ mark, /** @type {string} */ kind) =>
      String(text).split(/\r\n|\r|\n/).map((line) => `<span class="${kind}">${mark} ${escape(line)}</span>`).join("\n");
    return [removed ? lines(removed, "−", "del") : "", added ? lines(added, "+", "add") : ""].filter(Boolean).join("\n");
  }

  /** "Scroll to bottom": shown once the chat's end is more than about a screen's third away. */
  function updateToBottom() {
    const away = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
    const show = !!state && !state.setup && !state.settings && away > Math.max(160, transcript.clientHeight / 3);
    const button = $("to-bottom");
    if (button.classList.contains("hidden") === show) button.classList.toggle("hidden", !show);
  }
  transcript.addEventListener("scroll", updateToBottom, { passive: true });
  window.addEventListener("resize", updateToBottom);
  $("to-bottom").addEventListener("click", () => {
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    transcript.scrollTo({ top: transcript.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    input.focus();
  });

  /** @type {string[]} what each of the transcript's top-level elements was drawn from */
  let shownParts = [];
  /** Source HTML signature per mounted `.step` element so keyed patching ignores `.enter`/`--age` and live elapsed text. @type {WeakMap<Element, string>} */
  const stepSigCache = new WeakMap();

  /** Normalize a `.step` element's raw HTML by stripping live `.time[data-since]` text so running timers don't trigger DOM replacement. @param {string} html */
  function stepSig(html) {
    return html.replace(/(<span class="time" data-since="[^"]*"(?: data-zero="1")?>)[^<]*(<\/span>)/g, "$1$2");
  }

  /** Seed `stepSigCache` for freshly mounted `.steps` containers so the very next tick preserves running spinners. @param {Element} root */
  function seedStepSigs(root) {
    if (typeof root.querySelectorAll !== "function") return;
    for (const el of root.querySelectorAll(".steps > .step[data-step-id]")) {
      if (typeof el.outerHTML === "string") stepSigCache.set(el, stepSig(el.outerHTML));
    }
  }

  /**
   * Keyed per-step DOM patch inside an existing `<div class="steps">` container.
   * Reuses unchanged `.step` nodes by `data-step-id` in place (updating live elapsed text without rebuilding DOM)
   * so running sibling spinners never snap back to `0deg` when another step starts or finishes.
   * @param {Element} existing @param {Element} fresh
   */
  function patchSteps(existing, fresh) {
    /** @type {Map<string, Element>} */
    const byId = new Map();
    for (const child of [...existing.children]) {
      const id = /** @type {HTMLElement} */ (child).dataset?.stepId;
      if (id) byId.set(id, child);
    }
    const desired = [...fresh.children];
    /** @type {Set<Element>} */
    const kept = new Set();
    let cursor = existing.firstElementChild;
    for (const nextNode of desired) {
      const id = /** @type {HTMLElement} */ (nextNode).dataset?.stepId;
      const nextHtml = typeof nextNode.outerHTML === "string" ? nextNode.outerHTML : "";
      const nextSig = stepSig(nextHtml);
      const prev = id ? byId.get(id) : undefined;
      if (prev && stepSigCache.get(prev) === nextSig) {
        kept.add(prev);
        // Update live elapsed clock text in place without replacing the node or resetting its spinner.
        const nextTime = typeof nextNode.querySelector === "function" ? nextNode.querySelector(".time[data-since]") : null;
        if (nextTime && typeof prev.querySelector === "function") {
          const prevTime = prev.querySelector(".time[data-since]");
          if (prevTime && prevTime.textContent !== nextTime.textContent) prevTime.textContent = nextTime.textContent;
        }
        if (prev === cursor) {
          cursor = cursor.nextElementSibling;
        } else {
          existing.insertBefore(prev, cursor);
        }
      } else {
        stepSigCache.set(nextNode, nextSig);
        kept.add(nextNode);
        if (prev && prev === cursor) {
          cursor = cursor.nextElementSibling;
          existing.replaceChild(nextNode, prev);
        } else {
          existing.insertBefore(nextNode, cursor);
          if (prev) prev.remove();
        }
      }
    }
    for (const child of [...existing.children]) {
      if (!kept.has(child)) child.remove();
    }
  }

  /**
   * Bring the transcript up to `parts` (one HTML string per top-level element), replacing only the elements whose
   * HTML changed: a long chat with one new step redraws one element, not hundreds.
   * @param {HTMLElement} container @param {string[]} parts
   */
  function patch(container, parts) {
    const nodes = container.children;
    if (nodes.length !== shownParts.length) {
      container.innerHTML = parts.join("");
      seedStepSigs(container);
      shownParts = parts.slice();
      return true;
    }
    let changed = false;
    // Preserve existing DOM nodes (and scroll anchors / text selection) when the window shifts forward or prepends earlier items.
    if (typeof container.insertBefore === "function" && parts.length > 1 && shownParts.length > 1) {
      const oldBase = shownParts[0].startsWith('<div class="load-earlier">') ? 1 : 0;
      const newBase = parts[0].startsWith('<div class="load-earlier">') ? 1 : 0;
      if (oldBase === newBase && shownParts.length > oldBase && parts.length > newBase && shownParts[oldBase] !== parts[newBase]) {
        const dropAt = shownParts.indexOf(parts[newBase], oldBase + 1);
        const addAt = dropAt < 0 ? parts.indexOf(shownParts[oldBase], newBase + 1) : -1;
        if (dropAt > oldBase) {
          const drop = dropAt - oldBase;
          for (let k = 0; k < drop && nodes[oldBase]; k++) nodes[oldBase].remove();
          shownParts.splice(oldBase, drop);
          changed = true;
        } else if (addAt > newBase) {
          const add = addAt - newBase;
          const ref = nodes[oldBase] || null;
          for (let k = 0; k < add; k++) {
            const holder = document.createElement("template");
            holder.innerHTML = parts[newBase + k];
            const fresh = holder.content.firstElementChild;
            if (fresh) {
              seedStepSigs(fresh);
              container.insertBefore(fresh, ref);
            }
          }
          shownParts.splice(oldBase, 0, ...parts.slice(newBase, newBase + add));
          changed = true;
        }
      }
    }
    for (let index = 0; index < parts.length; index++) {
      if (shownParts[index] === parts[index] && nodes[index]) continue;
      changed = true;
      const holder = document.createElement("template");
      holder.innerHTML = parts[index];
      const fresh = holder.content.firstElementChild;
      if (!fresh) continue;
      const existing = nodes[index];
      if (existing && existing.classList?.contains?.("steps") && fresh.classList?.contains?.("steps")
          && typeof existing.insertBefore === "function" && typeof existing.replaceChild === "function") {
        patchSteps(existing, fresh);
      } else if (existing) {
        seedStepSigs(fresh);
        container.replaceChild(fresh, existing);
      } else {
        seedStepSigs(fresh);
        container.appendChild(fresh);
      }
    }
    while (container.children.length > parts.length) { changed = true; /** @type {Element} */ (container.lastElementChild).remove(); }
    shownParts = parts.slice();
    return changed;
  }

  /** @type {Map<string, string>} an answer's text → its HTML (LRU cache so Show all never thrashes) */
  const renderedAnswers = new Map();
  /** @param {string} text */
  function renderedOnce(text) {
    let html = renderedAnswers.get(text);
    if (html !== undefined) {
      renderedAnswers.delete(text);
      renderedAnswers.set(text, html);
      return html;
    }
    html = markdown(text);
    renderedAnswers.set(text, html);
    if (renderedAnswers.size > 500) renderedAnswers.delete(/** @type {string} */ (renderedAnswers.keys().next().value));
    return html;
  }

  /** A step's label: the tool's name in code type while it waits; after it, the summary with its detail quieter. @param {any} item @param {string} label */
  function stepLabel(item, label) {
    if (item.pending && item.name && label.startsWith(item.name + " ")) return `<span class="tool">${escape(item.name)}</span>${escape(label.slice(item.name.length))}`;
    const cut = label.indexOf(" · ");
    if (cut < 0) return escape(label);
    let detail = escape(label.slice(cut));
    if (item.change && !item.undone) {
      detail = detail.replace(/(^|\s)([−-]\d+)(?=\s|$)/g, `$1<span class="del">$2</span>`).replace(/(^|\s)(\+\d+)(?=\s|$)/g, `$1<span class="add">$2</span>`);
    }
    return `${escape(label.slice(0, cut))}<span class="sub">${detail}</span>`;
  }

  /** @param {any} item */
  function step(item) {
    if (item.ask) return askHistoryHtml(item);
    const hasOut = !!(item.hasOutput || item.output);
    const outText = item.output ?? stepOutputs.get(item.id);
    const shown = open.has(item.id) && hasOut;
    const body = shown ? `<div class="out-wrap" data-enter="o:${escape(item.id)}"><pre class="out${outText === undefined ? " loading" : ""}"><code>${outText === undefined ? "Loading…" : escape(outText)}</code></pre></div>` : "";
    const steered = item.steer ? `<div class="steered" data-enter="t:${escape(item.id)}"><span class="who">You, with this step</span>${escape(item.steer)}</div>` : "";
    if (item.name === "run") {
      const outcome = item.pending ? "" : (item.runOutcome || (item.failed ? "failed" : "ok"));
      const neutral = outcome === "stopped" || outcome === "declined" || outcome === "skipped";
      const cls = item.pending
        ? (item.running ? "running" : item.runState === "approval" ? "waiting run-approval" : "waiting")
        : neutral ? "neutral" : item.failed ? "failed" : "ok";
      const mark = item.pending ? ""
        : item.undone ? ICONS.undo
        : outcome === "stopped" ? ICONS.pause
        : neutral ? ICONS.cross
        : item.failed ? ICONS.cross : ICONS.check;
      const explanation = typeof item.explanation === "string" ? item.explanation.trim() : "";
      const primary = explanation || item.label;
      const statusText = item.runStatus || (item.pending ? (item.running ? "Running" : "Waiting") : (item.failed ? "Failed" : "Done"));
      const time = item.running && item.since
        ? `<span class="time" data-since="${item.since}" data-zero="1">${elapsed(Date.now() - item.since, true)}</span>`
        : !item.pending && typeof item.ms === "number" && item.ms >= 0
          ? `<span class="time" title="Command run time">${runDuration(item.ms)}</span>`
          : "";
      const cmdHint = explanation && item.commandPreview
        ? `<span class="step-cmd" dir="ltr">${escape(item.commandPreview)}</span>`
        : "";
      const meta = `<span class="step-meta"><span class="step-state">${escape(statusText)}</span>${time}${cmdHint}</span>`;
      const tip = explanation && item.commandPreview ? `${primary}\n${item.commandPreview}` : primary;
      const settled = item.pending ? "" : ` data-enter="d:${escape(item.id)}${item.failed ? ":failed" : ""}${item.undone ? ":undone" : ""}"`;
      const stateAttr = item.pending ? (item.runState || (item.running ? "running" : "waiting")) : outcome;
      const inner = `<span class="mark">${mark}</span><span class="sr-only">${escape(statusText)}: </span>` +
        `<span class="step-body"><span class="label" title="${escape(tip)}">${escape(primary)}</span>${meta}</span>${hasOut ? ICONS.more : ""}`;
      const toggle = hasOut ? `<button class="step-toggle" data-step="${escape(item.id)}" aria-expanded="${shown}">${inner}</button>` : `<span class="step-toggle">${inner}</span>`;
      return `<div class="step ${cls} run-step${item.undone ? " undone" : ""}${shown ? " open" : ""}" data-step-id="${escape(item.id)}" data-run-state="${escape(stateAttr)}" data-enter="i:${escape(item.id)}"><div class="step-head"${settled}>` +
        `${toggle}</div>${body}${steered}</div>`;
    }
    const failed = isRealStepFailure(item);
    const cls = item.pending ? (item.running ? "running" : item.held ? "held" : "waiting") : failed ? "failed" : item.failed ? "neutral" : "ok";
    const mark = item.pending ? "" : item.undone ? ICONS.undo : item.runOutcome === "stopped" ? ICONS.pause : item.failed ? ICONS.cross : ICONS.check;
    const acts = item.change && !item.pending
      ? `<span class="acts">${item.previewable ? `<button data-preview-file="${escape(item.path)}" title="Open in Solder Live Preview" aria-label="Preview: ${escape(item.path)}">Preview</button>` : ""}` +
        `${item.noDiff || item.removed ? "" : `<button data-review="${escape(item.id)}" data-index="${item.at}" aria-label="Review: ${escape(item.summary || item.label)}">Review</button>`}` +
        `${item.undone ? "" : `<button data-undo="${escape(item.id)}" data-index="${item.at}" aria-label="Undo: ${escape(item.summary || item.label)}">Undo</button>`}</span>` : "";
    const label = item.pending ? item.label : (item.summary || item.label) + (item.undone ? " · undone" : "");
    const time = item.running && item.since ? `<span class="time" data-since="${item.since}">${elapsed(Date.now() - item.since)}</span>`
      : !item.pending && item.ms >= 1000 ? `<span class="time" title="How long this step took">${duration(item.ms)}</span>` : "";
    // the head's key changes as the step finishes (or is undone), so its mark pops and draws once
    const settled = item.pending ? "" : ` data-enter="d:${escape(item.id)}${item.failed ? ":failed" : ""}${item.undone ? ":undone" : ""}"`;
    // only the label part toggles the output (a button, when there's output); Review and Undo sit beside it
    const said = item.pending ? (item.running ? "Running: " : item.held ? "Finished, waiting for earlier steps: " : "Waiting: ") : failed ? "Failed: " : "";
    const inner = `<span class="mark">${mark}</span>${said ? `<span class="sr-only">${said}</span>` : ""}<span class="label" title="${escape(label)}">${stepLabel(item, label)}</span>` +
      `${hasOut ? ICONS.more : ""}${time}`;
    const toggle = hasOut ? `<button class="step-toggle" data-step="${escape(item.id)}" aria-expanded="${shown}">${inner}</button>` : `<span class="step-toggle">${inner}</span>`;
    return `<div class="step ${cls}${item.undone ? " undone" : ""}${shown ? " open" : ""}" data-step-id="${escape(item.id)}" data-enter="i:${escape(item.id)}"><div class="step-head"${settled}>` +
      `${toggle}${acts}</div>${body}${steered}</div>`;
  }

  function welcome() {
    if (state.modelsProblem === "setup") {
      return `<div class="welcome" data-enter="w:setup"><div class="logo">${ICONS.solder}</div><h2>Set up Solder</h2>` +
        (state.locks?.endpoint ? `<p class="lead">Your organization has set the gateway. Add your key and choose a model, then your own docs and rules if you like.</p>`
          : `<p class="lead">It takes a minute: your gateway's address, your key and a model, then your own docs and rules if you like.</p>`) +
        `<div class="actions"><button class="link-button primary" data-setup="start">Start guided setup</button>` +
        `<button class="link-button" data-action="settings">Settings</button></div></div>`;
    }
    if (state.modelsProblem) {
      return `<div class="welcome" data-enter="w:problem"><div class="logo problem">${ICONS.triangle}</div><h2>Can't reach the endpoint</h2>` +
        `<p class="lead">${escape(state.modelsProblem)}</p>` +
        `<div class="actions"><button class="link-button primary" data-action="refreshModels">Try again</button>` +
        `<button class="link-button" data-action="settings">Settings</button><button class="link-button" data-action="setKey">Set API key</button>` +
        `<button class="link-button" data-setup="start">Guided setup</button></div></div>`;
    }
    // Starter cards: each sends its prompt (from prompt.js, through the extension) and starts the chat.
    const cards = (state.starters || []).map((/** @type {any} */ s, /** @type {number} */ i) =>
      `<button class="starter" data-starter="${escape(s.id)}"><span class="starter-title">${escape(s.title)}</span>` +
      `<span class="starter-blurb">${escape(s.blurb)}</span></button>`).join("");
    const proj = state.project;
    const projPill = proj
      ? `<button class="welcome-project" data-ppage="${escape(proj.path)}" title="Open ${escape(proj.name)}'s rules and skills">${P_FOLDER}<span>${escape(proj.name)}</span></button>`
      : "";
    const lead = proj
      ? `New chat in ${escape(proj.name)}. Its rules and skills apply here.`
      : "Ask about your code, or for a change. Every edit can be reviewed and undone.";
    return `<div class="welcome" data-enter="w:${state.chat.id}"><div class="logo">${ICONS.solder}</div><h2>Solder</h2>${projPill}` +
      `<p class="lead">${lead}</p>` +
      (cards && state.workspace ? `<div class="starters">${cards}</div>` : "") +
      (state.workspace ? `<p class="hint"><kbd>Enter</kbd> sends, <kbd>Shift</kbd>+<kbd>Enter</kbd> adds a line.</p>`
        : `<p class="aside">Open a folder first: Solder works inside a workspace.</p>`) + "</div>";
  }

  let shownApprovals = "";
  let shownModels = "";
  let shownBanner = "";
  let shownComposerBar = "";
  let shownChips = "";
  let shownFooter = "";
  let shownChatMenu = "";

  const ASK_MAX_TEXT_CHARS = 2000;
  /** Per-card unsubmitted drafts & pending lock surviving chat switches & hide/show: `${chatId}:${cardId}` -> `{selected, text, submitting, error}`.
   * @type {Map<string, {selected: number[], text: string, submitting?: boolean, error?: string}>} */
  const askDrafts = new Map();
  let renderedAskKey = "";
  let renderedAskChat = "";
  let renderedAskIndex = 0;
  let renderedAskTotal = 0;
  let askSeqHadFocus = false;
  let askStoppedKey = "";
  /** @type {any} */
  let activeAskCard = null;

  /** Count Unicode codepoints cleanly (matches `src/asks.js` `MAX_TEXT_CHARS = 2000`). @param {string} text */
  function askCodepoints(text) {
    return Array.from(String(text || "")).length;
  }

  /** Refresh disabled states, submit enablement, limit warning, and error message on the mounted `#ask-dock` card. */
  function updateAskControls() {
    const dock = $("ask-dock");
    if (!dock || !activeAskCard || !renderedAskKey) return;
    const draft = askDrafts.get(renderedAskKey) || { selected: [], text: "", submitting: false, error: "" };
    const cpLen = askCodepoints(draft.text);
    const overLimit = cpLen > ASK_MAX_TEXT_CHARS;
    const hasAnswer = draft.selected.length > 0 || draft.text.trim().length > 0;
    const busy = !!draft.submitting;

    const limitEl = /** @type {HTMLElement | null} */ (dock.querySelector(".ask-limit"));
    if (limitEl) {
      if (overLimit) {
        limitEl.textContent = `${cpLen.toLocaleString("en-US")} / ${ASK_MAX_TEXT_CHARS.toLocaleString("en-US")} characters — shorten your answer to submit.`;
        limitEl.classList.remove("hidden");
      } else {
        limitEl.textContent = "";
        limitEl.classList.add("hidden");
      }
    }
    const errEl = /** @type {HTMLElement | null} */ (dock.querySelector(".ask-error"));
    if (errEl) {
      if (draft.error) {
        errEl.textContent = draft.error;
        errEl.classList.remove("hidden");
      } else {
        errEl.textContent = "";
        errEl.classList.add("hidden");
      }
    }
    const submitBtn = /** @type {HTMLButtonElement | null} */ (dock.querySelector('[data-ask-action="submit"]'));
    const skipBtn = /** @type {HTMLButtonElement | null} */ (dock.querySelector('[data-ask-action="skip"]'));
    const stopBtn = /** @type {HTMLButtonElement | null} */ (dock.querySelector('[data-ask-action="stop"]'));
    const textEl = /** @type {HTMLTextAreaElement | null} */ (dock.querySelector(".ask-text"));
    if (submitBtn) submitBtn.disabled = busy || !hasAnswer || overLimit;
    if (skipBtn) skipBtn.disabled = busy;
    if (stopBtn) stopBtn.disabled = busy;
    if (textEl) textEl.disabled = busy;
    dock.querySelectorAll(".ask-opt-input").forEach((el) => {
      /** @type {HTMLInputElement} */ (el).disabled = busy;
    });
  }

  /** Submit `"answer"` or `"skip"` for the currently mounted `#ask-dock` card. @param {"answer" | "skip"} decision */
  function submitAsk(decision) {
    if (!activeAskCard || !renderedAskKey) return;
    const draft = askDrafts.get(renderedAskKey) || { selected: [], text: "", submitting: false, error: "" };
    if (draft.submitting) return;
    if (decision === "answer") {
      const cpLen = askCodepoints(draft.text);
      if (cpLen > ASK_MAX_TEXT_CHARS) return;
      if (draft.selected.length === 0 && draft.text.trim().length === 0) return;
    }
    draft.submitting = true;
    draft.error = "";
    askDrafts.set(renderedAskKey, draft);
    updateAskControls();
    vscode.postMessage({
      type: "decideAsk",
      id: activeAskCard.id,
      chatId: activeAskCard.chatId || state?.chat?.id || "",
      decision,
      selected: decision === "skip" ? [] : [...draft.selected],
      text: decision === "skip" ? "" : draft.text,
    });
  }

  /** Auto-resize the `#ask-dock` custom answer textarea. @param {HTMLTextAreaElement} ta */
  function resizeAskTextarea(ta) {
    ta.style.height = "auto";
    const h = Number(ta.scrollHeight) || 0;
    if (h > 0) ta.style.height = Math.min(h, 140) + "px";
  }

  /**
   * Keyed DOM mount for active `ask_user` cards inside `#ask-dock`.
   * Reuses the mounted DOM whenever `${chatId}:${card.id}` is unchanged so streaming/state updates
   * never clobber radio/checkbox selections, custom textarea text, or focus.
   * Uses strictly `document.createElement` + `.textContent` (zero raw `innerHTML`).
   * @param {any} card
   */
  function renderAskDock(card) {
    const dock = $("ask-dock");
    if (!dock) return;
    const chatId = card?.chatId || state?.chat?.id || "";
    const key = card ? `${chatId}:${card.id}` : "";

    // Clean up settled drafts for the viewed chat (when idle, or when another card in this chat is no longer active).
    if (state?.chat?.id) {
      const prefix = state.chat.id + ":";
      for (const k of [...askDrafts.keys()]) {
        if (k.startsWith(prefix) && (!state.busy || k !== key)) askDrafts.delete(k);
      }
    }

    if (!card || (askStoppedKey && askStoppedKey === key)) {
      const midSequenceGap = !card && !askStoppedKey && !!state?.busy
        && renderedAskChat === (state?.chat?.id || "")
        && renderedAskTotal > 1 && renderedAskIndex > 0 && renderedAskIndex < renderedAskTotal;
      if (renderedAskKey || !dock.classList.contains("hidden")) {
        const hadFocus = dock.contains(document.activeElement);
        dock.classList.add("hidden");
        dock.textContent = "";
        renderedAskKey = "";
        activeAskCard = null;
        if (midSequenceGap) {
          // Preserve multi-question sequence state across the transient empty approvals frame between cards.
          if (hadFocus) askSeqHadFocus = true;
        } else {
          renderedAskChat = "";
          renderedAskIndex = 0;
          renderedAskTotal = 0;
          const restoreFocus = hadFocus || askSeqHadFocus;
          askSeqHadFocus = false;
          if (restoreFocus && input && typeof input.focus === "function") input.focus();
        }
      } else if (!midSequenceGap && (renderedAskIndex > 0 || askSeqHadFocus)) {
        const restoreFocus = askSeqHadFocus;
        renderedAskChat = "";
        renderedAskIndex = 0;
        renderedAskTotal = 0;
        askSeqHadFocus = false;
        if (restoreFocus && input && typeof input.focus === "function") input.focus();
      }
      if (!card) askStoppedKey = "";
      return;
    }

    // Keyed stability: never rebuild DOM when the same card is already mounted.
    if (key === renderedAskKey) {
      activeAskCard = card;
      updateAskControls();
      return;
    }

    const hadFocusInDock = dock.contains(document.activeElement) || (renderedAskChat === chatId && askSeqHadFocus);
    const total = Number(card.total) || 1;
    const idxNow = Number(card.index) || 1;
    const advancing = renderedAskChat === chatId && renderedAskIndex > 0 && idxNow > renderedAskIndex;
    renderedAskKey = key;
    renderedAskChat = chatId;
    renderedAskIndex = idxNow;
    renderedAskTotal = total;
    askSeqHadFocus = false;
    activeAskCard = card;
    askStoppedKey = "";

    const existing = askDrafts.get(key);
    /** @type {{selected: number[], text: string, submitting?: boolean, error?: string}} */
    const draft = existing
      ? { selected: [...existing.selected], text: existing.text, submitting: !!existing.submitting, error: existing.error || "" }
      : { selected: [], text: "", submitting: false, error: "" };
    askDrafts.set(key, draft);

    dock.textContent = "";
    const wrap = document.createElement("div");
    wrap.className = advancing ? "ask-card advancing" : "ask-card";
    wrap.dataset.askId = String(card.id || "");
    wrap.dataset.askChat = String(chatId);
    wrap.dataset.askKey = key;

    // Header
    const head = document.createElement("div");
    head.className = "ask-head";
    const title = document.createElement("div");
    title.className = "ask-title";
    title.setAttribute("role", "status");
    title.setAttribute("aria-live", "polite");
    title.textContent = total > 1 ? `Question ${idxNow} of ${total}` : "Question";
    head.appendChild(title);
    if (total > 1) {
      const dots = document.createElement("div");
      dots.className = "ask-dots";
      dots.setAttribute("aria-hidden", "true");
      for (let d = 1; d <= total; d++) {
        const dot = document.createElement("span");
        dot.className = "ask-dot" + (d < idxNow ? " done" : d === idxNow ? " current" : "");
        dots.appendChild(dot);
      }
      head.appendChild(dots);
    }
    wrap.appendChild(head);

    // Scrollable body
    const body = document.createElement("div");
    body.className = "ask-body";
    const qEl = document.createElement("p");
    qEl.className = "ask-question";
    qEl.id = "ask-q-label";
    qEl.textContent = String(card.question || "");
    body.appendChild(qEl);

    const options = Array.isArray(card.options) ? card.options : [];
    const multi = card.mode === "multiple";
    /** @type {HTMLElement | null} */
    let firstControl = null;
    if (options.length > 0) {
      const list = document.createElement("div");
      list.className = "ask-options";
      list.setAttribute("role", multi ? "group" : "radiogroup");
      list.setAttribute("aria-labelledby", "ask-q-label");
      const radioName = `ask-opt-${String(card.id || "q")}`;
      options.forEach((/** @type {string} */ optLabel, /** @type {number} */ optIdx) => {
        const row = document.createElement("label");
        row.className = "ask-option";
        const control = document.createElement("input");
        control.type = multi ? "checkbox" : "radio";
        control.className = "ask-opt-input";
        control.name = radioName;
        control.value = String(optIdx);
        control.checked = draft.selected.includes(optIdx);
        if (!firstControl) firstControl = control;
        control.addEventListener("change", () => {
          if (multi) {
            const picked = new Set(draft.selected);
            if (control.checked) picked.add(optIdx); else picked.delete(optIdx);
            draft.selected = [...picked].sort((a, b) => a - b);
          } else {
            draft.selected = control.checked ? [optIdx] : [];
          }
          draft.error = "";
          askDrafts.set(key, draft);
          updateAskControls();
        });
        const labelSpan = document.createElement("span");
        labelSpan.className = "ask-opt-text";
        labelSpan.textContent = String(optLabel);
        row.appendChild(control);
        row.appendChild(labelSpan);
        if (card.recommended === optIdx) {
          const rec = document.createElement("span");
          rec.className = "ask-rec";
          rec.textContent = "Recommended";
          row.appendChild(rec);
        }
        list.appendChild(row);
      });
      body.appendChild(list);
    }

    const noteWrap = document.createElement("div");
    noteWrap.className = "ask-note-wrap";
    const ta = document.createElement("textarea");
    ta.className = "ask-text";
    ta.rows = 2;
    ta.placeholder = options.length > 0 ? "Custom answer or note…" : "Your answer…";
    ta.setAttribute("aria-label", options.length > 0 ? "Custom answer or note" : "Your answer");
    ta.value = draft.text;
    if (!firstControl) firstControl = ta;
    ta.addEventListener("input", () => {
      draft.text = ta.value;
      draft.error = "";
      askDrafts.set(key, draft);
      resizeAskTextarea(ta);
      updateAskControls();
    });
    noteWrap.appendChild(ta);

    const limitEl = document.createElement("div");
    limitEl.className = "ask-limit hidden";
    limitEl.setAttribute("role", "alert");
    noteWrap.appendChild(limitEl);
    body.appendChild(noteWrap);

    const errEl = document.createElement("div");
    errEl.className = "ask-error hidden";
    errEl.setAttribute("role", "alert");
    body.appendChild(errEl);
    wrap.appendChild(body);

    // Pinned footer
    const foot = document.createElement("div");
    foot.className = "ask-foot";
    const submitBtn = document.createElement("button");
    submitBtn.type = "button";
    submitBtn.className = "ask-btn primary";
    submitBtn.dataset.askAction = "submit";
    submitBtn.textContent = "Submit";
    submitBtn.addEventListener("click", () => submitAsk("answer"));

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.className = "ask-btn secondary";
    skipBtn.dataset.askAction = "skip";
    skipBtn.textContent = "Skip";
    skipBtn.addEventListener("click", () => submitAsk("skip"));

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "ask-btn ghost";
    stopBtn.dataset.askAction = "stop";
    stopBtn.textContent = "Stop";
    stopBtn.addEventListener("click", () => {
      askStoppedKey = key;
      renderedAskKey = "";
      renderedAskChat = "";
      renderedAskIndex = 0;
      renderedAskTotal = 0;
      askSeqHadFocus = false;
      activeAskCard = null;
      askDrafts.delete(key);
      dock.classList.add("hidden");
      dock.textContent = "";
      vscode.postMessage({ type: "stop", chatId });
    });

    foot.appendChild(submitBtn);
    foot.appendChild(skipBtn);
    foot.appendChild(stopBtn);
    wrap.appendChild(foot);

    // Scoped keyboard safety: Escape is a safe no-op; Ctrl/Cmd+Enter submits; plain Enter inserts newline in textarea.
    wrap.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        submitAsk("answer");
      }
    });

    dock.appendChild(wrap);
    dock.classList.remove("hidden");
    resizeAskTextarea(ta);
    updateAskControls();
    if (hadFocusInDock && firstControl && typeof firstControl.focus === "function") firstControl.focus();
  }

  /**
   * The remembered approvals of the chat on screen, with Forget. Its count is that chat's alone.
   * @param {any} count @param {string} noun @param {string} attr @param {string} title
   */
  function grantStrip(count, noun, attr, title) {
    const n = Number(count) || 0;
    return n > 0 ? `<div class="test-grants"><span>${ICONS.shield} ${n} ${noun}${n === 1 ? "" : "s"} allowed in this chat</span>` +
      `<button class="link-button" ${attr}="${escape(state.chat.id)}" title="${escape(title)}">Forget</button></div>` : "";
  }

  /**
   * One approval card. A test or general command card shows the working folder and the exact command, offers Copy,
   * and offers Allow again only where the extension says this command can be remembered; a general command that
   * can't be says it will ask every time. Its chat travels with its answer, so it never lands in another chat.
   * @param {any} a
   */
  function approvalHtml(a) {
    const id = escape(a.id);
    const command = a.name === "run" ? "run" : a.command ? "tests" : "";
    const explanation = command === "run" && typeof a.explanation === "string"
      ? a.explanation.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()
      : "";
    const repeat = command === "tests"
      ? `<label class="test-repeat"><input type="checkbox" data-repeat-test>Allow this command again in this chat until reload. Test changes require approval again. Imported code may change.</label>`
      : command === "run"
        ? `<label class="test-repeat"><input type="checkbox" data-repeat-run>Remember this command in this chat</label>` : "";
    const described = `ap-what-${id} ap-why-${id}` + (explanation ? ` ap-says-${id}` : "") + (command ? ` ap-test-${id}` : "");
    return `<div class="approval" data-id="${id}" data-chat="${escape(a.chatId || state.chat.id)}"${command ? ` data-kind="${command}"` : ""} data-enter="a:${id}" role="region" aria-label="${command === "run" ? "Approval needed to run a command" : "Approval needed"}">` +
      `<div class="what" id="ap-what-${id}">${ICONS.shield}<span>${escape(a.label)}</span></div><div class="why" id="ap-why-${id}">${escape(a.reason)}</div>` +
      (explanation ? `<div class="model-says" id="ap-says-${id}"><strong>The model says:</strong> ${escape(explanation)}</div>` : "") +
      (a.content ? `<pre><code>${escape(a.content)}</code></pre>` : "") +
      (a.removed !== undefined ? `<pre class="change" aria-label="The text taken out, then the text put in"><code>${changeLines(a.removed, a.added)}${a.cut ? `\n<span class="grey">… (the start of each: Show diff has all of it)</span>` : ""}</code></pre>` : "") +
      (command === "run"
        ? `<div class="test-command" id="ap-test-${id}"><b>Working folder</b><code dir="ltr">${escape(a.cwd)}</code><b>Command</b><pre class="run-cmd"><code dir="ltr" data-test-command>${escape(a.command)}</code></pre></div>`
          + repeat + `<input type="text" data-run-note aria-label="Note for the model (optional)" placeholder="Optional note for the model (sent on Run or Decline)">`
        : command
          ? `<div class="test-command" id="ap-test-${id}"><b>Working folder</b><code dir="ltr">${escape(a.cwd)}</code><b>Command</b><code dir="ltr" data-test-command>${escape(a.command)}</code></div>`
            + repeat + `<input type="text" data-test-note aria-label="Note for the model (optional)" placeholder="Optional note for the model (sent on Run tests or Decline)">`
          : `<input type="text" aria-label="Note for the model" placeholder="A note for the model (optional)">`) +
      `<div class="buttons"><button class="allow" data-decide="allow" aria-describedby="${described}">${command === "run" ? "Run" : command ? "Run tests" : "Allow"}</button>` +
      `<button data-decide="decline" aria-describedby="ap-what-${id}">Decline</button>` +
      (command ? `<button class="show" data-copy-test aria-label="Copy command" title="Copy the command for manual use in the working folder. This does not approve or run it.">${command === "run" ? "Copy" : "Copy command"}</button>` : "") +
      (a.diff ? `<button class="show" data-preview="${id}" title="Open the file as it is beside the file as this change would leave it. Nothing is changed by looking.">Show diff</button>` : "") +
      `</div></div>`;
  }

  function renderComposer() {
    // Active clarification question card (`ask_user`) mounts in dedicated `#ask-dock`, separate from generic approvals.
    const allApprovals = Array.isArray(state.approvals) ? state.approvals : [];
    const askCard = allApprovals.find((/** @type {any} */ a) => a.kind === "ask_user" || a.name === "ask_user") || null;
    const regularApprovals = allApprovals.filter((/** @type {any} */ a) => a.kind !== "ask_user" && a.name !== "ask_user");
    renderAskDock(askCard);

    // approvals (announced through the status region, not as alerts)
    const approvals = grantStrip(state.testGrants, "test command", "data-forget-tests", "Ask again before each test run") +
      grantStrip(state.runGrants, "command", "data-forget-runs", "Ask again before each command") +
      regularApprovals.map(approvalHtml).join("");
    if (approvals !== shownApprovals) { // only when they change: a note you're typing stays put
      shownApprovals = approvals;
      const box = $("approvals");
      const had = /** @type {HTMLElement | null} */ (document.activeElement);
      const inside = had && box.contains(had) ? had : null;
      const old = /** @type {HTMLElement | null} */ (inside?.closest(".approval") || null)?.dataset;
      const what = !inside ? "" : inside.tagName === "INPUT" ? `input[type="${/** @type {HTMLInputElement} */ (inside).type || "text"}"]`
        : inside.dataset.copyTest !== undefined ? "[data-copy-test]"
        : inside.dataset.preview !== undefined ? "[data-preview]" : `[data-decide="${inside.dataset.decide}"]`;
      box.innerHTML = approvals;
      entrances(box, bornInComposer, false);
      if (inside) {
        // A refresh or the next card must never turn a second keypress on Copy, Forget or Decline into Run.
        const same = old?.id && old.chat ? box.querySelector(
          `.approval[data-id="${CSS.escape(old.id)}"][data-chat="${CSS.escape(old.chat)}"] ${what}`) : null;
        const nextEdit = old && !old.kind && inside.dataset.decide === "allow"
          ? box.querySelector(".approval:not([data-kind]) .allow") : null;
        /** @type {HTMLElement} */ (same || nextEdit || input).focus();
      }
    }
    // banner: redrawn only when it changes, so it's announced once and Resume keeps focus
    const banner = $("banner");
    // Other chats working (or waiting for approval, or finished meanwhile): compact pointer to jump straight there.
    const away = state.elsewhere;
    const extra = away && Number(away.count) > 1 ? Number(away.count) - 1 : 0;
    const moreRunning = extra ? ` (+${extra} more running)` : "";
    const moreDone = extra ? ` (+${extra} more)` : "";
    const awayText = !away ? "" : away.done
      ? (away.problem ? `"${away.title}" stopped: ${away.problem}${moreDone}` : `"${away.title}" is done.${moreDone}`)
      : away.waiting ? `"${away.title}" is waiting for your ${away.waitingKind === "ask" ? "answer" : "approval"}.${moreRunning}`
      : `Solder is working in "${away.title}".${moreRunning}`;
    const bannerClass = state.error && !state.busy ? "banner" + (state.error.stopped || state.error.paused ? " soft" : "") + (state.error.paused ? " paused" : "") + (state.error.switchTo ? " offer" : "")
      : away ? "banner soft" + (away.waiting ? " waiting" : "") : "banner hidden";
    const bannerHtml = state.error && !state.busy ? (state.error.stopped || state.error.paused ? ICONS.pause : ICONS.alert) + `<span class="msg">${escape(state.error.message)}` +
      (state.error.switchTo ? ` Everything so far is saved. To carry on now, switch this chat to ${escape(state.error.switchTo.name)} (an Assist model — free depending on your gateway), then resume.`
        : state.error.exhausted ? " Resume once it resets; everything so far is saved." : "") + "</span>" +
      (state.error.switchTo ? `<button class="primary" data-switch="${escape(state.error.switchTo.model)}" title="Assist models are free on gateways that don't count them against your daily allowance. Each step takes a few seconds longer, and there's no thinking level.">Switch to ${escape(state.error.switchTo.name)} and resume</button>` : "") +
      (state.error.paused ? `<button class="primary" data-action="resume" title="Carry on with another ${escape(String(state.error.message.match(/\d+/)?.[0] || ""))} steps">Continue</button><button class="quiet" data-action="dismiss">Stop here</button>`
        : state.error.resumable ? `<button data-action="resume">Resume</button>` : "")
      : away ? (away.done ? (away.problem ? ICONS.pause : ICONS.check) : `<span class="spinner" aria-hidden="true"></span>`) + `<span class="msg">${escape(awayText)}</span>` +
        `<button data-open="${escape(away.id)}">${away.done ? "Open it" : "Go back"}</button>` +
        (away.done ? `<button class="quiet" data-dismiss-away="${escape(away.id)}">Dismiss</button>` : "") : "";
    if (bannerClass + bannerHtml !== shownBanner) {
      shownBanner = bannerClass + bannerHtml;
      const hadFocus = banner.contains(document.activeElement);
      banner.className = bannerClass;
      banner.innerHTML = bannerHtml;
      if (hadFocus) /** @type {HTMLElement} */ (banner.querySelector("button") || input).focus();
    }
    input.placeholder = state.busy ? "Add to this: it goes with the next step…"
      : state.readOnly ? "Ask Solder about your code…" : "Ask Solder to read or change your code…";
    // composer header bar: working folder on the left, contextual actions (e.g. terminal Fix / Explain) on the right
    const barHtml = composerBarHtml(state);
    if (barHtml !== shownComposerBar) {
      shownComposerBar = barHtml;
      keepFocus($("composer-bar"), () => { $("composer-bar").innerHTML = shownComposerBar; }, input);
      $("composer-shell")?.classList.toggle("has-bar", !!shownComposerBar);
    }
    // chips: reserved cleanly for editor context and attachments (folder & action buttons live in the bar above)
    const chips = [];
    if (editor.selection) chips.push(`<button class="chip${chipsOn.selection ? " on" : ""}" data-chip="selection" aria-pressed="${chipsOn.selection}" title="Send the selected lines with your message"><span aria-hidden="true">✂</span> ${escape(base(editor.file))}:${editor.selection}</button>`);
    else if (editor.file) chips.push(`<button class="chip${chipsOn.file ? " on" : ""}" data-chip="file" aria-pressed="${chipsOn.file}" title="Tell Solder which file is open">${escape(base(editor.file))}</button>`);
    // What goes with your next message: text files you attached, terminal captures, and long text you pasted.
    for (const a of state.attachments || []) {
      chips.push(attachmentChipHtml(a, state));
    }
    if (chips.join("") !== shownChips) {
      shownChips = chips.join("");
      keepFocus($("chips"), () => { $("chips").innerHTML = shownChips; }, input);
    }
    const termBtn = $("attach-terminal");
    if (termBtn) {
      const lt = state.lastTerminal;
      termBtn.title = lt
        ? `Attach terminal output: ${lt.label} (or current terminal selection)`
        : "Attach terminal output (highlight lines in the terminal, or run a command with shell integration)";
      const hasAttachedErr = (state.attachments || []).some((/** @type {any} */ a) => a.terminal && a.failed);
      termBtn.classList.toggle("has-term-err", !!(lt && lt.failed && !hasAttachedErr));
    }
    // model
    const model = state.models.find((/** @type {any} */ m) => m.id === state.model);
    $("model-name").textContent = model ? model.name : state.model || "Choose a model";
    $("model-tag").textContent = state.assist ? "Assist" : "";
    $("model-tag").classList.toggle("hidden", !state.assist);
    const locks = state.locks || {};
    /** @type {HTMLButtonElement} */ ($("model-button")).disabled = !!locks.model;
    $("model-button").title = locks.model ? "Set by your organization" : state.assist ? "Model (Assist: free — depends on gateway, no thinking level)" : "Model";
    const models = modelMenuHtml(state.models, state.model, state.defaultModel);
    if (models !== shownModels) { shownModels = models; $("model-menu").innerHTML = models; } // an open menu doesn't flicker
    // effort (Assist models take no thinking level)
    $("effort").classList.toggle("hidden", !!state.assist);
    const level = state.effort === "medium" || state.effort === "high" || state.effort === "xhigh" ? state.effort : "low";
    const effortLabels = /** @type {Record<string, string>} */ ({ low: "Low", medium: "Medium", high: "High", xhigh: "XHigh" });
    const effortBtn = /** @type {HTMLButtonElement | null} */ ($("effort-button"));
    if (effortBtn) {
      effortBtn.dataset.level = level;
      effortBtn.disabled = !!locks.effort;
      effortBtn.title = locks.effort ? "Set by your organization" : `Effort: ${effortLabels[level]}`;
    }
    const effortName = $("effort-name");
    if (effortName) effortName.textContent = effortLabels[level];
    for (const button of $("effort-menu").querySelectorAll("button")) {
      const on = button.dataset.level === level;
      button.classList.toggle("active", on);
      /** @type {HTMLButtonElement} */ (button).disabled = !!locks.effort;
      button.setAttribute("aria-checked", String(on));
    }
    // send / stop
    const canSend = canSendDraft();
    $("send").classList.toggle("hidden", state.busy && !canSend);
    $("stop").classList.toggle("hidden", !state.busy);
    $("send").classList.toggle("idle", !canSend);
    $("send").title = state.busy ? "Send with the next step (Enter)" : "Send (Enter)";
    // footer
    const { html: footHtml, share } = footerHtml(state);
    const footKey = `${footHtml}|${share.toFixed(3)}`;
    if (footKey !== shownFooter) {
      shownFooter = footKey;
      $("footer").innerHTML = footHtml;
      /** @type {HTMLElement | null} */ (document.querySelector("#footer .meter"))?.style.setProperty("--fill", share.toFixed(3));
    }
  }

  /**
   * The model picker's menu HTML. When both Tool and Assist models are offered, groups them under clear headers
   * (role="presentation", skipped by arrow-key menu navigation). @param {any[]} list @param {string} current @param {string} defaultModel
   */
  function modelMenuHtml(list, current, defaultModel) {
    if (!list.length) return `<div class="empty" role="menuitem" aria-disabled="true" tabindex="-1">No models listed.</div>`;
    const row = (/** @type {any} */ m) => `<button role="menuitemradio" aria-checked="${m.id === current}" tabindex="-1" data-model="${escape(m.id)}" class="${m.id === current ? "active" : ""}">` +
      `<span>${escape(m.name)}${m.assist ? ` <span class="tag" title="Assist: free (depends on your gateway), and a message may take more steps. Each step is a few seconds slower, and there's no thinking level.">Assist</span>` : ""}</span>` +
      `${m.name !== m.id ? `<span class="grey">${escape(m.id)}</span>` : ""}${m.id === defaultModel ? `<span class="grey" title="New chats start on it. Right-click a model to change it.">default</span>` : ""}</button>`;
    const tool = list.filter((m) => !m.assist);
    const assist = list.filter((m) => m.assist);
    if (!tool.length || !assist.length) return list.map(row).join("");
    return `<div class="group" role="presentation">Tool models</div>` + tool.map(row).join("") +
      `<div class="group" role="presentation">Assist models · free (depends on gateway)</div>` + assist.map(row).join("");
  }

  /**
   * Composer header strip directly above the input box: current working folder on the left, contextual quick actions
   * (such as Fix / Explain for an attached failed terminal chip) on the right. Returns "" when neither applies.
   * @param {any} s
   */
  function composerBarHtml(s) {
    const parts = [];
    if (s.workspace) {
      parts.push(`<div class="cbar-cwd"><button class="cbar-folder" data-action="folder" title="The folder you're working in: relative paths and searches start here. Click to change.">` +
        `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h4l1.5 1.5H14v6.5H2z"/></svg>` +
        `<span class="cbar-name">${escape(folderLabel(s.folder) || s.workspaceName || "Workspace")}</span>` +
        `<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg></button>` +
        (s.folder ? `<button class="cbar-clear" data-action="clearFolder" title="Back to the whole workspace" aria-label="Use the whole workspace">✕</button>` : "") +
        `</div>`);
    }
    const failedChips = !s.busy ? (s.attachments || []).filter((/** @type {any} */ a) => (a.terminal || a.preview) && a.failed) : [];
    const failedChip = failedChips.length ? failedChips[failedChips.length - 1] : null;
    const local = s.localhostUrl && s.localhostUrl.url ? s.localhostUrl : null;
    if (failedChip || local) {
      const actBtns = [];
      if (local) {
        actBtns.push(`<button class="cbar-act open" data-local-url="${escape(local.url)}" title="Open ${escape(local.url)} in VS Code's Integrated Browser">Open ${escape(local.label || "localhost")}</button>`);
      }
      if (failedChip) {
        const isPreview = !!failedChip.preview;
        const actAttr = isPreview ? "data-preview-act" : "data-term-act";
        const idAttr = isPreview ? "data-preview-id" : "data-term-id";
        const noun = isPreview ? "Live Preview error" : "terminal error";
        const explainNoun = isPreview ? "Live Preview errors" : "terminal output";
        if (!s.readOnly) actBtns.push(`<button class="cbar-act fix" ${actAttr}="fix" ${idAttr}="${escape(failedChip.id)}" title="Ask Solder to fix this ${noun}">Fix</button>`);
        actBtns.push(`<button class="cbar-act" ${actAttr}="explain" ${idAttr}="${escape(failedChip.id)}" title="Ask Solder to explain this ${explainNoun}">Explain</button>`);
      }
      parts.push(`<div class="cbar-acts">${actBtns.join("")}</div>`);
    }
    return parts.join("");
  }

  /** Render one attachment chip inside the composer (Fix / Explain actions live in the composer bar above). @param {any} a @param {any} s */
  function attachmentChipHtml(a, s) {
    const tokWord = Number(a.tokens) === 1 ? "token" : "tokens";
    const cost = a.overLimit ? "over limit" : a.image && s.assist ? "Assist can't see images" : a.byPath ? "by path" : a.tokens ? `~${compact(a.tokens)} ${tokWord}` : "";
    const why = a.image && s.assist ? "Assist models read text only. Remove this image or switch to a Tool model before sending."
      : a.image && a.visual ? `Static Preview shares the full image for this turn only. Each view costs about ${Number(a.tokens).toLocaleString("en-US")} ${tokWord} each time it is sent.`
      : a.overLimit ? "Preview selections must fit in the message. Remove a large attachment before sending."
      : a.image ? `An image, for the model to look at: about ${Number(a.tokens).toLocaleString("en-US")} ${tokWord} with your message and again with each step of the task, then about ${Number(a.later).toLocaleString("en-US")} a step in later ones (sent at low detail).`
      : a.byPath ? "Too long to send whole with the rest: Solder reads the lines it needs from it, so it costs only what's read."
      : a.tokens ? `Sent whole: about ${Number(a.tokens).toLocaleString("en-US")} ${tokWord} with your message, and again with each step of the task.` : "";
    return `<button class="chip on attached${a.terminal ? " terminal" : ""}${a.preview ? " preview" : ""}${a.failed ? " terminal-err" : ""}" data-open-attachment="${escape(a.id)}" title="${escape(a.peek || "")}&#10;&#10;${escape(why)}&#10;${a.overLimit ? "" : "Goes with your next message. "}Click to look at it.">` +
      `${a.image ? ICONS.image : a.terminal ? ICONS.terminal : a.preview ? ICONS.preview : a.paste ? ICONS.clipboard : ICONS.clip}${escape(a.label)}${cost ? `<span class="cost"> · ${escape(cost)}</span>` : ""}</button>` +
      `<button class="chip clear" data-remove-attachment="${escape(a.id)}" title="Don't send it" aria-label="Remove ${escape(a.label)}">✕</button>`;
  }

  /**
   * The footer under the composer: token spend, active lane's live context size, and remaining allowance meter.
   * Only the active lane displays "in context", avoiding duplicate labels after switching lanes mid-chat.
   * @param {any} s
   */
  function footerHtml(s) {
    const footer = [];
    const showToolContext = !s.assist && s.chat.context;
    const cachedPct = !s.assist && s.chat.cachedPct > 0 ? Math.round(s.chat.cachedPct) : 0;
    if (s.chat.tokens || showToolContext) {
      const cacheTip = cachedPct
        ? ` Cached: ${Number(s.chat.cachedTokens || 0).toLocaleString()} prompt tokens (${cachedPct}%)${s.chat.cacheSaved ? `, ~${Number(s.chat.cacheSaved).toLocaleString()} saved` : ""}.`
        : "";
      footer.push(`<span title="Spent: tokens over all this chat's requests.${cacheTip}${showToolContext ? ` In context: what each step sends now; older turns are summarised past ${Number(s.chat.compactAt).toLocaleString()}.` : ""}">` +
        [s.chat.tokens ? `${compact(s.chat.tokens)} spent` : "", cachedPct ? `${cachedPct}% cached` : "", showToolContext ? `${compact(s.chat.context)} in context` : ""].filter(Boolean).join(" · ") + `</span>`);
    }
    const showAssistContext = !!(s.assist && s.chat.assistContext);
    if (s.chat.freeTokens || showAssistContext) {
      footer.push(`<span title="Assist: tokens on Assist models over all this chat's requests, the conversation each one held included (free — depends on your gateway).${showAssistContext ? " In context: the conversation the model holds now; a switch to another model sends it in one message, up to Assist carry-over tokens." : ""}">` +
        [s.chat.freeTokens ? `${compact(s.chat.freeTokens)} assist` : "", showAssistContext ? `${compact(s.chat.assistContext)} in context` : ""].filter(Boolean).join(" · ") + `</span>`);
    }
    const share = s.credits && s.credits.limit ? Math.max(0, Math.min(1, s.credits.remaining / s.credits.limit)) : 0;
    if (s.credits) footer.push(`<span class="left" title="${s.credits.remaining.toLocaleString()} of ${s.credits.limit.toLocaleString()} left">` +
      `${s.credits.limit ? `<span class="meter${share < 0.15 ? " low" : ""}"></span>` : ""}${compact(s.credits.remaining)} left</span>`);
    return { html: footer.join(""), share };
  }

  /** A finished step's time: "1.4s", "12s", "1:05". @param {number} ms */
  /** A turn's working time: "45s", "10m 15s", "1h 4m". @param {number} ms */
  function workedFor(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  }

  function duration(ms) {
    const safe = Math.max(0, Number(ms) || 0);
    const s = safe / 1000;
    if (s < 10) return s.toFixed(1) + "s";
    const total = Math.round(s);
    return total < 60 ? total + "s" : `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  }

  /** A finished `run` step's execution time (shows sub-second runs too, e.g. "<0.1s", "0.4s", "12s", "1:05"). @param {number} ms */
  function runDuration(ms) {
    const safe = Math.max(0, Number(ms) || 0);
    return safe < 100 ? "<0.1s" : duration(safe);
  }

  /** A running step's clock: "3s", "1:05" (starts at "0s" immediately when `showZero` is true). @param {number} ms @param {boolean} [showZero] */
  function elapsed(ms, showZero = false) {
    const s = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
    return s < 1 ? (showZero ? "0s" : "") : s < 60 ? s + "s" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  /** @param {string} file */
  function base(file) { return file.split("/").pop() || file; }

  /** The working folder on its chip: relative as it is; a full path (another workspace folder) by its last two parts. @param {string} folder */
  function folderLabel(folder) {
    if (!/^([A-Za-z]:)?[\\/]/.test(folder)) return folder;
    return folder.split(/[\\/]/).filter(Boolean).slice(-2).join("/");
  }

  /** @param {number} n */
  function compact(n) {
    return n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k" : String(n);
  }

  /** Whether the dropdown shows the archived chats (folded away by default). */
  let archivedOpen = false;
  /** Groups of the dropdown opened or folded by hand, by project key ("" is Other chats): kept while the panel lives. @type {Map<string, boolean>} */
  const menuFolds = new Map();
  /** Current chat-menu search query and extension-returned content matches (id -> snippet, plus rows older than top-100). */
  let chatQuery = "";
  /** @type {Map<string, string> | null} */
  let chatMatches = null;
  /** @type {any[]} */
  let chatMatchRows = [];
  /** @type {any} */
  let chatSearchTimer = null;

  /** Tooltip words for a chat row's status dot. @type {Record<string, string>} */
  const DOT_TITLES = { busy: "Working", waiting: "Waiting for your approval", "waiting-ask": "Waiting for your answer", done: "Finished", error: "Failed" };

  /** Active chat drag state (shared between the chats dropdown and Projects screen). @type {{id: string, project: string, archived: boolean} | null} */
  let dragChat = null;
  /** Currently highlighted drop target while dragging a chat. @type {HTMLElement | null} */
  let dropTarget = null;

  function clearChatDrag() {
    dragChat = null;
    if (dropTarget) { dropTarget.classList.remove("drop-over"); dropTarget = null; }
    for (const el of document.querySelectorAll(".dragging, .drop-over")) el.classList.remove("dragging", "drop-over");
  }

  /** Wire drag-and-drop moving of chat rows onto project drop zones inside `root`. @param {HTMLElement} root */
  function wireChatDrag(root) {
    root.addEventListener("dragstart", (event) => {
      const target = /** @type {HTMLElement | null} */ (event.target);
      const row = /** @type {HTMLElement | null} */ (target?.closest?.('[data-open][draggable="true"]'));
      if (!row || !row.dataset.open) return;
      dragChat = { id: row.dataset.open, project: row.dataset.project || "", archived: row.dataset.archived === "true" };
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        try { event.dataTransfer.setData("text/plain", dragChat.id); } catch { /* ignore */ }
      }
      row.classList.add("dragging");
      closeChatActions(false);
    });
    root.addEventListener("dragover", (event) => {
      if (!dragChat) return;
      const el = /** @type {HTMLElement | null} */ (event.target);
      const zone = /** @type {HTMLElement | null} */ (el?.closest?.("[data-drop-project]:not([data-drop-disabled])"));
      const zoneKey = zone ? (zone.dataset.dropKey ?? "") : "";
      if (zone && (zoneKey !== dragChat.project || dragChat.archived)) {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        if (dropTarget !== zone) {
          dropTarget?.classList.remove("drop-over");
          dropTarget = zone;
          zone.classList.add("drop-over");
        }
      } else if (dropTarget) {
        dropTarget.classList.remove("drop-over");
        dropTarget = null;
      }
    });
    root.addEventListener("dragleave", (event) => {
      if (!dropTarget) return;
      const next = /** @type {Node | null} */ (event.relatedTarget);
      if (!next || !dropTarget.contains(next)) {
        dropTarget.classList.remove("drop-over");
        dropTarget = null;
      }
    });
    root.addEventListener("drop", (event) => {
      if (!dragChat) return;
      const el = /** @type {HTMLElement | null} */ (event.target);
      const zone = /** @type {HTMLElement | null} */ (el?.closest?.("[data-drop-project]:not([data-drop-disabled])"));
      const dragged = dragChat;
      clearChatDrag();
      if (!zone) return;
      const targetProject = zone.dataset.dropProject ?? "";
      const targetKey = zone.dataset.dropKey ?? "";
      if (!dragged.id || (targetKey === dragged.project && !dragged.archived)) return;
      event.preventDefault();
      menuFolds.set(targetKey, true);
      if (zone.dataset.dropToggle !== undefined) projectsShut.delete(zone.dataset.dropToggle);
      vscode.postMessage({ type: "moveChatProject", id: dragged.id, project: targetProject });
    });
    root.addEventListener("dragend", () => clearChatDrag());
  }

  /** One chat row in the dropdown (with optional status dot and search match snippet). @param {any} c @param {string} activeId @param {number} now @param {string} [snippet] @param {boolean} [canDrag] */
  function chatRowHtml(c, activeId, now, snippet = "", canDrag = false) {
    const dotClass = c.dot === "waiting-ask" ? "waiting waiting-ask" : c.dot;
    const dot = c.dot && DOT_TITLES[c.dot] ? `<span class="chat-dot ${escape(dotClass)}" title="${DOT_TITLES[c.dot]}" aria-label="${DOT_TITLES[c.dot]}"></span>` : "";
    const pin = c.pinned ? `<svg class="pin" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2zM8 9.5V14"/></svg>` : "";
    return `<button role="menuitemradio" aria-checked="${c.id === activeId}" tabindex="-1" data-open="${escape(c.id)}" data-pinned="${!!c.pinned}" data-archived="${!!c.archived}" data-project="${escape(c.project || "")}"${canDrag ? ' draggable="true"' : ""} class="${c.id === activeId ? "active" : ""}${snippet ? " has-snippet" : ""}"` +
      ` aria-haspopup="menu" aria-keyshortcuts="Shift+F10">${dot}${pin}<span class="chat-row-body"><span class="chat-row-title">${escape(c.title)}</span>` +
      (snippet ? `<span class="chat-snippet">${escape(snippet)}</span>` : "") +
      `</span><span class="when">${ago(now - c.updated)}</span></button>`;
  }

  /**
   * The chats dropdown. Keeps the search input mounted so typing never loses focus on state ticks, while redrawing
   * the list beneath it. With projects: a group per project, then Other chats; in each group, pinned first, then by age.
   */
  function renderChatMenu() {
    const menu = $("chat-menu");
    if (!menu.querySelector("#chat-search-input")) {
      menu.innerHTML = `<div class="chat-search" role="presentation"><input type="search" id="chat-search-input" placeholder="Search chats…" aria-label="Search chats"></div>` +
        `<div id="chat-menu-list" role="presentation"></div>`;
      const box = /** @type {HTMLInputElement | null} */ (menu.querySelector("#chat-search-input"));
      if (box) {
        box.addEventListener("input", () => {
          chatQuery = box.value;
          chatMatches = null;
          chatMatchRows = [];
          renderChatMenuList();
          if (chatSearchTimer) clearTimeout(chatSearchTimer);
          const q = chatQuery.trim();
          if (q) chatSearchTimer = setTimeout(() => vscode.postMessage({ type: "searchChats", query: q }), 120);
        });
      }
    }
    const box = /** @type {HTMLInputElement | null} */ (menu.querySelector("#chat-search-input"));
    if (box && box.value !== chatQuery) box.value = chatQuery;
    renderChatMenuList();
  }

  function renderChatMenuList() {
    const listEl = $("chat-menu").querySelector("#chat-menu-list");
    if (!listEl || !state) return;
    const now = Date.now();
    const day = 86400000;
    const chev = `<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`;
    const projects = /** @type {any[]} */ (state.projectList || []);
    const canDrag = projects.some((p) => !p.missing);
    const item = (/** @type {any} */ c, snippet = "") => chatRowHtml(c, state.chat.id, now, snippet, canDrag);
    const q = chatQuery.trim().toLowerCase();
    let html = "";
    if (q) {
      const terms = q.split(/\s+/).filter(Boolean);
      const seen = new Set();
      /** @type {any[]} */
      const found = [];
      for (const c of state.chats) {
        if ((chatMatches && chatMatches.has(c.id)) || terms.every((t) => String(c.title || "").toLowerCase().includes(t))) {
          seen.add(c.id);
          found.push(c);
        }
      }
      // Include matches returned by uncapped backend search for chats older than the dropdown's newest 100.
      for (const extra of chatMatchRows) {
        if (extra && extra.id && !seen.has(extra.id)) {
          seen.add(extra.id);
          found.push(extra);
        }
      }
      html = found.length
        ? found.map((/** @type {any} */ c) => item(c, chatMatches?.get(c.id) || "")).join("")
        : `<div class="empty" role="menuitem" aria-disabled="true" tabindex="-1">No matching chats.</div>`;
    } else {
      const byAge = (/** @type {any[]} */ list) => /** @type {[string, any[]][]} */ ([
        ["Pinned", list.filter((c) => c.pinned)],
        ["Today", list.filter((c) => !c.pinned && now - c.updated < day)],
        ["Last 7 days", list.filter((c) => !c.pinned && now - c.updated >= day && now - c.updated < 7 * day)],
        ["Last 30 days", list.filter((c) => !c.pinned && now - c.updated >= 7 * day && now - c.updated < 30 * day)],
        ["Older", list.filter((c) => !c.pinned && now - c.updated >= 30 * day)],
      ]).filter(([, chats]) => chats.length).map(([name, chats]) => `<div class="group" role="presentation">${name}</div>` + chats.map((c) => item(c)).join("")).join("");
      const live = state.chats.filter((/** @type {any} */ c) => !c.archived);
      const archived = state.chats.filter((/** @type {any} */ c) => c.archived);
      if (!projects.length) html = byAge(live);
      else {
        const mine = state.project ? state.project.key : "";
        const plusSvg = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>`;
        const group = (/** @type {string} */ key, /** @type {string} */ folderPath, /** @type {string} */ name, /** @type {any[]} */ chats, /** @type {boolean} */ isProject, /** @type {boolean} */ missing) => {
          const open = menuFolds.get(key) ?? (key === mine || key === "");
          const dropAttrs = missing ? ` data-drop-disabled="true"` : ` data-drop-project="${escape(folderPath)}" data-drop-key="${escape(key)}"`;
          const newBtn = isProject && !missing
            ? `<button class="pfold-new" role="menuitem" tabindex="-1" data-pchat="${escape(folderPath)}" title="New chat in ${escape(name)}" aria-label="New chat in ${escape(name)}">${plusSvg}</button>`
            : "";
          const emptyBody = isProject && !missing
            ? `<button class="pfold-empty-new" role="menuitem" tabindex="-1" data-pchat="${escape(folderPath)}">${plusSvg}<span>New chat in ${escape(name)}</span></button>`
            : `<div class="empty" role="presentation">No chats yet.</div>`;
          return `<div class="pdrop" role="presentation"${dropAttrs}>` +
            `<div class="pfold-row" role="presentation">` +
            `<button class="fold pfold${isProject ? "" : " other"}" role="menuitem" tabindex="-1" data-fold="p:${escape(key)}" aria-expanded="${open}">${isProject ? P_FOLDER : ""}` +
            `<span class="pfold-name">${escape(name)}</span><span class="grey">${chats.length}</span>${chev}</button>${newBtn}</div>` +
            (open ? `<div class="pfold-body" role="presentation">${byAge(chats) || emptyBody}</div>` : "") +
            `</div>`;
        };
        html = [...projects.filter((p) => p.key === mine), ...projects.filter((p) => p.key !== mine)]
          .map((p) => group(p.key, p.path || "", p.name, live.filter((/** @type {any} */ c) => c.project === p.key), true, !!p.missing)).join("") +
          group("", "", "Other chats", live.filter((/** @type {any} */ c) => !c.project), false, false);
      }
      if (archived.length) {
        html += `<button class="fold" role="menuitem" tabindex="-1" data-fold="archived" aria-expanded="${archivedOpen}">Archived · ${archived.length}${chev}</button>` +
          (archivedOpen ? archived.map((c) => item(c)).join("") : "");
      }
      if (!html) html = `<div class="empty" role="menuitem" aria-disabled="true" tabindex="-1">No saved chats yet.</div>`;
    }
    const fullMenuHtml = html + `<div class="sep" role="separator"></div><button class="all-projects" role="menuitem" tabindex="-1" data-action="projects">Projects…</button>`;
    if (fullMenuHtml !== shownChatMenu) {
      shownChatMenu = fullMenuHtml;
      listEl.innerHTML = fullMenuHtml;
    }
  }

  /** The New chat menu (the arrow beside +): a chat in no project, or one in a project of yours. */
  function renderNewMenu() {
    const projects = /** @type {any[]} */ (state.projectList || []).filter((p) => !p.missing);
    $("new-menu").innerHTML = `<button role="menuitem" tabindex="-1" data-action="new">New chat</button>` +
      (projects.length ? `<div class="group" role="presentation">New chat in a project</div>` +
        projects.map((p) => `<button role="menuitem" tabindex="-1" data-new-in="${escape(p.path)}" title="${escape(p.path)}">${P_FOLDER}<span>${escape(p.name)}</span></button>`).join("") : "") +
      `<div class="sep" role="separator"></div><button role="menuitem" tabindex="-1" data-action="projectAdd">New project…</button>`;
  }
  $("new-menu").addEventListener("click", (event) => {
    const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-new-in]"));
    if (!el) return;
    closeMenus();
    focusInput = true;
    vscode.postMessage({ type: "projectChat", path: el.dataset.newIn });
  });
  $("chat-menu").addEventListener("click", (event) => {
    const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-pchat]"));
    if (!el?.dataset.pchat) return;
    closeMenus();
    focusInput = true;
    vscode.postMessage({ type: "projectChat", path: el.dataset.pchat });
  });

  // ---- the right-click menu on a chat: pin, rename, fork, archive, delete ----
  const chatActions = $("chat-actions");
  /** The chat it was opened on, and that chat's row (focus goes back to it). @type {HTMLElement | null} */
  let actionsFor = null;
  /** @param {HTMLElement} row @param {number} x @param {number} y */
  function openChatActions(row, x, y) {
    actionsFor = row;
    const pinned = row.dataset.pinned === "true";
    const archived = row.dataset.archived === "true";
    const curProject = row.dataset.project || "";
    const otherProjects = /** @type {any[]} */ (state?.projectList || []).filter((p) => !p.missing && p.key !== curProject);
    const entry = (/** @type {string} */ action, /** @type {string} */ label) => `<button role="menuitem" tabindex="-1" data-chat-action="${action}">${label}</button>`;
    chatActions.innerHTML = [
      archived ? "" : entry(pinned ? "unpin" : "pin", pinned ? "Unpin" : "Pin"),
      entry("rename", "Rename…"),
      entry("fork", "Fork"),
      otherProjects.length ? entry("moveToProject", "Move to project…") : "",
      curProject ? entry("removeFromProject", "Remove from project") : "",
      entry(archived ? "unarchive" : "archive", archived ? "Unarchive" : "Archive"),
      `<div class="sep" role="separator"></div>`,
      entry("delete", "Delete…"),
    ].join("");
    chatActions.classList.remove("hidden");
    // Where the pointer is, kept inside the panel.
    const width = chatActions.offsetWidth;
    const height = chatActions.offsetHeight;
    chatActions.style.left = Math.max(4, Math.min(x, window.innerWidth - width - 4)) + "px";
    chatActions.style.top = Math.max(4, Math.min(y, window.innerHeight - height - 4)) + "px";
    /** @type {HTMLElement | null} */ (chatActions.querySelector("button"))?.focus();
  }
  function closeChatActions(/** @type {boolean} */ refocus) {
    if (chatActions.classList.contains("hidden")) return;
    chatActions.classList.add("hidden");
    if (refocus && actionsFor && document.body.contains(actionsFor)) actionsFor.focus();
  }
  $("chat-menu").addEventListener("contextmenu", (event) => {
    const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-open]"));
    event.preventDefault();
    if (row) openChatActions(row, event.clientX, event.clientY);
  });
  $("chat-menu").addEventListener("keydown", (event) => {
    const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-open]"));
    if (!row || !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
    event.preventDefault();
    event.stopPropagation();
    const box = row.getBoundingClientRect();
    openChatActions(row, box.left + 24, box.bottom);
  });
  chatActions.addEventListener("keydown", (event) => {
    const items = /** @type {HTMLElement[]} */ ([...chatActions.querySelectorAll("button")]);
    const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeChatActions(true); return; }
    if (event.key === "Tab") { event.preventDefault(); closeChatActions(true); return; }
    const to = event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at <= 0 ? items.length - 1 : at - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
    if (to >= 0) { event.preventDefault(); items[to].focus(); }
  });
  chatActions.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-chat-action]"));
    if (!button || !actionsFor) return;
    const action = button.dataset.chatAction;
    const id = actionsFor.dataset.open;
    closeChatActions(false);
    // Rename, move-to-project and delete ask in VS Code itself; fork opens the copy: the dropdown closes for those.
    if (action === "rename" || action === "delete" || action === "fork" || action === "moveToProject") closeMenus();
    vscode.postMessage({ type: "chatAction", action, id });
  });
  wireChatDrag($("chat-menu"));
  wireChatDrag(transcript);

  // ---- the right-click menu on a model in the model picker: use it in this chat, or make it the default ----
  const modelActions = $("model-actions");
  /** The model's row it was opened on (focus goes back to it). @type {HTMLElement | null} */
  let modelFor = null;
  /** @param {HTMLElement} row @param {number} x @param {number} y */
  function openModelActions(row, x, y) {
    modelFor = row;
    const isDefault = row.dataset.model === state?.defaultModel;
    modelActions.innerHTML = `<button role="menuitem" tabindex="-1" data-model-action="use">Use in this chat</button>` +
      (isDefault ? `<div class="empty" role="menuitem" aria-disabled="true" tabindex="-1">The default for new chats</div>`
        : `<button role="menuitem" tabindex="-1" data-model-action="default" title="New chats start on it (and chats that haven't picked a model)">Set as default</button>`);
    modelActions.classList.remove("hidden");
    const width = modelActions.offsetWidth;
    const height = modelActions.offsetHeight;
    modelActions.style.left = Math.max(4, Math.min(x, window.innerWidth - width - 4)) + "px";
    modelActions.style.top = Math.max(4, Math.min(y, window.innerHeight - height - 4)) + "px";
    /** @type {HTMLElement | null} */ (modelActions.querySelector("button"))?.focus();
  }
  function closeModelActions(/** @type {boolean} */ refocus) {
    if (modelActions.classList.contains("hidden")) return;
    modelActions.classList.add("hidden");
    if (refocus && modelFor && document.body.contains(modelFor)) modelFor.focus();
  }
  $("model-menu").addEventListener("contextmenu", (event) => {
    const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-model]"));
    event.preventDefault();
    if (row) openModelActions(row, event.clientX, event.clientY);
  });
  $("model-menu").addEventListener("keydown", (event) => {
    const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-model]"));
    if (!row || !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
    event.preventDefault();
    event.stopPropagation();
    const box = row.getBoundingClientRect();
    openModelActions(row, box.left + 24, box.top);
  });
  modelActions.addEventListener("keydown", (event) => {
    const items = /** @type {HTMLElement[]} */ ([...modelActions.querySelectorAll("button")]);
    const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeModelActions(true); return; }
    if (event.key === "Tab") { event.preventDefault(); closeModelActions(true); return; }
    const to = event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at <= 0 ? items.length - 1 : at - 1) : -1;
    if (to >= 0 && items.length) { event.preventDefault(); items[to].focus(); }
  });
  modelActions.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-model-action]"));
    if (!button || !modelFor) return;
    const id = modelFor.dataset.model;
    closeModelActions(false);
    closeMenus();
    vscode.postMessage(button.dataset.modelAction === "default" ? { type: "defaultModel", id } : { type: "model", id });
  });

  // ---- the right-click menu on a file's name in an answer: copy, copy as path, open, show in the file explorer ----
  // (VS Code's own menu there offers Cut and a Copy that copies nothing, as nothing is selected.)
  const pathActions = $("path-actions");
  /** The link it was opened on (focus goes back to it). @type {HTMLElement | null} */
  let pathFor = null;
  /** @param {HTMLElement} link @param {number} x @param {number} y */
  function openPathActions(link, x, y) {
    closeMenus();
    pathFor = link;
    const entry = (/** @type {string} */ action, /** @type {string} */ label) => `<button role="menuitem" tabindex="-1" data-path-action="${action}">${label}</button>`;
    const canPreview = PREVIEW_EXT_RE.test(splitPathRef(String(link.dataset.path || "")).path.replace(/\?.*$/, ""));
    pathActions.innerHTML = [entry("copy", "Copy"), entry("copyPath", "Copy as path"), `<div class="sep" role="separator"></div>`,
      entry("open", "Open in VS Code"), ...(canPreview ? [entry("preview", "Preview in Solder")] : []), entry("reveal", "Show in Explorer"), entry("saveAs", "Save copy to…")].join("");
    pathActions.classList.remove("hidden");
    const width = pathActions.offsetWidth;
    const height = pathActions.offsetHeight;
    pathActions.style.left = Math.max(4, Math.min(x, window.innerWidth - width - 4)) + "px";
    pathActions.style.top = Math.max(4, Math.min(y, window.innerHeight - height - 4)) + "px";
    /** @type {HTMLElement | null} */ (pathActions.querySelector("button"))?.focus();
  }
  function closePathActions(/** @type {boolean} */ refocus) {
    if (pathActions.classList.contains("hidden")) return;
    pathActions.classList.add("hidden");
    if (refocus && pathFor && document.body.contains(pathFor)) pathFor.focus();
  }
  transcript.addEventListener("contextmenu", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    const pchat = /** @type {HTMLElement | null} */ (target.closest(".pchat[data-open]"));
    if (pchat) { event.preventDefault(); openChatActions(pchat, event.clientX, event.clientY); return; }
    const link = /** @type {HTMLElement | null} */ (target.closest("a.path-link"));
    if (!link) return; // anywhere else: VS Code's own menu, for selected text
    event.preventDefault();
    openPathActions(link, event.clientX, event.clientY);
  });
  transcript.addEventListener("keydown", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) return;
    const pchat = /** @type {HTMLElement | null} */ (target.closest(".pchat[data-open]"));
    if (pchat) {
      event.preventDefault(); event.stopPropagation();
      const box = pchat.getBoundingClientRect();
      openChatActions(pchat, box.left + 24, box.bottom);
      return;
    }
    const link = /** @type {HTMLElement | null} */ (target.closest("a.path-link"));
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    const box = link.getBoundingClientRect();
    openPathActions(link, box.left + 12, box.bottom);
  });
  transcript.addEventListener("scroll", () => { closePathActions(false); closeChatActions(false); }, { passive: true });
  pathActions.addEventListener("keydown", (event) => {
    const items = /** @type {HTMLElement[]} */ ([...pathActions.querySelectorAll("button")]);
    const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closePathActions(true); return; }
    if (event.key === "Tab") { event.preventDefault(); closePathActions(true); return; }
    const to = event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at <= 0 ? items.length - 1 : at - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
    if (to >= 0) { event.preventDefault(); items[to].focus(); }
  });
  pathActions.addEventListener("click", (event) => {
    event.stopPropagation();
    const button = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-path-action]"));
    if (!button || !pathFor) return;
    const given = String(pathFor.dataset.path || "");
    closePathActions(true);
    // The name as it's shown is what Copy takes; the rest go by the path the link holds (a line number after it is left off).
    vscode.postMessage({ type: "pathAction", action: button.dataset.pathAction, path: given, shown: (pathFor.textContent || "").trim() });
  });

  // ------------------------------------------------------------------ projects --
  // The Projects screen, in the transcript's place as Settings is: your projects with their chats, and one project's
  // page, where its rules and skills can be read in full (they're edited in the editor, which is better at it).

  /** Kept while the panel lives: groups folded shut, groups showing every chat, and skills opened on a page. */
  const projectsShut = new Set();
  const projectsAll = new Set();
  const skillsOpen = new Set();
  let shownProjects = "";
  let shownProjectsShape = "";
  let projectsPage = "";
  let projectFormShown = false;
  let projectsCurrent = ""; // the chat that's open, marked in the lists
  const SHOWN_CHATS = 5;
  const P_FOLDER = `<svg class="pfolder" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 13.5 5.5 8 8.5 2.5 5.5zM2.5 8.5 8 11.5l5.5-3"/></svg>`;
  const P_CHEV = `<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5"/></svg>`;

  /** A group's chats: the newest few, and a link to the rest. @param {any[]} chats @param {string} key @param {string} [projectKeyStr] @param {boolean} [canDrag] @param {string} [newChatPath] */
  function projectChats(chats, key, projectKeyStr = "", canDrag = false, newChatPath = "") {
    if (!chats.length) {
      return `<div class="hint pnone">No chats yet.${newChatPath ? ` <button class="link" data-pchat="${escape(newChatPath)}">Start a chat</button>` : ""}</div>`;
    }
    const all = projectsAll.has(key);
    const now = Date.now();
    const rows = (all ? chats : chats.slice(0, SHOWN_CHATS)).map((/** @type {any} */ c) =>
      `<li><button class="pchat${c.id === projectsCurrent ? " on" : ""}" data-open="${escape(c.id)}" data-project="${escape(c.project ?? projectKeyStr)}" data-pinned="${!!c.pinned}" data-archived="${!!c.archived}"${canDrag ? ' draggable="true"' : ""} aria-haspopup="menu" aria-keyshortcuts="Shift+F10" title="${escape(c.title)}">` +
      `<span class="ptitle">${escape(c.title)}</span><span class="when">${ago(now - c.updated)}</span></button></li>`).join("");
    return `<ul class="pchats">${rows}</ul>` + (chats.length > SHOWN_CHATS
      ? `<button class="link pmore" data-pmore="${escape(key)}">${all ? "Show fewer" : `Show ${chats.length - SHOWN_CHATS} older`}</button>` : "");
  }

  /** One group of the list: a project (or the chats in none), folded or open. */
  function projectGroup(/** @type {string} */ name, /** @type {string} */ folderPath, /** @type {string} */ dropKey, /** @type {any[]} */ chats, /** @type {string} */ buttons, /** @type {boolean} */ isProject, /** @type {boolean} */ canDrag = false, /** @type {boolean} */ missing = false) {
    const shut = projectsShut.has(folderPath);
    const dropAttrs = missing ? ` data-drop-disabled="true"` : canDrag ? ` data-drop-project="${escape(folderPath)}" data-drop-key="${escape(dropKey)}" data-drop-toggle="${escape(folderPath)}"` : "";
    return `<section class="pgroup${isProject ? "" : " other"}"${dropAttrs}><div class="pgroup-head">` +
      `<button class="ptoggle" data-ptoggle="${escape(folderPath)}" aria-expanded="${!shut}">${P_CHEV}${isProject ? P_FOLDER : ""}<span class="pname">${escape(name)}</span></button>` +
      `<span class="count" title="${chats.length} chat${chats.length === 1 ? "" : "s"}">${chats.length}</span>${buttons}</div>` +
      (shut ? "" : projectChats(chats, folderPath, dropKey, canDrag, isProject && !missing ? folderPath : "")) + `</section>`;
  }

  /** @param {any} p */
  function projectListHtml(p) {
    projectsCurrent = p.current;
    const notice = p.notice ? `<div class="settings-notice ${escape(p.noticeKind)}">${escape(p.notice)}</div>` : "";
    const found = p.found.map((/** @type {any} */ f) => `<div class="pfound"><div><b>${escape(f.name)}</b> is a project in this window that isn't one of yours yet.` +
      `<div class="grey ppath" title="${escape(f.path)}">${escape(f.path)}</div></div><span class="pfound-acts"><button class="link-button" data-ppreview="${escape(f.path)}" title="See its rules and skills before you decide: nothing of it is used, and nothing can be changed">Read it first</button> <button class="link-button" data-puse="${escape(f.path)}">Use it…</button></span></div>`).join("");
    const canDrag = p.projects.some((/** @type {any} */ pr) => !pr.missing);
    const groups = p.projects.map((/** @type {any} */ pr) => projectGroup(pr.name + (pr.missing ? " (folder not found)" : ""), pr.path, pr.key || String(pr.path || "").toLowerCase(), pr.chats,
      (pr.missing ? `<button class="link-button" data-premove="${escape(pr.path)}">Remove</button>`
        : `<button class="icon" data-pchat="${escape(pr.path)}" title="New chat in this project" aria-label="New chat in ${escape(pr.name)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg></button>` +
          `<button class="icon" data-ppage="${escape(pr.path)}" title="Open the project: its rules and skills" aria-label="Open the project ${escape(pr.name)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></button>`), true, canDrag, !!pr.missing)).join("");
    const other = projectGroup("Other chats", "", "", p.other, "", false, canDrag, false);
    return `<div class="setup settings projects"><div class="actions-row ptop"><button class="link-button primary" data-padd>New project…</button></div>` +
      (p.projects.length ? "" : `<div class="hint">A project is a folder you work in. Its rules and its own skills are kept in the folder (in a <code>.solder</code> folder beside your files), ` +
        `so the project can be shared by copying the folder. Its chats are grouped here, and work in that folder.</div>`) +
      notice + found + groups + other + `</div>`;
  }

  /** One project's page: everything in it, to read; a few things to change. @param {any} p */
  function projectPageHtml(p) {
    projectsCurrent = p.current;
    const page = p.page;
    if (page.preview) return projectPreviewHtml(p);
    const at = escape(page.path);
    const notice = `<div id="projects-notice" class="settings-notice ${escape(p.noticeKind)}" role="status">${escape(p.notice)}</div>`;
    const rules = page.rules.length
      ? page.rules.map((/** @type {any} */ rule) => `<div class="pfile"><div class="pfile-head"><span class="pfile-name">${escape(rule.name)}</span><span class="grow"></span>` +
          `<button class="link" data-prules="${at}" data-prule-name="${escape(rule.name)}">Edit</button></div><div class="answer pfile-text">${renderedOnce(rule.text)}</div>` +
          (rule.cut ? `<div class="hint warn">Only its first 40,000 characters are used.</div>` : "") + `</div>`).join("")
      : `<div class="hint">This project has no ${escape(page.ruleName)} yet. It's a plain text file in the project's folder saying what the model should always know here ` +
        `(what the project is, the languages and versions, what not to touch).</div><div class="actions-row"><button class="link-button" data-prules="${at}">Create ${escape(page.ruleName)}</button></div>`;
    const skills = page.skills.map((/** @type {any} */ skill, /** @type {number} */ i) => {
      const key = page.path + "|" + skill.name;
      return `<details class="pskill${skill.on ? "" : " off"}" data-pskill="${escape(skill.name)}"${skillsOpen.has(key) ? " open" : ""}><summary><span class="pskill-name">${escape(skill.name)}</span>` +
        `<span class="pskill-when${skill.problem ? " warn" : ""}">${escape(skill.problem || skill.when)}</span>` +
        (page.skillsLocked ? "" : switchHtml(`id="psw-${i}" data-pskill-switch="${escape(skill.name)}" data-on="${!skill.on}"`, skill.on, switchLabel(skill))) + `${P_CHEV}</summary>` +
        `<div class="answer pfile-text">${skill.text ? renderedOnce(skill.text) : `<p class="grey">No instructions yet.</p>`}</div>` +
        (skill.cut ? `<div class="hint warn">Only its first 20,000 characters are used.</div>` : "") +
        `<div class="actions-row"><button class="link" data-pskill-open="${escape(skill.name)}">Edit</button> <button class="link" data-pskill-delete="${escape(skill.name)}">Delete</button></div></details>`;
    }).join("");
    // Your own skills (and your organization's): on or off in this project alone.
    const yours = (page.yours || []).map((/** @type {any} */ skill, /** @type {number} */ i) => `<li class="yskill${skill.on ? "" : " off"}"><div class="yskill-text"><span class="pskill-name">${escape(skill.name)}</span>` +
      (skill.org ? `<span class="org">From your organization</span>` : skill.on !== skill.everywhere ? `<span class="org">${skill.on ? "On in this project only" : "Off in this project"}</span>` : skill.on ? "" : `<span class="org">Off everywhere</span>`) +
      `<div class="hint${skill.problem ? " warn" : ""}">${escape(skill.problem || skill.when)}</div></div>` +
      switchHtml(`id="ysw-${i}" data-pskill-switch="${escape(skill.name)}" data-on="${!skill.on}"`, skill.on, skill.org ? `${skill.name} is your organization's: it's always on.` : switchLabel(skill), skill.org) + `</li>`).join("");
    const skillForm = page.skillsLocked ? `<div class="hint">Your organization sets the skills, so a project's own aren't used.</div>`
      : p.skillForm
        ? `<div class="skill-form"><label class="field-label" for="pf-skillName"><span>Name</span></label>` +
          `<input class="field" id="pf-skillName" spellcheck="false" placeholder="restore steps" maxlength="60">` +
          `<label class="field-label" for="pf-skillWhen"><span>When the model should use it</span></label>` +
          `<input class="field" id="pf-skillWhen" placeholder="Restoring a copy of the database.">` +
          `<div class="hint">It's saved in this project's folder, and only this project's chats are offered it. After Create, write the instructions in the editor.</div>` + notice +
          `<div class="actions-row"><button class="link-button primary" data-pskill-create>Create</button> <button class="link-button" data-pskill-form="">Cancel</button></div></div>`
        : `<div class="actions-row"><button class="link-button" data-pskill-form="1">New skill…</button></div>`;
    return `<div class="setup settings projects ppage"><button class="link pback" data-pback>‹ All projects</button>` +
      section("", `<label class="field-label" for="pf-name"><span>Name</span></label><input class="field" id="pf-name" data-pname="${at}" maxlength="60" value="${escape(page.name)}">` +
        `<div class="hint ppath" title="${at}">${at} · <button class="link" data-preveal="${at}">Show in file explorer</button></div>` + (p.skillForm ? "" : notice) +
        `<div class="actions-row"><button class="link-button primary" data-pchat="${at}">New chat in this project</button></div>`) +
      section("Rules", rules) +
      section("Skills", (skills ? `<div class="pskills">${skills}</div>` : `<div class="hint">No skills of its own yet. A project's skill is instructions for a kind of task here; the model reads it only when a task needs it.</div>`) + skillForm) +
      (yours ? section("Your skills in this project", `<ul class="yskills">${yours}</ul><div class="hint">A switch here is for this project's chats alone, whatever the skill is everywhere else (Settings → Skills). The switches are kept in the project's folder, so they travel with it: someone you share it with gets them, for skills of the same name.</div>`) : "") +
      section("Chats", projectChats(page.chats, page.path, "", false, page.path)) +
      section("Sharing", `<div class="hint">Everything above is in the project's own folder: its rules file, and the <code>.solder</code> folder with its name and skills. ` +
        `The folder is the project: copy or zip it (or just those two) and someone else can use it as it is. <b>Export…</b> makes that zip for you, named after the project. Chats aren't in the folder: they stay on this PC.</div>` +
        `<div class="actions-row"><button class="link-button" data-pexport="${at}">Export…</button> <button class="link-button" data-premove="${at}">Remove from my projects</button></div>`) + `</div>`;
  }

  /**
   * A project that isn't yours yet, read-only: its rules and its skills, as the model would be given them, and the
   * choice to use it. Nothing to edit, switch or create.
   * @param {any} p
   */
  function projectPreviewHtml(p) {
    const page = p.page;
    const at = escape(page.path);
    const rules = page.rules.length
      ? page.rules.map((/** @type {any} */ rule) => `<div class="pfile"><div class="pfile-head"><span class="pfile-name">${escape(rule.name)}</span></div><div class="answer pfile-text">${markdown(rule.text)}</div>` +
          (rule.cut ? `<div class="hint warn">Only its first 40,000 characters are used.</div>` : "") + `</div>`).join("")
      : `<div class="hint">It has no ${escape(page.ruleName)}.</div>`;
    const skills = page.skills.map((/** @type {any} */ skill) => `<details class="pskill"><summary><span class="pskill-name">${escape(skill.name)}</span>` +
      `<span class="pskill-when${skill.problem ? " warn" : ""}">${escape(skill.problem || skill.when)}</span>${P_CHEV}</summary>` +
      `<div class="answer pfile-text">${skill.text ? markdown(skill.text) : `<p class="grey">No instructions.</p>`}</div></details>`).join("");
    return `<div class="setup settings projects ppage"><button class="link pback" data-pback>‹ All projects</button>` +
      section("", `<div class="pname">${escape(page.name)}</div><div class="hint ppath" title="${at}">${at}</div>` +
        `<div class="settings-notice warn" role="status">Not one of your projects: you're reading it before you decide. Its rules and skills are instructions the model would follow in its chats` +
        (page.switched ? `, and it switches ${page.switched} skill${page.switched === 1 ? "" : "s"} on or off in them` : "") + `. None of it is used, and nothing here can be changed, until you choose Use this project.` +
        (page.here ? ` (A rules file at the top of a folder open in this window applies to every chat here already, as any workspace's does.)` : "") + `</div>` +
        `<div class="actions-row"><button class="link-button primary" data-puse="${at}">Use this project…</button></div>`) +
      section("Rules", rules) +
      section("Skills", skills ? `<div class="pskills">${skills}</div>` : `<div class="hint">It has no skills of its own.</div>`) + `</div>`;
  }

  /** What a skill's switch on a project's page says. @param {any} skill */
  function switchLabel(skill) {
    return skill.on ? `${skill.name} is on in this project. Click to switch it off here.` : `${skill.name} is off in this project. Click to switch it on here.`;
  }

  function renderProjects() {
    if (dragChat) return;
    const p = state.projects;
    const html = p.page ? projectPageHtml(p) : projectListHtml(p);
    const at = p.page ? p.page.path : "";
    const there = !!transcript.querySelector(".projects");
    if (html === shownProjects && there) return;
    const moved = !there || at !== projectsPage;
    // Staying on the same project page when only the saved name or status notice changed: update those in place
    // so editing Name and immediately clicking "New chat in this project" doesn't detach the button mid-click.
    const shape = p.page && !p.page.preview
      ? projectPageHtml({ ...p, notice: "", noticeKind: "", page: { ...p.page, name: "" } })
      : "";
    if (!moved && there && shape && shape === shownProjectsShape) {
      shownProjects = html;
      const noticeEl = document.getElementById("projects-notice");
      if (noticeEl) {
        noticeEl.className = `settings-notice ${p.noticeKind || ""}`.trim();
        noticeEl.textContent = p.notice || "";
      }
      const nameEl = /** @type {HTMLInputElement | null} */ (document.getElementById("pf-name"));
      if (nameEl && document.activeElement !== nameEl && nameEl.value !== p.page.name) nameEl.value = p.page.name;
      return;
    }
    // The name being typed isn't thrown away by a redraw.
    const typing = /** @type {HTMLInputElement | null} */ (document.activeElement && /** @type {HTMLElement} */ (document.activeElement).id === "pf-name" ? document.activeElement : null);
    const typed = typing ? typing.value : null;
    const form = { name: /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillName"))?.value, when: /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillWhen"))?.value };
    shownProjects = html;
    shownProjectsShape = shape;
    projectsPage = at;
    const top = transcript.scrollTop;
    keepFocus(transcript, () => { transcript.innerHTML = html; });
    transcript.scrollTop = moved ? 0 : top;
    const name = /** @type {HTMLInputElement | null} */ (document.getElementById("pf-name"));
    if (name && typed !== null && !moved) name.value = typed;
    const formName = /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillName"));
    const formWhen = /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillWhen"));
    if (formName && form.name !== undefined) formName.value = form.name;
    if (formWhen && form.when !== undefined) formWhen.value = form.when;
    if (formName && !projectFormShown) formName.focus();
    projectFormShown = !!formName;
  }

  /** The new skill form on a project's page. */
  function createProjectSkill() {
    const page = state?.projects?.page;
    if (!page) return;
    vscode.postMessage({ type: "projectSkillNew", path: page.path, name: /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillName"))?.value ?? "",
      when: /** @type {HTMLInputElement | null} */ (document.getElementById("pf-skillWhen"))?.value ?? "" });
  }

  transcript.addEventListener("click", (event) => {
    if (!state?.projects) {
      const pageLink = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-ppage]"));
      if (pageLink?.dataset.ppage) vscode.postMessage({ type: "projects", path: pageLink.dataset.ppage });
      return;
    }
    const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest(
      "[data-padd],[data-puse],[data-ppreview],[data-ptoggle],[data-pmore],[data-pchat],[data-ppage],[data-pback],[data-prules],[data-preveal],[data-premove],[data-pskill-form],[data-pskill-create],[data-pskill-open],[data-pskill-delete],[data-pskill-switch],[data-pexport]"));
    if (!el) return;
    const d = el.dataset;
    const page = state.projects.page?.path || "";
    const fold = (/** @type {Set<string>} */ set, /** @type {string} */ key) => { if (set.has(key)) set.delete(key); else set.add(key); shownProjects = ""; shownProjectsShape = ""; renderProjects(); };
    // A switch in a skill's heading: it switches, and the heading doesn't open or close.
    if (d.pskillSwitch !== undefined) { event.preventDefault(); if (!el.hasAttribute("disabled")) vscode.postMessage({ type: "projectSkillSwitch", path: page, name: d.pskillSwitch, on: d.on === "true" }); }
    else if (d.padd !== undefined) vscode.postMessage({ type: "projectAdd" });
    else if (d.puse !== undefined) vscode.postMessage({ type: "projectAdd", path: d.puse });
    else if (d.ppreview !== undefined) vscode.postMessage({ type: "projectPreview", path: d.ppreview });
    else if (d.ptoggle !== undefined) fold(projectsShut, d.ptoggle);
    else if (d.pmore !== undefined) fold(projectsAll, d.pmore);
    else if (d.pchat !== undefined) { focusInput = true; vscode.postMessage({ type: "projectChat", path: d.pchat }); }
    else if (d.ppage !== undefined) vscode.postMessage({ type: "projects", path: d.ppage });
    else if (d.pback !== undefined) vscode.postMessage({ type: "projects" });
    else if (d.prules !== undefined) vscode.postMessage({ type: "projectRules", path: d.prules, name: d.pruleName || "" });
    else if (d.preveal !== undefined) vscode.postMessage({ type: "projectReveal", path: d.preveal });
    else if (d.premove !== undefined) vscode.postMessage({ type: "projectRemove", path: d.premove });
    else if (d.pexport !== undefined) vscode.postMessage({ type: "projectExport", path: d.pexport });
    else if (d.pskillForm !== undefined) vscode.postMessage({ type: "projectSkillForm", open: d.pskillForm === "1" });
    else if (d.pskillCreate !== undefined) createProjectSkill();
    else if (d.pskillOpen !== undefined) vscode.postMessage({ type: "projectSkillOpen", path: page, name: d.pskillOpen });
    else if (d.pskillDelete !== undefined) vscode.postMessage({ type: "projectSkillDelete", path: page, name: d.pskillDelete });
  });
  // The project's name before the chat's title opens the project's page.
  $("chat-project").addEventListener("click", (event) => {
    event.stopPropagation();
    const at = /** @type {HTMLElement} */ (event.currentTarget).dataset.ppage;
    if (at) { closeMenus(); vscode.postMessage({ type: "projects", path: at }); }
  });
  // The project chip under the box opens the project's page.
  $("chips").addEventListener("click", (event) => {
    const el = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-ppage]"));
    if (el) vscode.postMessage({ type: "projects", path: el.dataset.ppage });
  });
  // A skill or compaction summary opened to read stays open when the page is redrawn.
  transcript.addEventListener("toggle", (event) => {
    const el = /** @type {HTMLDetailsElement} */ (event.target);
    if (el.dataset?.askHistory && state?.chat?.id) {
      const key = state.chat.id + "|" + el.dataset.askHistory;
      if (el.open) asksOpen.add(key); else asksOpen.delete(key);
      const idx = Array.from(transcript.children || []).indexOf(el);
      if (idx >= 0 && idx < shownParts.length) {
        shownParts[idx] = el.open
          ? shownParts[idx].replace(/^(<details\b[^>]*?)( open)?(>)/, "$1 open$3")
          : shownParts[idx].replace(/^(<details\b[^>]*?) open(>)/, "$1$2");
      }
      return;
    }
    if (el.dataset?.note && state?.chat?.id) {
      const key = state.chat.id + "|" + el.dataset.note;
      if (el.open) notesOpen.add(key); else notesOpen.delete(key);
      const idx = Array.from(transcript.children || []).indexOf(el);
      if (idx >= 0 && idx < shownParts.length) {
        shownParts[idx] = el.open
          ? shownParts[idx].replace(/^(<details\b[^>]*?)( open)?(>)/, "$1 open$3")
          : shownParts[idx].replace(/^(<details\b[^>]*?) open(>)/, "$1$2");
      }
      return;
    }
    const page = state?.projects?.page?.path;
    if (!page || !el.dataset?.pskill) return;
    const key = page + "|" + el.dataset.pskill;
    if (el.open) skillsOpen.add(key); else skillsOpen.delete(key);
  }, true);
  // The project's name saves when you leave the field (or press Enter); Enter and Escape work the new skill form.
  transcript.addEventListener("change", (event) => {
    const el = /** @type {HTMLInputElement} */ (event.target);
    if (state?.projects && el.dataset?.pname !== undefined && el.value.trim() !== state.projects.page?.name) vscode.postMessage({ type: "projectRename", path: el.dataset.pname, name: el.value });
  });
  transcript.addEventListener("keydown", (event) => {
    const el = /** @type {HTMLInputElement} */ (event.target);
    if (!state?.projects || el.tagName !== "INPUT") return;
    if (el.id === "pf-name" && event.key === "Enter") { event.preventDefault(); el.blur(); }
    if (el.id === "pf-skillName" || el.id === "pf-skillWhen") {
      if (event.key === "Enter") { event.preventDefault(); createProjectSkill(); }
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); vscode.postMessage({ type: "projectSkillForm", open: false }); }
    }
  });

  /** @param {number} ms */
  function ago(ms) {
    const m = Math.round(ms / 60000);
    return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  }

  const STILL_WORKING = "Still working — long files arrive whole once finished, which can take a minute or two…";
  /** When the streamed words last moved: a reply that's gone quiet after them is writing a tool call. */
  let liveMovedAt = Date.now();
  /** @param {number} [seconds] */
  function quietLabel(seconds = (Date.now() - liveMovedAt) / 1000) {
    return seconds >= 20 ? STILL_WORKING : "Thinking…";
  }

  /** Format active status text, ticking `statusUntil` down locally once per second during rate-limit/retry waits. @param {any} s */
  function formatLiveStatus(s) {
    const base = s?.status || "";
    const until = Number(s?.statusUntil) || 0;
    if (!base || !until) return base;
    const left = Math.ceil((until - Date.now()) / 1000);
    if (s.statusKind === "rate-limit") {
      return left > 0 ? `Rate limit hit — waiting to replenish (${left}s)…` : "Rate limit hit — retrying now…";
    }
    if (s.statusKind === "busy") {
      return left > 0 ? `Gateway busy; retrying (${left}s)…` : "Gateway busy; retrying now…";
    }
    return left > 0 ? base.replace(/\(\d+s\)/, `(${left}s)`) : base.replace(/\s*\(\d+s\)/, " now");
  }

  /** Format elapsed turn duration starting at 1 second ("0:01", "1:05"). @param {number} ms */
  function formatClock(ms) {
    const s = Math.floor(Math.max(0, ms) / 1000);
    return s < 1 ? "" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  /** Effective turn clock anchor for the currently displayed chat. */
  function activeClock() {
    const chatId = state?.chat?.id;
    if (!chatId) return null;
    const entry = turnClocks.get(chatId);
    if (entry) return entry;
    const pending = pendingSends.get(chatId);
    if (pending && !pending.queued) return { turnStartedAt: pending.startedAt, hostStartedAt: 0, statusStartedAt: pending.startedAt };
    return null;
  }

  /** Formatted elapsed time for the current turn, or "" under 1 second. */
  function currentTurnClockText() {
    const clock = activeClock();
    return clock ? formatClock(Date.now() - clock.turnStartedAt) : "";
  }

  /** Keep each chat's turn timer anchored to its real start time without resetting on late paints or carrying across idle gaps.
   * @param {any} was @param {any} message */
  function syncTurnClock(was, message) {
    const chatId = message?.chat?.id;
    if (!chatId) return;
    if (!message.busy) {
      if (!pendingSends.has(chatId)) turnClocks.delete(chatId);
      return;
    }
    const now = Date.now();
    const hostTurn = Number(message.turnStartedAt) || 0;
    const hostStatus = Number(message.statusStartedAt) || 0;
    const prev = turnClocks.get(chatId);
    let turnStartedAt = hostTurn > 0 ? hostTurn : now;
    let hostStartedAt = hostTurn;
    if (prev) {
      if (hostTurn > 0) {
        if (prev.hostStartedAt === hostTurn) turnStartedAt = prev.turnStartedAt;
        else if (prev.hostStartedAt === 0 && hostTurn >= prev.turnStartedAt && hostTurn - prev.turnStartedAt < 30_000) {
          turnStartedAt = Math.min(prev.turnStartedAt, hostTurn);
        }
      } else if (was && was.chat?.id === chatId && was.busy) {
        turnStartedAt = prev.turnStartedAt;
        hostStartedAt = prev.hostStartedAt;
      } else if (prev.hostStartedAt === 0 && now - prev.turnStartedAt < 30_000) {
        turnStartedAt = prev.turnStartedAt;
      }
    }
    const drafting = (/** @type {string} */ s) => String(s || "").endsWith(" so far");
    let statusStartedAt = hostStatus > 0 ? hostStatus : (hostTurn > 0 ? hostTurn : now);
    if (!(hostStatus > 0)) {
      if (prev && was && was.chat?.id === chatId && was.busy && (was.status === message.status || (drafting(was.status) && drafting(message.status)))) {
        statusStartedAt = prev.statusStartedAt;
      }
    }
    turnClocks.set(chatId, { turnStartedAt, hostStartedAt, statusStartedAt });
  }

  /** Clear pre-stream thinking/session status locally when live text arrives (matching host delta handling). */
  function clearPreStreamStatus() {
    if (!state?.status || state.statusUntil) return;
    if (state.status === "Couldn't summarise the older part of this chat; sending it as it is.") return;
    if (String(state.status).endsWith(" so far")) return;
    state.status = "";
  }

  /** Whether Solder's side bar view is currently visible (pauses idle/pet timers when collapsed). */
  let panelVisible = true;

  /** Update textContent only when changed to avoid unnecessary DOM mutations on 250 ms clock ticks.
   * @param {Element | null} el @param {string} next */
  function setTextIfChanged(el, next) {
    if (el && el.textContent !== next) el.textContent = next;
  }

  // Turn and step clocks: tick every 250 ms while active so 0:01 appears promptly at 1 s without phase lag.
  setInterval(() => {
    const chatId = state?.chat?.id;
    const pending = chatId ? pendingSends.get(chatId) : null;
    if (!panelVisible || (!state?.busy && !pending)) return;
    if (pending && !pending.queued) {
      const pClock = document.querySelector(".user.sending .clock");
      setTextIfChanged(pClock, formatClock(Date.now() - pending.startedAt));
    }
    if (!state?.busy) return;
    const finishing = !!state.finishing || !!reveal.pending?.finishing || reveal.pending?.busy === false;
    for (const time of document.querySelectorAll(".step .time[data-since]")) {
      const el = /** @type {HTMLElement} */ (time);
      setTextIfChanged(el, elapsed(Date.now() - Number(el.dataset.since), el.dataset.zero === "1"));
    }
    if (finishing) return;
    const countingDown = !!(state.status && Number(state.statusUntil) > 0);
    const liveStatus = countingDown ? formatLiveStatus(state) : "";
    const clockText = countingDown ? "" : currentTurnClockText();
    const after = document.getElementById("after-live");
    if (after) {
      const quiet = (Date.now() - liveMovedAt) / 1000;
      const waitingNow = !state?.status && (quiet < 2 || !!reveal.buffer);
      after.classList.toggle("waiting", waitingNow);
      const what = after.querySelector(".what");
      if (what) {
        if (countingDown) setTextIfChanged(what, liveStatus);
        else if (!state?.status) setTextIfChanged(what, quietLabel(quiet));
      }
      setTextIfChanged(after.querySelector(".clock"), waitingNow ? "" : clockText);
    }
    const clock = document.querySelector("#status .clock");
    if (!clock) return;
    const label = document.querySelector("#status .what");
    if (countingDown) {
      setTextIfChanged(clock, "");
      if (label) setTextIfChanged(label, liveStatus);
      return;
    }
    setTextIfChanged(clock, clockText);
    const phaseAnchor = activeClock()?.statusStartedAt || Date.now();
    const phaseSeconds = Math.floor(Math.max(0, Date.now() - phaseAnchor) / 1000);
    const isThinking = !state?.status || state.status === "Thinking…";
    if (label && phaseSeconds >= 15 && !state?.assist && (state?.effort === "high" || state?.effort === "xhigh") && isThinking) {
      setTextIfChanged(label, state.effort === "xhigh" ? "Thinking hard on XHigh effort…" : "Thinking hard on High effort…");
    } else if (label && phaseSeconds >= 20 && isThinking) {
      setTextIfChanged(label, STILL_WORKING);
    }
  }, 250);

  // ------------------------------------------------- the fade-in (as Alloy) --
  // One word per tick, each fading in where it lands in the formatted text. Only a backlog (a burst from
  // the gateway, or the reply already finished) speeds it up, so the text never falls far behind.

  const FADE_MS = 380; // keep in step with .fade in panel.css
  const TICK_MS = 30;
  const reveal = { received: "", shown: "", buffer: "", headLen: 0, headHtml: "", /** @type {{text: string, born: number}[]} */ spans: [],
    /** @type {any} */ timer: null, /** @type {any} */ pending: null };

  /**
   * Find the end of the last completed Markdown block (blank line outside an open code fence) so streaming
   * answers render settled blocks once and re-parse only the active trailing block on each 30 ms tick.
   * @param {string} text
   */
  function splitCompletedBlocks(text) {
    const s = String(text || "");
    let pos = 0;
    let fenceChar = "";
    let fenceLen = 0;
    let lastBoundary = 0;
    while (pos < s.length) {
      const nl = s.indexOf("\n", pos);
      const end = nl < 0 ? s.length : nl;
      const line = s.slice(pos, end).replace(/\r$/, "");
      if (fenceChar) {
        const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
        if (closeRe.test(line)) { fenceChar = ""; fenceLen = 0; }
      } else {
        const open = /^\s*(`{3,}|~{3,})/.exec(line);
        if (open) { fenceChar = open[1][0]; fenceLen = open[1].length; }
        else if (!line.trim() && nl >= 0) lastBoundary = nl + 1;
      }
      if (nl < 0) break;
      pos = nl + 1;
    }
    return lastBoundary;
  }

  /** Advance cached completed-block prefix for `#live` and return full inner HTML. */
  function liveHtml() {
    const split = splitCompletedBlocks(reveal.shown);
    if (split > reveal.headLen) {
      reveal.headHtml += markdown(reveal.shown.slice(reveal.headLen, split));
      reveal.headLen = split;
    }
    const tail = reveal.shown.slice(reveal.headLen);
    return `<div class="live-head">${reveal.headHtml}</div><div class="live-tail">${tail ? markdown(closeOpenMarks(tail)) : ""}</div>`;
  }

  /**
   * How many characters appear this tick. A word at a time while they arrive at a reading pace; a backlog is drawn
   * down by a share of itself, so however much came at once the screen is a second or two behind at most (a fixed 18 a
   * tick left a long answer appearing for half a minute after it had finished). Once the reply is done and the next
   * state is waiting (`pending`: the finished answer, an approval, an error, with their buttons), what's left
   * appears within about half a second. With reduced motion, at once.
   * @param {number} length what's waiting to appear @param {boolean} pending @param {boolean} calm
   */
  function revealTake(length, pending, calm) {
    if (calm) return length;
    if (pending) return Math.max(40, Math.ceil(length / 4));
    if (length <= 360) return 1;
    return Math.max(Math.min(18, Math.ceil(length / 30)), Math.ceil((length - 900) / 20));
  }

  function resetReveal() {
    if (reveal.timer) clearTimeout(reveal.timer);
    Object.assign(reveal, { received: "", shown: "", buffer: "", headLen: 0, headHtml: "", spans: [], timer: null, pending: null });
    liveMovedAt = Date.now();
  }

  /** Immediately finish any pending reveal animation and apply the queued (or supplied) state. @param {any} [nextState] */
  function flushReveal(nextState = null) {
    if (reveal.timer) { clearTimeout(reveal.timer); reveal.timer = null; }
    const target = nextState || reveal.pending;
    reveal.pending = null;
    reveal.spans = [];
    if (target) {
      if (target.live) { reveal.received = target.live; reveal.shown = target.live; reveal.buffer = ""; reveal.headLen = 0; reveal.headHtml = ""; }
      applyState(target);
    }
  }

  /** Plain-English wording for a failed mid-turn step flash. @param {any} item */
  function failedStepLabel(item) {
    const map = /** @type {Record<string, string>} */ ({
      edit_file: "An edit didn't go through",
      write_file: "Couldn't write the file",
      move_item: "Couldn't move the file",
      remove_item: "Couldn't remove the file",
      read_file: "Couldn't read the file",
      search: "A search failed",
      find_files: "A file search failed",
      delegate: "A subagent didn't finish",
    });
    return map[String(item?.name || "")] || "A step failed";
  }

  /** Whether a step item represents an actual tool failure (not declined, Not run, or stopped). @param {any} item */
  function isRealStepFailure(item) {
    if (!item || item.kind !== "step" || !item.failed || item.pending) return false;
    if (item.runOutcome === "declined" || item.runOutcome === "stopped" || item.runOutcome === "skipped") return false;
    const summary = String(item.summary || "").replace(/ · with your note$/, "");
    return !/^(Declined|Not run|Command declined|Tests declined)\b/.test(summary)
      && !/ · (?:stopped|Command declined|Tests declined)$/.test(summary);
  }

  /** Mid-turn failed-step red flash queue on the working status line (max 3 queued, 1.8s first / 1.2s queued). */
  const failFlash = { active: "", /** @type {string[]} */ queue: [], /** @type {any} */ timer: null, /** @type {Set<string>} */ seen: new Set(), chatId: "" };
  function clearFailFlash() {
    if (failFlash.timer) clearTimeout(failFlash.timer);
    failFlash.active = ""; failFlash.queue = []; failFlash.timer = null;
  }
  function advanceFailFlash() {
    failFlash.timer = null;
    if (failFlash.queue.length && state?.busy) {
      failFlash.active = /** @type {string} */ (failFlash.queue.shift());
      failFlash.timer = setTimeout(advanceFailFlash, 1200);
    } else {
      failFlash.active = "";
      failFlash.queue = [];
    }
    if (state) { transcriptVer++; renderTranscript(); }
  }
  /** @param {any} message */
  function trackStepFailures(message) {
    const id = String(message.chat?.id || "");
    const items = message.chat?.items || [];
    if (id !== failFlash.chatId) {
      clearFailFlash();
      failFlash.seen.clear();
      failFlash.chatId = id;
      for (const item of flatItems(items)) if (isRealStepFailure(item) && item.id) failFlash.seen.add(String(item.id));
      return;
    }
    if (!message.busy) { clearFailFlash(); return; }
    if (items === state?.chat?.items) return;
    for (const item of items) {
      if (!isRealStepFailure(item) || !item.id || failFlash.seen.has(String(item.id))) continue;
      failFlash.seen.add(String(item.id));
      const label = failedStepLabel(item);
      if (!failFlash.active) {
        failFlash.active = label;
        failFlash.timer = setTimeout(advanceFailFlash, 1800);
      } else if (failFlash.queue.length < 3) {
        failFlash.queue.push(label);
      }
    }
  }

  /** Rendered Markdown table → tab-separated text for Excel. @param {HTMLTableElement | null} table */
  function tableToTsv(table) {
    if (!table) return "";
    return [...table.querySelectorAll("tr")]
      .map((row) => [...row.querySelectorAll("th, td")].map((cell) => String(cell.textContent || "").replace(/[\t\r\n]+/g, " ").trim()).join("\t"))
      .join("\n");
  }

  /** The pet (/pet, media/pet.js): it's told each state as it's shown, and that you're typing. */
  const pet = /** @type {any} */ (window).SolderPet ? /** @type {any} */ (window).SolderPet.attach($("pet"), window) : null;

  /** @param {any} message */
  function applyState(message) {
    inApplyState = true;
    try {
      const was = state;
      // When `post()` omitted unchanged `items` over IPC, keep the cached array reference for this chat.
      if (message.chat && !Array.isArray(message.chat.items)) {
        const same = was && was.chat?.id === message.chat.id && was.chat.itemsKey === message.chat.itemsKey && Array.isArray(was.chat.items);
        message.chat.items = same ? was.chat.items : [];
        // A lost full update must never give an older button a new address.
        if (!same && message.chat.itemsKey) vscode.postMessage({ type: "refreshTranscript" });
        if (same && typeof message.chat.itemsHidden !== "number" && typeof was.chat.itemsHidden === "number") {
          message.chat.itemsHidden = was.chat.itemsHidden;
        }
      }
      if (!was || was.chat.id !== message.chat.id) { open.clear(); stepOutputs.clear(); stepOutputRevs.clear(); transcriptExtra = 0; stickToBottom = true; resetReveal(); }
      if ((stepOutputs.size || open.size) && Array.isArray(message.chat?.items)) {
        for (const item of flatItems(message.chat.items)) {
          if (item.kind !== "step") continue;
          const cached = stepOutputs.has(item.id);
          const opened = open.has(item.id);
          if (!cached && !opened) continue;
          const rev = stepOutRev(item);
          if (!item.hasOutput) {
            stepOutputs.delete(item.id);
            stepOutputRevs.delete(item.id);
          } else if (stepOutputRevs.get(item.id) !== rev) {
            stepOutputs.delete(item.id);
            if (opened) {
              stepOutputRevs.set(item.id, rev);
              vscode.postMessage({ type: "stepOutput", id: item.id });
            } else {
              stepOutputRevs.delete(item.id);
            }
          }
        }
      }
      if (!message.live) resetReveal(); // that stream is now a saved answer (or none has started)
      announceChanges(was, message);
      trackStepFailures(message);
      if (was?.chat.id !== message.chat.id) {
        if (was) saveDraft();
        input.value = drafts.get(message.chat.id) ?? (was ? "" : input.value);
        hideSlash();
      }
      state = message;
      for (const receipt of message.draftReceipts || []) settleDraft(receipt);
      for (const key of inherited) {
        if ((pendingDrafts.get(key)?.target || key) !== state.chat.id) continue;
        const draftId = pendingDrafts.get(key)?.id;
        if (!message.submitting?.includes(JSON.stringify([key, draftId]))) {
          settleDraft({ chatId: key, draftId, accepted: false });
          announce("Draft recovered. Check chat history before sending again.");
        }
      }
      reconcilePendingSend(message);
      syncTurnClock(was, message);
      if (was?.chat.id !== message.chat.id) { saveDraft(); autosize(); }
      render();
      if (pet) pet.update(state);
    } finally {
      inApplyState = false;
    }
  }

  function stepReveal() {
    reveal.timer = null;
    const now = performance.now();
    if (reveal.buffer) {
      let take = Math.min(reveal.buffer.length, revealTake(reveal.buffer.length, !!reveal.pending, window.matchMedia("(prefers-reduced-motion: reduce)").matches));
      const space = reveal.buffer.indexOf(" ", Math.max(1, take));
      if (space !== -1 && space - take <= 14) take = space + 1;
      else if (space === -1 && reveal.buffer.length <= 14) take = reveal.buffer.length;
      const chunk = reveal.buffer.slice(0, take);
      reveal.buffer = reveal.buffer.slice(take);
      reveal.shown += chunk;
      liveMovedAt = Date.now();
      reveal.spans.push({ text: chunk, born: now });
    }
    reveal.spans = reveal.spans.filter((span) => now - span.born < FADE_MS);
    paintLive(now);
    if (reveal.buffer) {
      reveal.timer = setTimeout(stepReveal, TICK_MS);
    } else if (reveal.pending) {
      const next = reveal.pending;
      reveal.pending = null;
      applyState(next);
    }
  }

  /** @param {number} now */
  function paintLive(now) {
    // Another screen is in the chat's place (Settings, the guided setup, Projects): the words keep arriving and are
    // drawn when you're back. Drawing them now would put the chat over that screen, and lose what you typed there.
    if (state && (state.setup || state.settings || state.projects)) return;
    let live = document.getElementById("live");
    if (!live) { renderTranscript(); live = document.getElementById("live"); if (!live) return; }
    const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    const split = splitCompletedBlocks(reveal.shown);
    let headEl = /** @type {HTMLElement | null} */ (live.querySelector(".live-head"));
    let tailEl = /** @type {HTMLElement | null} */ (live.querySelector(".live-tail"));
    if (!headEl || !tailEl) {
      live.innerHTML = liveHtml();
      tailEl = /** @type {HTMLElement | null} */ (live.querySelector(".live-tail"));
    } else {
      if (split > reveal.headLen) {
        const addedHtml = markdown(reveal.shown.slice(reveal.headLen, split));
        reveal.headHtml += addedHtml;
        reveal.headLen = split;
        if (typeof headEl.insertAdjacentHTML === "function") headEl.insertAdjacentHTML("beforeend", addedHtml);
        else headEl.innerHTML = reveal.headHtml;
      }
      const tail = reveal.shown.slice(reveal.headLen);
      tailEl.innerHTML = tail ? markdown(closeOpenMarks(tail)) : "";
    }
    if (tailEl && reveal.spans.length) fadeNewest(tailEl, reveal.spans, now);
    if (atBottom) transcript.scrollTop = transcript.scrollHeight;
  }

  /** A **bold** or `code` opened on the last line isn't closed yet: close it for showing. @param {string} text */
  function closeOpenMarks(text) {
    const opening = text.match(/(^|\n)[ \t]*`{1,3}[\w+#.-]*$/);
    if (opening) text = text.slice(0, opening.index);
    if (((text.match(/```/g) || []).length) % 2 === 1) return text;
    const lastLine = text.slice(text.lastIndexOf("\n") + 1);
    let closing = "";
    if (((lastLine.replace(/```/g, "").match(/`/g) || []).length) % 2 === 1) closing += "`";
    const outside = lastLine.replace(/`[^`]*`?/g, "");
    if (((outside.match(/\*\*/g) || []).length) % 2 === 1) closing += "**";
    return closing ? text + closing : text;
  }

  /** Wrap the newest characters in fading spans, each chunk on its own clock. */
  function fadeNewest(/** @type {HTMLElement} */ container, /** @type {{text: string, born: number}[]} */ spans, /** @type {number} */ now) {
    const shown = (/** @type {string} */ text) => text.replace(/^\s*(?:[-+*]|\d+\.)\s+/gm, "").replace(/^\s*#{1,6}\s+/gm, "")
      .replace(/^\s*>\s?/gm, "").replace(/\*\*|__|`|\*/g, "").replace(/\s+/g, "");
    const nodes = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest("button") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    while (walker.nextNode()) nodes.push(/** @type {Text} */ (walker.currentNode));
    let index = nodes.length - 1;
    for (let s = spans.length - 1; s >= 0 && index >= 0; s--) {
      let need = shown(spans[s].text).length;
      const age = Math.max(0, Math.min(FADE_MS - 10, Math.round(now - spans[s].born)));
      while (need > 0 && index >= 0) {
        const node = nodes[index];
        const text = node.nodeValue || "";
        let cut = text.length;
        let counted = 0;
        while (cut > 0 && counted < need) { cut--; if (!/\s/.test(text[cut])) counted++; }
        if (counted === 0) { index--; continue; }
        const piece = cut > 0 ? node.splitText(cut) : node;
        const wrap = document.createElement("span");
        wrap.className = "fade";
        wrap.style.animationDelay = `-${age}ms`;
        piece.parentNode?.insertBefore(wrap, piece);
        wrap.appendChild(piece);
        need -= counted;
        if (cut === 0) index--;
      }
    }
  }

  // ------------------------------------------------------------------ events --

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "state") {
      // Carry forward cached `items` if a newer deferred state omitted unchanged `items` after an earlier deferred state included them.
      if (message.chat && !Array.isArray(message.chat.items) && reveal.pending?.chat?.id === message.chat.id &&
          reveal.pending.chat.itemsKey === message.chat.itemsKey && Array.isArray(reveal.pending.chat.items)) {
        message.chat.items = reveal.pending.chat.items;
        if (typeof message.chat.itemsHidden !== "number" && typeof reveal.pending.chat.itemsHidden === "number") {
          message.chat.itemsHidden = reveal.pending.chat.itemsHidden;
        }
      }
      // Adopt any unsent live text carried by `state` so mid-stream state posts never leave reveal.received behind host deltas.
      if (state && message.chat?.id === state.chat.id && typeof message.live === "string"
        && message.live.length > reveal.received.length && message.live.startsWith(reveal.received)) {
        clearPreStreamStatus();
        reveal.buffer += message.live.slice(reveal.received.length);
        reveal.received = message.live;
        if (!reveal.timer) stepReveal();
      }
      // While words are still appearing, the next state (the finished answer, the next step) waits — except when
      // another screen opens/closes, an approval card / error / new turn arrives, or the buffer is already empty on completion.
      const screen = (/** @type {any} */ s) => !!(s.setup || s.settings || s.projects);
      const finished = !message.busy || !!message.finishing;
      const lastUserKey = (/** @type {any} */ list) => {
        if (!Array.isArray(list)) return "";
        for (let i = list.length - 1; i >= 0; i--) if (list[i]?.kind === "user") return String(list[i].key || "");
        return "";
      };
      const oldLastUser = lastUserKey(state?.chat?.items);
      const newLastUser = Array.isArray(message.chat?.items) ? lastUserKey(message.chat.items) : oldLastUser;
      // Once streamed prose has committed and live tool steps are active (Assist or Tool lane), flush any buffered
      // reveal immediately so running spinners and live checkmarks are never held back behind reveal.timer.
      const hasLiveSteps = !message.live && !!message.busy && !message.finishing
        && Array.isArray(message.chat?.items) && message.chat.items.at(-1)?.kind === "step";
      const urgent = (message.approvals && message.approvals.length > 0) || !!message.error || (!!newLastUser && newLastUser !== oldLastUser) || hasLiveSteps || (finished && !reveal.buffer);
      if (reveal.timer && state && message.chat.id === state.chat.id && !screen(message) && !screen(state)) {
        if (!urgent) {
          reveal.pending = message;
          if (finished) document.getElementById("after-live")?.classList.add("waiting");
          return;
        }
        flushReveal(message);
        return;
      } else {
        // A newer state is applied directly (e.g. opening Settings/Projects/setup or switching chats): drop any stale deferred state.
        reveal.pending = null;
      }
      applyState(message);
    } else if (message.type === "ask-ack") {
      const ackKey = `${message.chatId || state?.chat?.id || ""}:${message.id || ""}`;
      if (message.ok) {
        // Keep the card locked until the next state advances/clears it, while clearing the draft values.
        const existing = askDrafts.get(ackKey);
        if (existing) askDrafts.set(ackKey, { selected: [], text: "", submitting: true, error: "" });
      } else {
        const existing = askDrafts.get(ackKey);
        if (existing) {
          existing.submitting = false;
          existing.error = String(message.error || "Could not submit your answer.");
          askDrafts.set(ackKey, existing);
        }
        if (renderedAskKey === ackKey) updateAskControls();
      }
    } else if (message.type === "brainFlash") {
      if (state?.brain && message.label) renderBrain(String(message.label));
    } else if (message.type === "brainUI") {
      handleBrainUIMessage(message);
    } else if (message.type === "visible") {
      panelVisible = message.visible !== false;
      if (pet && typeof pet.setVisible === "function") pet.setVisible(panelVisible);
    } else if (message.type === "stepOutput") {
      if (state && message.chatId === state.chat.id && message.id) {
        const id = String(message.id);
        const cur = flatItems(state.chat.items || []).find((/** @type {any} */ it) => it.kind === "step" && it.id === id);
        if (message.outRev && cur?.outRev && message.outRev !== cur.outRev) return;
        stepOutputs.set(id, String(message.output || ""));
        if (cur) stepOutputRevs.set(id, stepOutRev(cur));
        else if (message.outRev) stepOutputRevs.set(id, String(message.outRev));
        if (open.has(id)) { transcriptVer++; renderTranscript(); }
      }
    } else if (message.type === "chatSearch") {
      if (String(message.query || "").trim() === chatQuery.trim()) {
        const list = Array.isArray(message.matches) ? message.matches : [];
        chatMatches = new Map(list.map((/** @type {any} */ m) => [m.id, String(m.snippet || "")]));
        chatMatchRows = list.map((/** @type {any} */ m) => m.chat).filter(Boolean);
        if (!$("chat-menu").classList.contains("hidden")) renderChatMenuList();
      }
    } else if (message.type === "live" && state) {
      if (state.finishing || reveal.pending?.finishing) return;
      if (typeof message.chatId === "string" && message.chatId && message.chatId !== state.chat.id) return;
      if (typeof message.append === "string" && typeof message.at === "number" && message.at <= reveal.received.length) {
        const tail = message.append.slice(reveal.received.length - message.at);
        if (tail) {
          clearPreStreamStatus();
          reveal.buffer += tail;
          reveal.received += tail;
          if (!reveal.timer) stepReveal();
        }
      } else if (typeof message.text === "string") {
        const nextText = message.text;
        if (!nextText.startsWith(reveal.received)) {
          // A new stream: a state still waiting for the last one's words to fade (the step between them) is shown first,
          // not dropped with the old stream.
          const waiting = reveal.pending;
          resetReveal();
          if (waiting) applyState(waiting);
        }
        if (nextText.length > reveal.received.length) clearPreStreamStatus();
        reveal.buffer += nextText.slice(reveal.received.length);
        reveal.received = nextText;
        if (!reveal.timer) stepReveal();
      }
    } else if (message.type === "editor") {
      editor.version = message.version;
      editor.file = message.file;
      editor.selection = message.selection;
      editor.place = typeof message.place === "string" ? message.place : "";
      if (editor.selection && editor.place !== offPlace) offPlace = "";
      chipsOn.selection = !offPlace;
      if (JSON.stringify(chipChoices()) !== savedChips) saveDraft();
      if (state) renderComposer();
    } else if (message.type === "draftResult") {
      settleDraft(message);
    } else if (message.type === "moveDraft") {
      if (!state) return;
      moveDraft(message.chatId, message.target);
      vscode.postMessage({ type: "draftReceived", chatId: message.chatId, receipt: message.receipt });
    } else if (message.type === "editText") {
      if (!state) return; // ready replays unsettled edits after the initial state
      const { receipt, chatId, text } = message;
      if (!receipt || !receivedEdits.has(receipt)) {
        if (receipt) {
          receivedEdits.add(receipt);
          if (receivedEdits.size > 128) receivedEdits.delete(receivedEdits.values().next().value);
        }
        if (chatId && chatId !== state.chat.id) {
          drafts.set(chatId, joinDraft(text, drafts.get(chatId) || ""));
        } else {
          const prior = input.value;
          input.value = joinDraft(text, prior);
          autosize();
          if (!prior) {
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
          }
        }
        saveDraft();
      }
      if (receipt) vscode.postMessage({ type: "draftReceived", chatId, receipt });
    } else if (message.type === "restore") {
      if (message.chatId && message.chatId !== state?.chat.id && !message.prepend && !drafts.has(message.chatId) && !pendingDrafts.has(message.chatId)) return;
      if (message.chatId && message.chatId !== state?.chat.id)
        drafts.set(message.chatId, joinDraft(message.text, drafts.get(message.chatId) || ""));
      else input.value = joinDraft(message.text, input.value);
      saveDraft();
      autosize();
    } else if (message.type === "addStarted") {
      if (typeof message.id === "string") addsStarted.add(message.id);
    } else if (message.type === "attachSelection") {
      // "Add to chat" from the editor: the selection chip on for the selection it started on (`place`), if that is still
      // the one shown and its chip wasn't clicked since; the cursor in the box either way. One without a name takes the
      // selection shown.
      const overruled = addsOverruled.delete(message.id);
      addsStarted.delete(message.id);
      if (message.chatId && message.chatId !== state?.chat.id) return;
      if (!overruled && (typeof message.place !== "string" || message.place === editor.place)) {
        offPlace = "";
        chipsOn.selection = true;
        saveDraft();
      }
      if (state) renderComposer();
      input.focus();
    } else if (message.type === "focusInput") {
      input.focus();
    }
  });

  // ------------------------------------------------------------ slash commands --

  /** What "/" offers. The extension runs them (src/panel.js, command); /help opens the guide, and a bare /model the model menu. */
  const COMMANDS = [
    { name: "new", about: "Start a new chat" },
    { name: "fork", about: "Carry on in a copy of this chat" },
    { name: "compact", hint: "what to keep", about: "Summarise this chat now, to save tokens" },
    { name: "rename", hint: "name", about: "Rename this chat" },
    { name: "assist", about: "Switch this chat to an Assist model (free — depends on gateway)" },
    { name: "tool", about: "Switch this chat to a Tool model" },
    { name: "model", hint: "name", about: "Switch this chat's model" },
    { name: "effort", hint: "low, medium, high or xhigh", about: "How hard this chat thinks" },
    { name: "plan", hint: "task", about: "Plan read-only before editing (keeps prompt cache warm)" },
    { name: "direct", hint: "task", about: "Do this task without subagents, including on Resume" },
    { name: "coordinate", hint: "[--review] task", about: "Share a plan for 4+ files. --review adds one billed Tool check" },
    { name: "review", hint: "[fork] [base]", about: "Review uncommitted changes, a base ref, or in a warm fork" },
    { name: "skill", hint: "what it's for", about: "Save how this was done as a skill, for next time" },
    { name: "settings", about: "Open Solder's settings" },
    { name: "pet", about: "Show or hide a small companion (/pet bit, flux, wisp, bloop, spark, pip, corner)" },
    { name: "help", about: "Open Solder's guide" },
  ];
  const slash = $("slash");
  /** @type {typeof COMMANDS} the commands the list shows now */
  let slashShown = [];
  let slashAt = 0;

  /** The list follows the box: open while it holds just "/" and the start of a command's name. */
  function renderSlash() {
    const typed = /^\/(\S*)$/.exec(input.value);
    if (!typed || !state) { hideSlash(); return; }
    const word = typed[1].toLowerCase();
    slashShown = COMMANDS.filter((c) => c.name.startsWith(word));
    slashAt = Math.min(slashAt, Math.max(0, slashShown.length - 1));
    slash.innerHTML = slashShown.length
      ? slashShown.map((c, i) => `<div role="option" id="slash-${i}" class="slash-item${i === slashAt ? " active" : ""}" aria-selected="${i === slashAt}" data-slash="${i}">` +
          `<span class="cmd">/${c.name}${c.hint ? ` <i>${escape(c.hint)}</i>` : ""}</span><span class="about">${escape(c.about)}</span></div>`).join("")
      : `<div class="slash-none">No command starts with that: Enter sends it as a message.</div>`;
    slash.classList.remove("hidden");
    if (slashShown.length) input.setAttribute("aria-activedescendant", `slash-${slashAt}`);
    else input.removeAttribute("aria-activedescendant");
    // Keep the chosen one in view by scrolling the list only (scrollIntoView would move the whole panel).
    const active = /** @type {HTMLElement | null} */ (slash.querySelector(".active"));
    if (active) {
      if (active.offsetTop < slash.scrollTop) slash.scrollTop = active.offsetTop;
      else if (active.offsetTop + active.offsetHeight > slash.scrollTop + slash.clientHeight) slash.scrollTop = active.offsetTop + active.offsetHeight - slash.clientHeight;
    }
  }
  function hideSlash() {
    slash.classList.add("hidden");
    slashShown = [];
    slashAt = 0;
    input.removeAttribute("aria-activedescendant");
  }
  /** Picking one: a command that takes something is completed in the box; the others run at once. @param {number} index */
  function pickSlash(index) {
    const command = slashShown[index];
    if (!command) return;
    hideSlash();
    if (command.hint) {
      input.value = `/${command.name} `;
      autosize();
      saveDraft();
      input.focus();
      return;
    }
    runCommand(command.name, "");
  }
  /** @param {string} name @param {string} arg */
  function runCommand(name, arg) {
    if (name === "help") { clearBox(); vscode.postMessage({ type: "guide" }); return; }
    if (name === "model" && !arg) { clearBox(); if (!state?.locks?.model) toggle("model-menu"); return; }
    const sendsTurn = ["plan", "review", "direct", "coordinate", "skill"].includes(name);
    if (sendsTurn || name === "new" || name === "fork") stickToBottom = true;
    const displayText = arg ? `/${name} ${arg}` : `/${name}`;
    submitDraft(
      { type: "command", name, arg, selection: !!editor.selection && chipsOn.selection, file: !!editor.file && chipsOn.file },
      { showPending: sendsTurn && !state?.busy, displayText },
    );
  }
  function clearBox() {
    input.value = "";
    autosize();
    saveDraft();
  }
  // Clicking a command: mousedown, so the box keeps its focus.
  slash.addEventListener("mousedown", (event) => {
    event.preventDefault();
    const item = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest("[data-slash]"));
    if (item) pickSlash(Number(item.dataset.slash));
  });
  input.addEventListener("blur", hideSlash);
  input.addEventListener("input", () => { if (pet) pet.wake(); });

  /** Pasted text longer than this goes above the box as a chip, not into it (a hundred lines of log are in the way there, and in the chat). */
  const PASTE_CHIP_LINES = 40;
  const PASTE_CHIP_CHARS = 4000;

  /** Whether pasted text should be a chip. @param {string} text */
  function pasteAsChip(text) {
    return text.length > PASTE_CHIP_CHARS || text.split("\n").length > PASTE_CHIP_LINES;
  }

  /**
   * A pasted image goes to the extension as a PNG or JPEG. A big one is made smaller first, as a JPEG no wider or taller
   * than IMAGE_SIDE: that only makes it quicker to send (a model is charged about the same for an image of any size).
   */
  const IMAGE_SIDE = 2560;
  const IMAGE_BYTES = 1_500_000;
  /** @param {File} file */
  async function attachImage(file) {
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    /** @type {HTMLImageElement} */
    const picture = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("unreadable"));
      img.src = url;
    });
    const width = picture.naturalWidth, height = picture.naturalHeight;
    const big = file.size > IMAGE_BYTES || Math.max(width, height) > IMAGE_SIDE;
    let data = url;
    if (big || !/^data:image\/(png|jpeg);base64,/.test(url)) {
      const scale = Math.min(1, IMAGE_SIDE / Math.max(width, height, 1));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const g = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
      if (big) { g.fillStyle = "#ffffff"; g.fillRect(0, 0, canvas.width, canvas.height); } // a JPEG has no see-through parts
      g.drawImage(picture, 0, 0, canvas.width, canvas.height);
      data = big ? canvas.toDataURL("image/jpeg", 0.9) : canvas.toDataURL("image/png");
    }
    vscode.postMessage({ type: "attachImage", data, name: "Pasted image" });
  }

  input.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain") || "";
    // An image with no text alongside it (a screenshot; copying from an Office file brings text too, and the text is kept).
    const images = [...(event.clipboardData?.files || [])].filter((file) => /^image\//.test(file.type));
    if (state && !state.setup && !state.settings && images.length && !text.trim()) {
      event.preventDefault();
      if (state.assist) { vscode.postMessage({ type: "attachImage", data: "", name: "Pasted image" }); return; }
      for (const file of images.slice(0, 10)) attachImage(file).catch(() => vscode.postMessage({ type: "attachImage", data: "", name: "Pasted image" }));
      announce(images.length === 1 ? "Image attached" : `${images.length} images attached`);
      return;
    }
    if (!state || state.setup || state.settings || !pasteAsChip(text)) return;
    event.preventDefault();
    vscode.postMessage({ type: "attachPaste", text });
    announce("Pasted as an attachment");
  });

  /** Whether the current draft or attachments can be sent right now (shared by send(), renderComposer() and autosize()). */
  function canSendDraft() {
    if (!state) return false;
    const text = input.value.trim();
    const atts = state.attachments || [];
    if (!text && !atts.length) return false;
    return true;
  }

  function send() {
    const text = input.value.trim();
    if (!canSendDraft()) return;
    // "/name what" for a command we have runs it; anything else that starts with "/" goes as a message.
    const typed = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text);
    if (typed && COMMANDS.some((c) => c.name === typed[1].toLowerCase())) {
      hideSlash();
      runCommand(typed[1].toLowerCase(), (typed[2] || "").trim());
      return;
    }
    const fields = { type: "send", text, selection: !!editor.selection && chipsOn.selection, file: !!editor.file && chipsOn.file };
    submitDraft(fields, { showPending: true, displayText: text || "(See what I've attached.)" });
    replay($("send"), "launch");
    stickToBottom = true;
  }

  function autosize() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.4) + "px";
    const canSend = canSendDraft();
    if (state) $("send").classList.toggle("hidden", state.busy && !canSend);
    $("send").classList.toggle("idle", !canSend);
  }

  input.addEventListener("input", () => {
    if (reveal.pending && (!reveal.pending.busy || reveal.pending.finishing)) flushReveal();
    autosize();
    saveDraft();
    renderSlash();
  });
  input.addEventListener("keydown", (event) => {
    const open = !slash.classList.contains("hidden");
    if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); hideSlash(); return; } // not Stop
    if (open && slashShown.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        slashAt = (slashAt + (event.key === "ArrowDown" ? 1 : slashShown.length - 1)) % slashShown.length;
        renderSlash();
        return;
      }
      // Shift+Tab moves focus back, as anywhere: it doesn't pick (it used to run /new).
      if (event.key === "Tab" && event.shiftKey) { hideSlash(); return; }
      if ((event.key === "Enter" && !event.shiftKey && !event.isComposing) || event.key === "Tab") {
        event.preventDefault();
        pickSlash(slashAt);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      // Escape inside `#ask-dock` is a safe no-op and never aborts the turn.
      const t = /** @type {any} */ (event.target);
      if (t && typeof t.closest === "function" && t.closest("#ask-dock")) return;
      // Escape stops the reply only from the chat itself: on Settings, the guided setup or Projects it's just Escape.
      const elsewhere = !!state && (!!state.setup || !!state.settings || !!state.projects);
      if (!document.querySelectorAll(".menu:not(.hidden)").length && state?.busy && !elsewhere) vscode.postMessage({ type: "stop", chatId: state.chat.id });
      closeMenus();
    }
  });
  $("send").addEventListener("click", send);
  $("stop").addEventListener("click", () => vscode.postMessage({ type: "stop", chatId: state?.chat?.id }));
  $("btn-new").addEventListener("click", () => { vscode.postMessage({ type: "new" }); input.focus(); });

  /** Each menu and the button that opens it (its chevron turns while it's open). */
  const OPENERS = { "chat-menu": "chat-title", "more-menu": "btn-more", "model-menu": "model-button", "effort-menu": "effort-button", "new-menu": "btn-new-more" };
  /** A menu's items, in order. @param {Element} menu */
  function menuItems(menu) { return /** @type {HTMLElement[]} */ ([...menu.querySelectorAll('[role^="menuitem"]')]); }
  /** Closes the menus; one that had focus gives it back to its button. */
  function closeMenus(except = "") {
    for (const menu of document.querySelectorAll(".menu")) if (menu.id !== except) {
      const opener = document.getElementById(OPENERS[/** @type {keyof typeof OPENERS} */ (menu.id)] || "");
      const hadFocus = !menu.classList.contains("hidden") && menu.contains(document.activeElement);
      menu.classList.add("hidden");
      opener?.setAttribute("aria-expanded", "false");
      if (menu.id === "chat-menu" && chatQuery) {
        chatQuery = "";
        chatMatches = null;
        chatMatchRows = [];
        if (chatSearchTimer) { clearTimeout(chatSearchTimer); chatSearchTimer = null; }
        const box = /** @type {HTMLInputElement | null} */ (menu.querySelector("#chat-search-input"));
        if (box) box.value = "";
      }
      if (hadFocus) opener?.focus();
    }
  }
  /** @param {string} id @param {boolean} [last] focus the last item rather than the chosen one */
  function toggle(id, last = false) {
    const menu = $(id);
    const show = menu.classList.contains("hidden");
    closeMenus();
    if (show) {
      if (id === "chat-menu") renderChatMenu();
      if (id === "new-menu") renderNewMenu();
      menu.classList.remove("hidden");
      document.getElementById(OPENERS[/** @type {keyof typeof OPENERS} */ (id)])?.setAttribute("aria-expanded", "true");
      const items = menuItems(menu);
      /** @type {HTMLElement | undefined} */ (last ? items[items.length - 1] : menu.querySelector('[aria-checked="true"]') || items[0])?.focus();
    }
  }
  $("chat-title").addEventListener("click", (e) => {
    e.stopPropagation();
    // In Settings the title is "Settings": clicking it closes them (as Done does). In the guided setup it does nothing.
    if (state?.settings && !state.setup) { closeSettings(e); return; }
    if (state?.setup) return;
    // In Projects it goes back: from a project's page to the list, from the list to the chat.
    if (state?.projects) {
      if (state.projects.page) vscode.postMessage({ type: "projects" });
      else { focusInput = true; vscode.postMessage({ type: "projectsClose" }); }
      return;
    }
    toggle("chat-menu");
  });
  $("btn-more").addEventListener("click", (e) => { e.stopPropagation(); toggle("more-menu"); });
  $("btn-new-more").addEventListener("click", (e) => { e.stopPropagation(); toggle("new-menu"); });
  $("model-button").addEventListener("click", (e) => { e.stopPropagation(); toggle("model-menu"); });
  $("effort-button").addEventListener("click", (e) => { e.stopPropagation(); toggle("effort-menu"); });
  for (const [menuId, openerId] of Object.entries(OPENERS)) {
    // the arrows open a menu from its button
    $(openerId).addEventListener("keydown", (event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      if ($(menuId).classList.contains("hidden")) toggle(menuId, event.key === "ArrowUp");
    });
    // inside: the arrows, Home and End move; Tab closes (Escape is handled below, with Stop)
    $(menuId).addEventListener("keydown", (event) => {
      const items = menuItems($(menuId));
      const n = items.length;
      if (/** @type {HTMLElement | null} */ (document.activeElement)?.id === "chat-search-input") {
        if (event.key === "ArrowDown" && n) { event.preventDefault(); items[0].focus(); }
        else if (event.key === "Enter") {
          const first = /** @type {HTMLElement | null} */ ($(menuId).querySelector("[data-open]"));
          if (first) { event.preventDefault(); first.click(); }
        }
        return;
      }
      const at = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
      if (event.key === "Tab") { event.preventDefault(); closeMenus(); return; }
      const to = !n ? -1 : event.key === "ArrowDown" ? (at + 1) % n : event.key === "ArrowUp" ? (at <= 0 ? n - 1 : at - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? n - 1 : -1;
      if (to >= 0) { event.preventDefault(); items[to].focus(); }
    });
  }

  document.addEventListener("click", (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    if (!target.closest("#chat-actions")) closeChatActions(false);
    if (!target.closest("#path-actions")) closePathActions(false);
    if (!target.closest("#model-actions")) closeModelActions(false);
    const el = /** @type {HTMLElement | null} */ (target.closest("[data-open-brain],[data-load-earlier],[data-open-attachment],[data-remove-attachment],[data-term-act],[data-preview-act],[data-preview-file],[data-local-url],[data-edit-msg],[data-delete-msg],[data-turn],[data-undo-task],[data-review-task],[data-preview],[data-stab],[data-fold],[data-action],[data-switch],[data-starter],[data-sact],[data-sfield],[data-setup],[data-pick-model],[data-open],[data-dismiss-away],[data-model],[data-level],[data-chip],[data-undo],[data-review],[data-decide],[data-forget-tests],[data-forget-runs],[data-copy-test],[data-unsteer],[data-step],[data-path],pre .copy,pre .paste,pre .preview-code,pre .save,.table-copy,.step-head"));
    if (!target.closest(".menu")) closeMenus();
    if (!el) return;
    const d = el.dataset;
    if (d.loadEarlier) {
      const prevHeight = transcript.scrollHeight;
      const prevTop = transcript.scrollTop;
      if ((Number(state?.chat?.itemsHidden) || 0) > 0) {
        pendingScrollAnchor = { prevHeight, prevTop };
        vscode.postMessage({ type: "loadEarlier", all: d.loadEarlier === "all" });
        return;
      }
      transcriptExtra = d.loadEarlier === "all" ? Infinity : transcriptExtra + TRANSCRIPT_STEP;
      transcriptVer++;
      renderTranscript();
      transcript.scrollTop = prevTop + (transcript.scrollHeight - prevHeight);
      return;
    }
    if (d.turn) {
      const key = state.chat.id + ":" + d.turn;
      if (openTurns.has(key)) openTurns.delete(key); else openTurns.add(key);
      transcriptVer++;
      renderTranscript();
      return;
    }
    if (d.undo || d.review || d.undoTask || d.reviewTask) {
      const type = d.undo ? "undo" : d.review ? "review" : d.undoTask ? "undoTask" : "reviewTask";
      vscode.postMessage({ type, chatId: state.chat.id, itemsKey: state.chat.itemsKey,
        id: d.undo || d.review, at: Number(d.index ?? d.undoTask ?? d.reviewTask) });
      return;
    }
    if (d.preview) {
      const card = /** @type {HTMLElement | null} */ (el.closest(".approval"));
      vscode.postMessage({ type: "previewApproval", id: d.preview, chatId: card?.dataset.chat || state.chat.id });
      return;
    }
    if (d.stab) { showSettingsTab(d.stab, true); return; }
    if (d.openAttachment) { vscode.postMessage({ type: "openAttachment", id: d.openAttachment }); return; }
    if (d.removeAttachment) { vscode.postMessage({ type: "removeAttachment", id: d.removeAttachment }); input.focus(); return; }
    if (d.termAct && d.termId) { stickToBottom = true; vscode.postMessage({ type: "terminalAction", id: d.termId, action: d.termAct }); return; }
    if (d.previewAct && d.previewId) { stickToBottom = true; vscode.postMessage({ type: "previewAction", id: d.previewId, action: d.previewAct }); return; }
    if (d.previewFile) { vscode.postMessage({ type: "previewFile", path: d.previewFile }); return; }
    if (d.localUrl) { event.preventDefault(); vscode.postMessage({ type: "openUrl", url: d.localUrl }); return; }
    if (d.editMsg !== undefined || d.deleteMsg !== undefined) {
      vscode.postMessage({ type: d.editMsg !== undefined ? "editMessage" : "deleteMessage", index: Number(d.editMsg ?? d.deleteMsg),
        chatId: state.chat.id, itemsKey: state.chat.itemsKey });
      return;
    }
    if (d.openBrain !== undefined) { vscode.postMessage({ type: "openBrainPage", id: String(d.openBrain) }); return; }
    if (d.action) { closeMenus(); vscode.postMessage({ type: d.action, ...(d.action === "memorySettings" ? { chatId: state?.chat.id } : {}) }); }
    else if (d.switch) { closeMenus(); vscode.postMessage({ type: "switch-and-resume", model: d.switch }); }
    else if (d.starter) { stickToBottom = true; vscode.postMessage({ type: "starter", id: d.starter }); }
    else if (d.sact) {
      if (el.hasAttribute("disabled")) return;
      if (d.sact === "close" && state.projects && !state.settings) { focusInput = true; vscode.postMessage({ type: "projectsClose" }); return; }
      if (d.sact === "close") { closeSettings(event); return; }
      if (d.sact === "key") {
        const key = /** @type {HTMLInputElement | null} */ (document.getElementById("settings-key"))?.value ?? "";
        if (key.trim()) { pendingKey = null; vscode.postMessage({ type: "settingsScreen", action: "key", key }); }
      } else if (d.sact === "clearKey") { pendingKey = null; vscode.postMessage({ type: "settingsScreen", action: "key", key: "" }); }
      else if (d.sact === "createSkill") createSkill();
      else {
        if (d.sact === "pickBrainFolder" || d.sact === "resetBrainFolder") invalidateBrainReads();
        vscode.postMessage({ type: "settingsScreen", action: d.sact, index: d.index !== undefined ? Number(d.index) : undefined, name: d.name });
      }
    } else if (d.sfield) vscode.postMessage({ type: "settingsScreen", action: "set", field: d.sfield, value: d.value });
    else if (d.setup) {
      closeMenus();
      if (el.hasAttribute("disabled")) return;
      if (d.setup === "finish" || d.setup === "cancel") focusInput = true;
      const extra = d.setup === "next" ? setupValues() : d.setup === "removeDocs" ? { index: Number(d.index) } : {};
      // The removed row's note goes; the notes typed for the rows after it move up with them.
      if (d.setup === "removeDocs" && setupDraft) {
        const gone = Number(d.index);
        setupDraft = Object.fromEntries(Object.entries(setupDraft).flatMap(([k, v]) => {
          if (!k.startsWith("about-")) return [[k, v]];
          const i = Number(k.slice(6));
          return i === gone ? [] : [[i > gone ? "about-" + (i - 1) : k, v]];
        }));
      }
      vscode.postMessage({ type: "setup", action: d.setup, ...extra });
    } else if (d.pickModel) pickModel(el);
    else if (d.open) { closeMenus(); vscode.postMessage({ type: "open", id: d.open }); }
    else if (d.dismissAway) { vscode.postMessage({ type: "dismissAway", id: d.dismissAway }); }
    else if (d.fold && d.fold.startsWith("p:")) {
      const key = d.fold.slice(2);
      menuFolds.set(key, el.getAttribute("aria-expanded") !== "true");
      renderChatMenu();
      /** @type {HTMLElement | null} */ ([...$("chat-menu").querySelectorAll("[data-fold]")].find((row) => /** @type {HTMLElement} */ (row).dataset.fold === d.fold) || null)?.focus();
    }
    else if (d.fold === "archived") { archivedOpen = !archivedOpen; renderChatMenu(); /** @type {HTMLElement | null} */ ($("chat-menu").querySelector('[data-fold="archived"]'))?.focus(); }
    else if (d.model) { closeMenus(); vscode.postMessage({ type: "model", id: d.model }); }
    else if (d.level) { closeMenus(); vscode.postMessage({ type: "effort", level: d.level }); }
    else if (d.chip) {
      if (d.chip === "selection") {
        offPlace = chipsOn.selection ? editor.place : "";
        chipsOn.selection = !offPlace;
        for (const id of addsStarted) addsOverruled.add(id);
        addsStarted.clear();
      }
      else chipsOn.file = !chipsOn.file;
      saveDraft();
      renderComposer();
      replay(document.querySelector(`[data-chip="${d.chip}"]`), "flip");
    }
    else if (d.unsteer !== undefined) vscode.postMessage({ type: "unsteer", index: Number(d.unsteer), chatId: state.chat.id });
    else if (d.forgetTests) vscode.postMessage({ type: "forgetTests", chatId: d.forgetTests });
    else if (d.forgetRuns) vscode.postMessage({ type: "forgetRuns", chatId: d.forgetRuns });
    else if (d.copyTest !== undefined) {
      const card = /** @type {HTMLElement | null} */ (el.closest(".approval"));
      const cmd = card?.querySelector("[data-test-command]")?.textContent;
      if (cmd) navigator.clipboard.writeText(cmd).then(() => {
        announce(card?.dataset.kind === "run" ? "Command copied" : "Test command copied");
        el.textContent = "Copied";
        setTimeout(() => { el.textContent = card?.dataset.kind === "run" ? "Copy" : "Copy command"; }, 1200);
      }, () => announce("Select the command to copy it."));
    } else if (d.decide) {
      const card = /** @type {HTMLElement} */ (el.closest(".approval"));
      const repeat = /** @type {HTMLInputElement | null} */ (card.querySelector("[data-repeat-test], [data-repeat-run]"));
      const noteInput = /** @type {HTMLInputElement | null} */ (card.querySelector("input[type='text']"));
      const note = typeof noteInput?.value === "string" ? noteInput.value.trim() : "";
      const data = card.dataset.kind === "run" || card.dataset.kind === "tests" || repeat
        ? { remember: repeat?.checked === true, note }
        : { note };
      vscode.postMessage({ type: "decide", id: card.dataset.id, chatId: card.dataset.chat || state.chat.id, decision: d.decide, ...data });
    } else if (d.step) {
      if (open.has(d.step)) {
        open.delete(d.step);
      } else {
        open.add(d.step);
        const cur = flatItems(state?.chat?.items || []).find((/** @type {any} */ it) => it.kind === "step" && it.id === d.step);
        const rev = cur ? stepOutRev(cur) : "";
        if (cur && stepOutputs.has(d.step) && stepOutputRevs.get(d.step) !== rev) {
          stepOutputs.delete(d.step);
          stepOutputRevs.delete(d.step);
        }
        if (!stepOutputs.has(d.step)) {
          if (rev) stepOutputRevs.set(d.step, rev);
          vscode.postMessage({ type: "stepOutput", id: d.step });
        }
      }
      transcriptVer++;
      renderTranscript();
    } else if (d.path !== undefined) {
      event.preventDefault();
      const rawPath = String(d.path);
      if (/^file:/i.test(rawPath.trim())) {
        vscode.postMessage({ type: "openFile", path: rawPath });
      } else {
        const ref = splitPathRef(rawPath);
        vscode.postMessage({ type: "openFile", path: ref.path, line: ref.line, column: ref.column, endLine: ref.endLine, endColumn: ref.endColumn });
      }
    } else if (el.matches("pre .paste")) {
      const code = el.closest("pre")?.querySelector("code")?.textContent || "";
      vscode.postMessage({ type: "pasteInTerminal", text: code });
      announce("Pasted in the terminal");
    } else if (el.matches("pre .preview-code")) {
      const code = el.closest("pre")?.querySelector("code")?.textContent || "";
      vscode.postMessage({ type: "previewCode", text: code, lang: el.dataset.lang || "html" });
    } else if (el.matches("pre .save")) {
      const code = el.closest("pre")?.querySelector("code")?.textContent || "";
      vscode.postMessage({ type: "saveCode", text: code, lang: el.dataset.lang || "" });
    } else if (el.matches("pre .copy")) {
      const code = el.closest("pre")?.querySelector("code")?.textContent || "";
      navigator.clipboard.writeText(code).then(() => {
        announce("Copied");
        el.textContent = "Copied";
        el.classList.add("done");
        setTimeout(() => { el.textContent = "Copy"; el.classList.remove("done"); }, 1200);
      });
    } else if (el.matches(".table-copy")) {
      const tsv = tableToTsv(/** @type {HTMLTableElement | null} */ (el.parentElement?.querySelector("table") || null));
      navigator.clipboard.writeText(tsv).then(() => {
        announce("Table copied for Excel");
        el.textContent = "Copied";
        el.classList.add("done");
        setTimeout(() => { el.textContent = "Copy for Excel"; el.classList.remove("done"); }, 1200);
      });
    } else if (el.matches(".step-head") && !target.closest(".acts")) {
      // the row around a step's label toggles it too, for the mouse
      /** @type {HTMLElement | null} */ (el.querySelector("[data-step]"))?.click();
    }
  });

  autosize();
  vscode.postMessage({ type: "ready" });
  // @ts-ignore: for the browser preview harness
  window.__solder = { markdown, splitPathRef, pasteAsChip, revealTake, changeLines, workedFor, formatClock, duration, runDuration, elapsed, modelMenuHtml, footerHtml, itemHtml, foldHtml, step, askHistoryHtml, renderAskDock, composerBarHtml, attachmentChipHtml, visibleWindow, splitCompletedBlocks,
    tableToTsv, failedStepLabel, isRealStepFailure, chatRowHtml,
    projectsHtml: (/** @type {any} */ p) => (p.page ? projectPageHtml(p) : projectListHtml(p)) };
})();
