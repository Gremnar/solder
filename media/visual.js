// @ts-check
"use strict";
// This document never hosts workspace markup. Only the isolated SVG image decoder
// sees it as rendered content. The canvas below is both the display and the PNG.
(async () => {
  const api = /** @type {any} */ (window).acquireVsCodeApi();
  const { token, source, kind } = /** @type {HTMLScriptElement} */ (document.currentScript).dataset;
  const get = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const status = get("status");
  const passage = /** @type {HTMLTextAreaElement} */ (get("text"));
  const canvas = /** @type {HTMLCanvasElement} */ (get("view"));
  const w = canvas.width, h = canvas.height;
  /** Reject resource references even when escaped. Local SVG paint servers are fine.
   * @param {string} css */
  function checkCss(css) {
    const plain = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\\(?:([a-f0-9]{1,6})\s?|(.))/gi,
      (_, hex, escaped) => hex ? String.fromCodePoint(parseInt(hex, 16)) : escaped);
    if (/@import|@font-face|(?:image(?:-set)?|src)\s*\(|url\s*\((?!\s*["']?#[\w.:-]+["']?\s*\))/i.test(plain)) throw new Error();
  }
  try {
    const text = new TextDecoder().decode(Uint8Array.from(atob(source || ""), c => c.charCodeAt(0)));
    // Detached document with no browsing context. Never adopt these nodes into the webview.
    const page = new DOMParser().parseFromString(text, "text/html");
    const nodes = page.querySelectorAll("*");
    if (nodes.length > 10000) throw new Error();
    for (const node of nodes) {
      if (/^(script|noscript|iframe|frame|frameset|object|embed|link|base|canvas|audio|video|img|image|source|foreignobject|animate.*|set|template)$/i.test(node.localName)
          || node.hasAttribute("http-equiv") || node.hasAttribute("src") || node.hasAttribute("srcset")
          || node.hasAttribute("background") || node.hasAttribute("poster")) throw new Error();
      if (node.localName === "style") checkCss(node.textContent || "");
      for (const a of node.attributes) {
        const key = a.localName.toLowerCase();
        if ((key.startsWith("on") && (key in node || key in window || /^on(begin|end|repeat)$/.test(key)))
            || (key === "href" && node.localName !== "a" && !a.value.startsWith("#"))) throw new Error();
        if (/^(style|fill|stroke|filter|clip-path|mask|marker(-start|-mid|-end)?|cursor)$/.test(key)) checkCss(a.value);
      }
    }
    const freeze = "*,*::before,*::after{transition:none!important;animation:none!important}";
    const serialize = (/** @type {Element} */ el) => new XMLSerializer().serializeToString(el);
    let svg;
    if (kind === "svg") {
      const root = page.body.firstElementChild;
      if (root?.localName !== "svg" || page.body.childElementCount !== 1) throw new Error();
      const style = page.createElementNS("http://www.w3.org/2000/svg", "style");
      style.textContent = freeze;
      root.prepend(style);
      svg = serialize(root);
    } else {
      const style = page.createElement("style");
      style.textContent = "html{width:100%;height:100%}body{min-height:100%}" + freeze;
      page.head.prepend(style);
      svg = '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'">' +
        '<foreignObject width="100%" height="100%">'+serialize(page.documentElement)+'</foreignObject></svg>';
    }
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    const scale = Math.min(w / img.naturalWidth, h / img.naturalHeight);
    if (!Number.isFinite(scale) || !scale) throw new Error();
    const width = img.naturalWidth * scale, height = img.naturalHeight * scale;
    ctx.drawImage(img, (w-width)/2, (h-height)/2, width, height);
    const url = canvas.toDataURL("image/png");
    if (url.length > 1333358) throw new Error();
    api.postMessage({ type: "frame", token, url });
    for (const el of page.querySelectorAll("style,title")) el.remove();
    for (const el of page.body.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,div,section,article,header,footer,br,tr,td,th,button,dt,dd,blockquote,pre,figcaption,option,text"))
      el.after("\n");
    passage.value = (page.body.textContent || "").trim();
    passage.setSelectionRange(0, 0);
  } catch {
    status.textContent = "Static Preview needs self-contained HTML or SVG with inline styles. Scripts, linked assets and complex images are unsupported.";
    api.postMessage({ type: "failed", token });
    return;
  }
  get("controls").hidden = false;
  status.textContent = "Drag to mark an area, or use the arrow keys on the image. Shift resizes. Esc clears.";
  // Keep the wrapped guidance's space as the live status changes under the pointer.
  get("feedback").dataset.guide = status.textContent;
  const details = passage.closest("details");
  const selectedText = () => details?.open ? passage.value.slice(passage.selectionStart, passage.selectionEnd) : "";
  /** @type {number[] | null} */
  let rect = null, anchor = /** @type {number[] | null} */ (null);
  // A textarea can retain a selection without painting it after focus moves.
  // Show exactly which parts will be added, including when using the keyboard.
  let included = 0;
  function describe() {
    const area = rect ? "Area at ("+rect[0]+", "+rect[1]+"), "+rect[2]+" × "+rect[3]+" px." : "";
    if (included) {
      const summary = included > 2000 ? "Select at most 2,000 characters." : "Page text included ("+included+" chars).";
      status.textContent = (area ? area+" " : "")+summary;
    } else status.textContent = area ? area+" Esc clears." : "No area marked.";
  }
  function updateText() {
    const text = selectedText();
    const n = text.trim() ? text.length : 0;
    if (n === included) return; // The initial caret event should leave the guide visible.
    included = n;
    describe();
  }
  passage.addEventListener("select", updateText);
  passage.addEventListener("selectionchange", updateText);
  passage.addEventListener("blur", updateText);
  details?.addEventListener("toggle", updateText);
  passage.onkeydown = e => {
    if (!e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || (e.key !== "Home" && e.key !== "End")) return;
    // Chromium's read-only field can move the document selection instead.
    e.preventDefault();
    const end = e.key === "End";
    const pos = end ? passage.value.length : 0;
    passage.setSelectionRange(pos, pos);
    passage.scrollTop = end ? passage.scrollHeight : 0;
    updateText();
  };
  /** @param {number[] | null} box */
  function mark(box) {
    rect = box;
    const el = get("mark");
    el.hidden = !box;
    if (box) {
      const [x,y,width,height] = box;
      Object.assign(el.style, { left: x/w*100+"%", top: y/h*100+"%", width: width/w*100+"%", height: height/h*100+"%" });
    }
    describe();
  }
  /** @param {PointerEvent} e */
  function point(e) {
    const b = canvas.getBoundingClientRect();
    if (!b.width || !b.height) return null;
    return [Math.max(0, Math.min(w-1, Math.floor((e.clientX-b.left)*w/b.width))),
      Math.max(0, Math.min(h-1, Math.floor((e.clientY-b.top)*h/b.height)))];
  }
  canvas.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    anchor = point(e);
    mark(null);
    if (anchor) canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = e => {
    if (!anchor || !canvas.hasPointerCapture(e.pointerId)) return;
    const at = point(e);
    if (!at) { anchor = null; mark(null); return; }
    const [a,b] = anchor, [x,y] = at;
    mark([Math.min(a,x), Math.min(b,y), Math.abs(a-x)+1, Math.abs(b-y)+1]);
  };
  canvas.onlostpointercapture = () => { anchor = null; };
  canvas.onkeydown = e => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === "Escape") { mark(null); return; }
    if (!/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
    e.preventDefault();
    const box = rect ? rect.slice() : [0,0,128,96];
    const i = /Left|Right/.test(e.key) ? 0 : 1;
    const j = e.shiftKey ? i+2 : i;
    box[j] = Math.max(e.shiftKey ? 1 : 0, Math.min((i ? h : w)-box[e.shiftKey ? i : i+2],
      box[j]+(/Left|Up/.test(e.key) ? -8 : 8)));
    mark(box);
    if (document.activeElement === canvas) {
      const el = get("mark");
      el.style.scrollMarginTop = get("feedback").offsetHeight + 4 + "px";
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  };
  // Moving focus to a button on mouse down would collapse the passage before click.
  for (const type of ["draft","inspect"]) get(type).onmousedown = e => e.preventDefault();
  for (const type of ["draft","inspect"]) get(type).onclick = () => {
    const text = selectedText();
    if (type === "draft" && !rect && !text.trim()) {
      status.textContent = "Mark an area or select a passage under Page text first.";
      return;
    }
    if (text.length > 2000) { status.textContent = "Select at most 2,000 characters."; return; }
    api.postMessage({ type, token, rect, text });
  };
})();
