// @ts-check
"use strict";
/**
 * Pure logic for Solder's Live Preview webview and Integrated Browser localhost handoff
 * (no `vscode` import: tested directly under Node).
 */
const path = require("node:path");

/** Extensions rendered in Solder's Live Preview webview. */
const PREVIEW_EXTS = new Set([".html", ".htm", ".svg"]);

/** File types whose saves trigger an in-place reload when a Live Preview is open in the same folder tree. */
const ASSET_EXTS = new Set([
  ".html", ".htm", ".svg", ".css", ".js", ".mjs", ".cjs", ".json",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ico",
]);

/** Maximum formatted characters sent in a Preview error attachment chip. */
const MAX_ERROR_TEXT = 8_000;
/** Maximum errors kept per preview load. */
const MAX_PREVIEW_ERRORS = 25;

/** Strip surrounding quotes and optional trailing `:line` suffix from a path token. @param {string} raw */
function cleanPathToken(raw) {
  return String(raw ?? "").trim().replace(/^["']|["']$/g, "").replace(/:\d+$/, "");
}

/** Whether a file path can be opened in Solder's Live Preview (.html, .htm, .svg). @param {string} filePath */
function isPreviewablePath(filePath) {
  const cleaned = cleanPathToken(filePath);
  if (!cleaned) return false;
  return PREVIEW_EXTS.has(path.extname(cleaned).toLowerCase());
}

/** Whether saving `filePath` should live-reload an open preview in the same folder tree. @param {string} filePath */
function isPreviewAssetPath(filePath) {
  const cleaned = cleanPathToken(filePath);
  if (!cleaned) return false;
  return ASSET_EXTS.has(path.extname(cleaned).toLowerCase());
}

/** Kind of previewable file ("svg" or "html", or "" when unsupported). @param {string} filePath @returns {"html" | "svg" | ""} */
function previewKind(filePath) {
  const ext = path.extname(cleanPathToken(filePath)).toLowerCase();
  if (ext === ".svg") return "svg";
  if (ext === ".html" || ext === ".htm") return "html";
  return "";
}

/**
 * Decide whether a newly written or edited HTML/SVG file should proactively auto-open in Live Preview.
 * Skips server-side template files (Jinja, Handlebars, ERB, Razor, Thymeleaf) and unbuilt bundler shells
 * (Vite/React/TS/JSX/Vue/Svelte entrypoints) so editing an app template doesn't pop open a broken blank tab.
 * Users can still click Preview manually on any .html/.htm/.svg file.
 * @param {string} filePath @param {string} content
 */
function isRenderableSource(filePath, content) {
  const kind = previewKind(filePath);
  if (!kind) return false;
  const text = String(content ?? "").trim();
  if (!text) return false;
  if (kind === "svg") return /<svg[\s>]/i.test(text);
  // Skip template engines (Jinja/Django/Nunjucks/Handlebars/ERB/JSP/ASP/Razor/Thymeleaf).
  if (/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|<%[\s\S]*?%>|@model\s+\S|xmlns:th=|\bth:[a-z]+=/i.test(text)) return false;
  // Skip unbuilt SPA bundler entrypoints (<script src="/src/main.tsx"> etc.).
  if (/<script\b[^>]*\bsrc\s*=\s*["'][^"']*\.(?:tsx|ts|jsx|vue|svelte)(?:[?#][^"']*)?["']/i.test(text)) return false;
  // Require at least one recognizable HTML element or doctype.
  return /<!doctype\s+html|<html\b|<head\b|<body\b|<main\b|<div\b|<section\b|<article\b|<header\b|<canvas\b|<svg\b|<form\b|<table\b|<h[1-6]\b|<p\b|<ul\b|<ol\b|<style\b|<script\b/i.test(text);
}

/** Whether a URL strictly targets a local loopback dev server (`http(s)://localhost`, `127.0.0.1`, `[::1]`). @param {string} raw */
function isLocalhostUrl(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.length > 2000) return false;
  let u;
  try { u = new URL(text); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host.endsWith(".localhost");
}

/**
 * Extract unique local dev-server URLs from terminal output or text (up to 4).
 * Normalizes `0.0.0.0:<port>` to `localhost:<port>` so Windows browsers can open it directly.
 * When `completeOnly` is true (streaming chunks), ignores a URL touching the end of the text without a delimiter.
 * @param {string} text @param {{completeOnly?: boolean}} [options] @returns {string[]}
 */
function extractLocalhostUrls(text, { completeOnly = false } = {}) {
  const s = String(text ?? "");
  if (!s) return [];
  const greedy = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[a-z0-9-]+\.localhost)(?::\d{2,5})?(?=[/:?#\s"'<>`)\]},;]|$)(?:\/[^\s"'<>`)\]}]*)?/gi;
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const m of s.matchAll(greedy)) {
    const endAt = (m.index ?? 0) + m[0].length;
    if (completeOnly && endAt >= s.length) continue;
    let raw = m[0].replace(/[.,;:!?'")\]}>]+$/g, "");
    // Reject host prefixes like http://localhost.evil.com (character immediately after match was a dot/word char).
    const nextCh = s[endAt] || "";
    if (nextCh && /[A-Za-z0-9.-]/.test(nextCh)) continue;
    // Normalize 0.0.0.0 only when an explicit port was given (typical dev server banner).
    if (/^https?:\/\/0\.0\.0\.0(?::\d{2,5})/i.test(raw)) {
      raw = raw.replace(/^(https?:\/\/)0\.0\.0\.0/i, "$1localhost");
    } else if (/^https?:\/\/0\.0\.0\.0(?:\/|$)/i.test(raw)) {
      continue;
    }
    if (!isLocalhostUrl(raw)) continue;
    let normalized;
    try {
      const u = new URL(raw);
      normalized = u.href;
    } catch { continue; }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= 4) break;
  }
  return out;
}

/** Compact label for a localhost Open button, e.g. `localhost:5173` or `localhost:3000/app`. @param {string} raw */
function shortHostLabel(raw) {
  try {
    const u = new URL(raw);
    const pathPart = u.pathname && u.pathname !== "/" ? u.pathname : "";
    const label = `${u.host}${pathPart}`;
    return label.length > 28 ? label.slice(0, 27) + "…" : label;
  } catch {
    return String(raw || "").slice(0, 28);
  }
}

/** Escape a string for safe inclusion inside an HTML double-quoted attribute. @param {string} text */
function escapeAttr(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Append `?solder_r=<token>` (or `&solder_r=<token>`) to relative local `<script src="...">` and `<link href="...">`
 * attributes so edited sibling CSS/JS assets never serve stale bytes across in-place webview reloads.
 * Never touches remote URLs, data/blob URIs, fragment links, or inline script bodies.
 * @param {string} html @param {string} reloadToken
 */
function bustLocalAssetUrls(html, reloadToken) {
  const token = encodeURIComponent(String(reloadToken || "1"));
  const addParam = (/** @type {string} */ url) => {
    const trimmed = url.trim();
    if (!trimmed || /^(?:https?:|data:|blob:|javascript:|mailto:|vscode-resource:|\/\/|#)/i.test(trimmed)) return url;
    if (/(?:^|[?&])solder_r=/.test(trimmed)) return url;
    const hashAt = trimmed.indexOf("#");
    const base = hashAt >= 0 ? trimmed.slice(0, hashAt) : trimmed;
    const hash = hashAt >= 0 ? trimmed.slice(hashAt) : "";
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}solder_r=${token}${hash}`;
  };
  const rewriteTag = (/** @type {string} */ tagHtml, /** @type {string} */ attrName) =>
    tagHtml.replace(
      new RegExp(`(\\b${attrName}\\s*=\\s*)(["'])([^"']+)\\2`, "i"),
      (/** @type {string} */ _m, /** @type {string} */ prefix, /** @type {string} */ quote, /** @type {string} */ val) =>
        `${prefix}${quote}${addParam(val)}${quote}`,
    );
  return String(html ?? "").replace(
    /<!--[\s\S]*?-->|(<script\b[^>]*>)([\s\S]*?<\/script>)|(<link\b[^>]*>)/gi,
    (whole, scriptOpen, scriptBody, linkTag) => {
      if (scriptOpen) return rewriteTag(scriptOpen, "src") + scriptBody;
      if (linkTag) return rewriteTag(linkTag, "href");
      return whole;
    },
  );
}

/**
 * Local-only Content-Security-Policy for Solder Live Preview:
 * allows local webview assets + inline scripts/styles (required for standalone prototypes and onclick handlers),
 * while blocking outbound network fetches and external CDN loads so prototypes stay offline/proxy-safe.
 * @param {string} cspSource
 */
function buildPreviewCsp(cspSource) {
  const src = String(cspSource || "").trim() || "'self'";
  return [
    "default-src 'none'",
    `img-src ${src} data: blob:`,
    `style-src ${src} 'unsafe-inline'`,
    `script-src ${src} 'unsafe-inline'`,
    `font-src ${src} data:`,
    `media-src ${src} data: blob:`,
    "connect-src 'none'",
  ].join("; ") + ";";
}

/**
 * Tiny client-side error/console capture bridge injected as the first `<script>` in Live Preview.
 * Immediately consumes `acquireVsCodeApi()` once into a private closure so page scripts cannot call it,
 * caps messages per load to prevent infinite-loop floods, strips VS Code resource URL noise, and reports
 * runtime errors, unhandled rejections, `console.error`, failed local asset loads, and CSP blocks.
 */
function errorBridgeScript(reloadToken = "1") {
  const tok = JSON.stringify(String(reloadToken || "1"));
  return `(function(){` +
    `var api=typeof acquireVsCodeApi==="function"?acquireVsCodeApi():null;` +
    `if(!api)return;` +
    `var tok=${tok},sent=0,MAX=${MAX_PREVIEW_ERRORS},seen=Object.create(null);` +
    `function cleanUrl(u){` +
      `if(!u)return"";` +
      `var s=String(u).replace(/[?&]solder_r=[^&#]*/g,"").replace(/\\?(?=#|$)/,"");` +
      `if(/^vscode-webview:/i.test(s))return"";` +
      `if(/vscode-resource|vscode-cdn\\.net/i.test(s)){` +
        `try{var p=decodeURIComponent(new URL(s).pathname);var parts=p.split("/").filter(Boolean);s=parts.length?parts[parts.length-1]:s;}catch(e){}` +
      `}` +
      `return s.slice(0,240);` +
    `}` +
    `function cleanStack(st){` +
      `if(!st)return"";` +
      `return String(st).split(/\\r?\\n/).filter(function(l){return !/vscode-webview:\\/\\//i.test(l);}).join("\\n")` +
        `.replace(/https?:\\/\\/[^\\s)]*vscode-(?:resource|cdn)[^\\s)]*\\/([^\\s/?#)]+)(?:\\?[^\\s)]*)?/gi,"$1").slice(0,1200);` +
    `}` +
    `function send(kind,msg,file,line,col,stack,csp){` +
      `if(sent>=MAX)return;` +
      `var m=String(msg||"").slice(0,1000).trim();` +
      `if(!m)return;` +
      `var f=cleanUrl(file),l=Number(line)||0,c=Number(col)||0;` +
      `var key=kind+"|"+m+"|"+f+"|"+l;` +
      `if(seen[key])return;seen[key]=1;sent++;` +
      `try{api.postMessage({type:"previewError",token:tok,kind:kind,message:m,file:f,line:l,col:c,stack:cleanStack(stack),csp:!!csp});}catch(e){}` +
    `}` +
    `function fmtArg(a){` +
      `if(a instanceof Error)return String(a.stack||a.message||a).slice(0,400);` +
      `if(typeof a==="string")return a.slice(0,400);` +
      `if(a===null||a===undefined||typeof a!=="object")return String(a).slice(0,400);` +
      `try{return JSON.stringify(a).slice(0,400);}catch(e){return String(a).slice(0,400);}` +
    `}` +
    `window.addEventListener("error",function(ev){` +
      `if(sent>=MAX)return;` +
      `if(ev&&ev.target&&ev.target!==window){` +
        `var el=ev.target;var u=el.src||el.href||"";var tag=(el.tagName||"resource").toLowerCase();` +
        `if(u)send("resource","Failed to load <"+tag+"> "+cleanUrl(u),u,0,0,"",false);` +
        `return;` +
      `}` +
      `send("runtime",(ev&&ev.message)||"Uncaught error",ev&&ev.filename,ev&&ev.lineno,ev&&ev.colno,ev&&ev.error&&ev.error.stack,false);` +
    `},true);` +
    `window.addEventListener("unhandledrejection",function(ev){` +
      `if(sent>=MAX)return;` +
      `var r=ev&&ev.reason;` +
      `var msg=r instanceof Error?(r.message||String(r)):fmtArg(r);` +
      `send("rejection","Unhandled promise rejection: "+msg,"",0,0,r&&r.stack,false);` +
    `});` +
    `window.addEventListener("securitypolicyviolation",function(ev){` +
      `if(sent>=MAX)return;` +
      `var uri=(ev&&ev.blockedURI)||"";` +
      `if(!uri||uri==="inline"||uri==="eval")return;` +
      `send("csp","External resource blocked in offline Live Preview (click Open in Browser for remote URLs): "+uri,ev&&ev.sourceFile,ev&&ev.lineNumber,ev&&ev.columnNumber,"",true);` +
    `});` +
    `var origErr=console.error;` +
    `console.error=function(){` +
      `if(sent<MAX){try{var parts=[],lim=Math.min(arguments.length,8);for(var i=0;i<lim;i++)parts.push(fmtArg(arguments[i]));` +
        `send("console",parts.join(" "),"",0,0,"",false);` +
      `}catch(e){}}` +
      `if(typeof origErr==="function")return origErr.apply(console,arguments);` +
    `};` +
    `function ready(){try{api.postMessage({type:"previewReady",token:tok});}catch(e){}}` +
    `if(document.readyState==="complete")ready();else window.addEventListener("load",ready,{once:true});` +
  `})();`;
}

/**
 * Forward-only structural scan for top-level HTML insertion points (`<head>`, `<html>`, `<!doctype>`, `<base>`)
 * skipping HTML comments (`<!-- ... -->`) and raw-text elements (`<script>`, `<style>`, `<textarea>`) so CSP and
 * the error bridge are never injected inside inert comments or JS strings.
 * @param {string} html
 */
function scanHtmlStructure(html) {
  const s = String(html ?? "");
  let headEnd = -1;
  let htmlEnd = -1;
  let doctypeEnd = -1;
  /** @type {{start: number, end: number, tag: string} | null} */
  let baseTag = null;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0) break;
    if (s.startsWith("<!--", lt)) {
      const close = s.indexOf("-->", lt + 4);
      i = close < 0 ? n : close + 3;
      continue;
    }
    // Find closing `>` respecting quoted attributes.
    let j = lt + 1;
    let quote = "";
    while (j < n) {
      const ch = s[j];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      j++;
    }
    if (j >= n) break;
    const rawTag = s.slice(lt, j + 1);
    const nameMatch = /^<(!doctype|[a-z][a-z0-9-]*)(?=[\s/>])/i.exec(rawTag);
    i = j + 1;
    if (!nameMatch) continue;
    const tag = nameMatch[1].toLowerCase();
    if (tag === "script" || tag === "style" || tag === "textarea") {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const m = closeRe.exec(s.slice(i));
      i = m ? i + m.index + m[0].length : n;
      continue;
    }
    if (tag === "!doctype" && doctypeEnd < 0) doctypeEnd = i;
    else if (tag === "html" && htmlEnd < 0) htmlEnd = i;
    else if (tag === "head" && headEnd < 0) headEnd = i;
    else if (tag === "base" && !baseTag) baseTag = { start: lt, end: i, tag: rawTag };
  }
  return { headEnd, htmlEnd, doctypeEnd, baseTag };
}

/** Resolve a document's own relative `<base href="...">` against the webview file directory `baseHref`. @param {string} tag @param {string} baseHref */
function resolveRelativeBaseTag(tag, baseHref) {
  if (!baseHref) return tag;
  return tag.replace(/(\bhref\s*=\s*)(["'])([^"']+)\2/i, (whole, prefix, quote, val) => {
    const trimmed = String(val || "").trim();
    if (!trimmed || /^(?:https?:|vscode-resource:|data:|blob:)/i.test(trimmed)) return whole;
    try {
      const resolved = new URL(trimmed, baseHref).href;
      return `${prefix}${quote}${escapeAttr(resolved)}${quote}`;
    } catch { return whole; }
  });
}

/**
 * Transform raw HTML or SVG source into ready-to-render webview HTML with local-only CSP,
 * `<base href>` for relative local assets, cache-busted asset links, and the error-capture bridge.
 * Leaves the user's layout 100% full-bleed with zero injected visible DOM/chrome.
 * @param {string} source
 * @param {{kind: "html" | "svg", baseHref: string, cspSource: string, reloadToken?: string}} options
 */
function preparePreviewHtml(source, { kind, baseHref, cspSource, reloadToken = "1" }) {
  const csp = buildPreviewCsp(cspSource);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">`;
  const baseTagHtml = baseHref ? `<base href="${escapeAttr(baseHref)}">` : "";
  const bridgeTag = `<script>${errorBridgeScript(reloadToken)}</script>`;
  const marker = `<!-- solder-preview:${escapeAttr(String(reloadToken))} -->`;

  if (kind === "svg") {
    const body = String(source ?? "").trim();
    return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}${baseTagHtml}${bridgeTag}<style>` +
      `html,body{margin:0;padding:0;width:100%;height:100%;overflow:auto;display:grid;place-items:center;` +
      `background:var(--vscode-editor-background,#1e1e1e);color:var(--vscode-editor-foreground,#d4d4d4);}` +
      `body{background-image:linear-gradient(45deg,rgba(128,128,128,.08) 25%,transparent 25%),` +
      `linear-gradient(-45deg,rgba(128,128,128,.08) 25%,transparent 25%),` +
      `linear-gradient(45deg,transparent 75%,rgba(128,128,128,.08) 75%),` +
      `linear-gradient(-45deg,transparent 75%,rgba(128,128,128,.08) 75%);` +
      `background-size:20px 20px;background-position:0 0,0 10px,10px -10px,-10px 0;}` +
      `.solder-svg-stage{padding:16px;box-sizing:border-box;max-width:100%;max-height:100%;display:grid;place-items:center;}` +
      `.solder-svg-stage>svg{max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);height:auto;}` +
      `</style></head><body><div class="solder-svg-stage">${body}</div>${marker}</body></html>`;
  }

  let html = bustLocalAssetUrls(String(source ?? ""), reloadToken);
  const struct = scanHtmlStructure(html);
  if (struct.baseTag && baseHref) {
    const resolvedBase = resolveRelativeBaseTag(struct.baseTag.tag, baseHref);
    if (resolvedBase !== struct.baseTag.tag) {
      html = html.slice(0, struct.baseTag.start) + resolvedBase + html.slice(struct.baseTag.end);
    }
  }
  const hasBase = !!struct.baseTag;
  const inject = `${cspMeta}${hasBase ? "" : baseTagHtml}${bridgeTag}`;
  const updatedStruct = struct.baseTag ? scanHtmlStructure(html) : struct;

  if (updatedStruct.headEnd >= 0) {
    return html.slice(0, updatedStruct.headEnd) + inject + html.slice(updatedStruct.headEnd) + "\n" + marker;
  }
  if (updatedStruct.htmlEnd >= 0) {
    return html.slice(0, updatedStruct.htmlEnd) + `<head>${inject}</head>` + html.slice(updatedStruct.htmlEnd) + "\n" + marker;
  }
  if (updatedStruct.doctypeEnd >= 0) {
    return html.slice(0, updatedStruct.doctypeEnd) + `<head>${inject}</head>` + html.slice(updatedStruct.doctypeEnd) + "\n" + marker;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${inject}</head><body>${html}</body></html>\n${marker}`;
}

/**
 * Validate and bound an incoming error event posted from the Live Preview webview.
 * @param {any} raw
 * @returns {{kind: string, message: string, file: string, line: number, col: number, stack: string, csp: boolean} | null}
 */
function sanitizePreviewError(raw) {
  if (!raw || typeof raw !== "object") return null;
  const clean = (/** @type {any} */ v, /** @type {number} */ max) =>
    String(v ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim().slice(0, max);
  const message = clean(raw.message, 1000);
  if (!message) return null;
  const allowed = new Set(["runtime", "rejection", "console", "resource", "csp"]);
  const kind = allowed.has(String(raw.kind || "")) ? String(raw.kind) : "runtime";
  const file = clean(raw.file, 240);
  const line = Number.isFinite(Number(raw.line)) && Number(raw.line) > 0 ? Math.min(999_999, Math.floor(Number(raw.line))) : 0;
  const col = Number.isFinite(Number(raw.col)) && Number(raw.col) > 0 ? Math.min(999_999, Math.floor(Number(raw.col))) : 0;
  const stack = clean(raw.stack, 1200);
  return { kind, message, file, line, col, stack, csp: !!raw.csp || kind === "csp" };
}

/** Concise composer chip label for preview errors, e.g. `Preview · index.html · 2 errors`. @param {string} shown @param {any[]} errors */
function previewChipLabel(shown, errors) {
  const name = path.basename(String(shown || "preview")) || "preview";
  const short = name.length > 26 ? name.slice(0, 25) + "…" : name;
  const count = Array.isArray(errors) ? errors.length : 0;
  if (!count) return `Preview · ${short}`;
  return `Preview · ${short} · ${count} error${count === 1 ? "" : "s"}`;
}

/** Format captured Live Preview errors cleanly for the model. @param {string} shown @param {ReturnType<typeof sanitizePreviewError>[]} errors */
function formatPreviewErrors(shown, errors) {
  const list = (errors || []).filter(Boolean);
  const lines = [`File: ${shown || "preview"}`, ""];
  for (let i = 0; i < list.length; i++) {
    const e = /** @type {NonNullable<ReturnType<typeof sanitizePreviewError>>} */ (list[i]);
    const loc = e.file ? `${e.file}${e.line ? `:${e.line}${e.col ? `:${e.col}` : ""}` : ""}` : (e.line ? `line ${e.line}` : "");
    lines.push(`${i + 1}. [${e.kind}]${loc ? ` ${loc} —` : ""} ${e.message}`);
    if (e.stack) {
      const stackLines = e.stack.split(/\r?\n/).filter((l) => l.trim() && l.trim() !== e.message).slice(0, 5);
      for (const sl of stackLines) lines.push(`   ${sl.trim()}`);
    }
  }
  const out = lines.join("\n").trim();
  return out.length > MAX_ERROR_TEXT ? out.slice(0, MAX_ERROR_TEXT - 24) + "\n…(more errors omitted)" : out;
}

module.exports = {
  PREVIEW_EXTS,
  ASSET_EXTS,
  MAX_PREVIEW_ERRORS,
  isPreviewablePath,
  isPreviewAssetPath,
  previewKind,
  isRenderableSource,
  isLocalhostUrl,
  extractLocalhostUrls,
  shortHostLabel,
  bustLocalAssetUrls,
  buildPreviewCsp,
  errorBridgeScript,
  preparePreviewHtml,
  sanitizePreviewError,
  previewChipLabel,
  formatPreviewErrors,
};
