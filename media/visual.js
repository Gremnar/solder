// @ts-check
"use strict";
// This document never hosts workspace markup. Only the isolated SVG image decoder
// sees it as rendered content. The canvas below is both the display and the PNG.
(async () => {
  const api = /** @type {any} */ (window).acquireVsCodeApi();
  const { token, source, kind } = /** @type {HTMLScriptElement} */ (document.currentScript).dataset;
  const get = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const status = get("status");
  const canvas = /** @type {HTMLCanvasElement} */ (get("view"));
  const w = canvas.width, h = canvas.height;
  try {
    const text = new TextDecoder().decode(Uint8Array.from(atob(source || ""), c => c.charCodeAt(0)));
    // Detached document with no browsing context. Never adopt these nodes into the webview.
    const page = document.implementation.createHTMLDocument("");
    page.documentElement.innerHTML = text;
    const nodes = page.querySelectorAll("*");
    if (nodes.length > 10000) throw new Error();
    for (const node of nodes) {
      if (/^(script|noscript|iframe|frame|frameset|object|embed|link|base|canvas|audio|video|img|image|source|foreignobject|animate.*|set|template)$/i.test(node.localName)
          || node.hasAttribute("http-equiv") || node.hasAttribute("src") || node.hasAttribute("srcset")
          || (node.localName === "style" && /@import|url\s*\(\s*["']?(?!#)/i.test(node.textContent || ""))) throw new Error();
      for (const a of node.attributes) {
        if (/^on/i.test(a.name) || (a.localName === "href" && node.localName !== "a" && !a.value.startsWith("#"))
            || /url\s*\(\s*["']?(?!#)/i.test(a.value)) throw new Error();
      }
    }
    const style = page.createElement("style");
    style.textContent = "html{width:100%;height:100%}*,*::before,*::after{transition:none!important;animation:none!important}";
    if (kind === "svg") {
      if (page.body.firstElementChild?.localName !== "svg") throw new Error();
      style.textContent += "body{margin:0;display:grid;place-items:center;height:100%}body>svg{max-width:100%;max-height:100%}";
    }
    page.head.prepend(style);
    const xml = new XMLSerializer().serializeToString(page.documentElement);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'">' +
      '<foreignObject width="100%" height="100%">'+xml+'</foreignObject></svg>';
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    await img.decode();
    const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0);
    const url = canvas.toDataURL("image/png");
    if (url.length > 1333358) throw new Error();
    api.postMessage({ type: "frame", token, url });
    for (const el of page.querySelectorAll("style,title")) el.remove();
    get("text").textContent = (page.body.textContent || "").trim();
  } catch {
    status.textContent = "Static Preview needs self-contained HTML or SVG with inline styles. Scripts, linked assets and complex images are unsupported.";
    api.postMessage({ type: "failed", token });
    return;
  }
  get("controls").hidden = false;
  status.textContent = "Drag to mark an area, or use the arrow keys on the image. Shift resizes. Esc clears.";
  /** @type {number[] | null} */
  let rect = null, anchor = /** @type {number[] | null} */ (null);
  /** @param {number[] | null} box */
  function mark(box) {
    rect = box;
    const el = get("mark");
    el.hidden = !box;
    if (box) {
      const [x,y,width,height] = box;
      Object.assign(el.style, { left: x/w*100+"%", top: y/h*100+"%", width: width/w*100+"%", height: height/h*100+"%" });
      status.textContent = "Area at ("+x+", "+y+"), "+width+" × "+height+" px. Esc clears.";
    } else status.textContent = "No area marked.";
  }
  /** @param {PointerEvent} e */
  function point(e) {
    const b = canvas.getBoundingClientRect();
    return [Math.max(0, Math.min(w-1, Math.floor((e.clientX-b.left)*w/b.width))),
      Math.max(0, Math.min(h-1, Math.floor((e.clientY-b.top)*h/b.height)))];
  }
  canvas.onpointerdown = e => {
    if (!e.isPrimary || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    anchor = point(e);
    mark(null);
  };
  canvas.onpointermove = e => {
    if (!anchor || !canvas.hasPointerCapture(e.pointerId)) return;
    const [a,b] = anchor, [x,y] = point(e);
    mark([Math.min(a,x), Math.min(b,y), Math.abs(a-x)+1, Math.abs(b-y)+1]);
  };
  canvas.onlostpointercapture = () => { anchor = null; };
  canvas.onkeydown = e => {
    if (e.key === "Escape") { mark(null); return; }
    if (!/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
    e.preventDefault();
    const box = rect ? rect.slice() : [0,0,128,96];
    const i = /Left|Right/.test(e.key) ? 0 : 1;
    const j = e.shiftKey ? i+2 : i;
    box[j] = Math.max(e.shiftKey ? 1 : 0, Math.min((i ? h : w)-box[e.shiftKey ? i : i+2],
      box[j]+(/Left|Up/.test(e.key) ? -8 : 8)));
    mark(box);
  };
  // Moving focus to a button on mouse down would collapse the passage before click.
  for (const type of ["draft","inspect"]) get(type).onmousedown = e => e.preventDefault();
  for (const type of ["draft","inspect"]) get(type).onclick = () => {
    const s = window.getSelection();
    const text = s && get("text").contains(s.anchorNode) && get("text").contains(s.focusNode) ? s.toString() : "";
    if (type === "draft" && !rect && !text.trim()) {
      status.textContent = "Mark an area or select a passage under Page text first.";
      return;
    }
    if (text.length > 2000) { status.textContent = "Select at most 2,000 characters."; return; }
    api.postMessage({ type, token, rect, text });
  };
})();
