// @ts-check
"use strict";
/**
 * Pure logic for Solder's Live Preview webview and Integrated Browser localhost handoff
 * (no `vscode` import: tested directly under Node).
 */
const path = require("node:path");

/** Extensions rendered in Solder's Live Preview webview. */
const PREVIEW_EXTS = new Set([".html", ".htm", ".svg", ".md", ".markdown"]);

/** Markdown basenames skipped by proactive auto-open (still previewable manually). */
const AUTO_SKIP_MD_FILES = new Set([
  "agents.md",
  "claude.md",
  "copilot-instructions.md",
  "changelog.md",
  "skill.md",
]);

/** Folder segments whose Markdown files are skipped by proactive auto-open (still previewable manually). */
const AUTO_SKIP_MD_DIRS = new Set([".solder", ".github", ".claude", ".cursor", ".vscode"]);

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

/** Whether a file path can be opened in Solder's Live Preview (.html, .htm, .svg, .md, .markdown). @param {string} filePath */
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

/** Kind of previewable file ("svg", "html", "md", or "" when unsupported). @param {string} filePath @returns {"html" | "svg" | "md" | ""} */
function previewKind(filePath) {
  const ext = path.extname(cleanPathToken(filePath)).toLowerCase();
  if (ext === ".svg") return "svg";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".md" || ext === ".markdown") return "md";
  return "";
}

/** Whether a Markdown path is an internal instruction/skill/changelog file skipped for proactive auto-open. @param {string} filePath */
function isAutoSkippedMarkdownPath(filePath) {
  const cleaned = cleanPathToken(filePath);
  if (!cleaned) return true;
  const parts = cleaned.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return true;
  const base = parts[parts.length - 1].toLowerCase();
  if (AUTO_SKIP_MD_FILES.has(base)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (AUTO_SKIP_MD_DIRS.has(parts[i].toLowerCase())) return true;
  }
  return false;
}

/**
 * Decide whether a newly written or edited HTML/SVG/Markdown file should proactively auto-open in Live Preview.
 * Skips server-side template files (Jinja, Handlebars, ERB, Razor, Thymeleaf), unbuilt bundler shells
 * (Vite/React/TS/JSX/Vue/Svelte entrypoints), and internal Markdown files (AGENTS.md, CLAUDE.md, CHANGELOG.md,
 * .solder/skills/*.md) so routine edits don't pop open unwanted tabs.
 * Users can still click Preview manually on any .html/.htm/.svg/.md file.
 * @param {string} filePath @param {string} content
 */
function isRenderableSource(filePath, content) {
  const kind = previewKind(filePath);
  if (!kind) return false;
  const text = String(content ?? "").trim();
  if (!text) return false;
  if (kind === "md") return !isAutoSkippedMarkdownPath(filePath);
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

/** Escape text for safe HTML body/attribute inclusion. @param {string} text */
function escapeAttr(text) {
  return String(text ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");
}

/**
 * Strict zero-script Content-Security-Policy for Markdown Live Preview:
 * allows only local webview images/fonts + inline preview styles, blocking all scripts and network requests.
 * @param {string} cspSource
 */
function buildMarkdownPreviewCsp(cspSource) {
  const src = String(cspSource || "").trim() || "'self'";
  return [
    "default-src 'none'",
    `base-uri ${src}`,
    "form-action 'none'",
    `img-src ${src} data: blob:`,
    "style-src 'unsafe-inline'",
    `font-src ${src} data:`,
    "script-src 'none'",
    "connect-src 'none'",
  ].join("; ") + ";";
}

/** Sanitize a Markdown link href (allows #anchors, http/https, mailto, and relative paths; rejects javascript:/data:/vbscript:/file:). @param {string} raw */
function safeMarkdownHref(raw) {
  const url = String(raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!url) return "";
  if (url.startsWith("#")) return url;
  if (/^[\\/]{2}/.test(url)) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return /^(?:https?:|mailto:)/i.test(url) ? url : "";
  }
  return url;
}

/** Sanitize a Markdown image src (relative local paths with cache-busting token, or safe raster data: URIs). @param {string} raw @param {string} reloadToken */
function safeMarkdownImgSrc(raw, reloadToken) {
  const url = String(raw ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!url) return "";
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i.test(url)) return url;
  if (/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(url)) return "";
  const token = encodeURIComponent(String(reloadToken || "1"));
  const hashAt = url.indexOf("#");
  const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}solder_r=${token}${hash}`;
}

/** Split a Markdown table row into trimmed cells, preserving escaped `\|`. @param {string} row */
function splitTableCells(row) {
  const trimmed = String(row ?? "").trim().replace(/^\|/, "").replace(/\|$/, "");
  /** @type {string[]} */
  const cells = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") { cur += "|"; i++; }
    else if (trimmed[i] === "|") { cells.push(cur.trim()); cur = ""; }
    else cur += trimmed[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** Generate a GitHub-style heading anchor slug, deduplicating repeated headings. @param {string} text @param {Map<string, number>} seen */
function headingSlug(text, seen) {
  const base = String(text ?? "")
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]+/g, "")
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count ? `${base}-${count}` : base;
}

/**
 * Pure-JS, XSS-safe GitHub Flavored Markdown renderer for Live Preview.
 * Every raw HTML character is escaped first; no raw HTML or script passes through.
 * Supports headings with anchors, fenced code blocks, GFM tables with alignment, nested & task lists,
 * GitHub alerts (`> [!NOTE]` etc.), blockquotes, YAML front matter summary, images, links, and inline formatting.
 * @param {string} source @param {string} [reloadToken]
 */
function renderMarkdownHtml(source, reloadToken = "1") {
  const clean = String(source ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\x00/g, "\uFFFD");
  const slugCounts = new Map();
  const MAX_QUOTE_DEPTH = 8;

  /** @param {string} raw */
  const inline = (raw) => {
    /** @type {{html: string, raw: string}[]} */
    const stash = [];
    const hold = (/** @type {string} */ html, /** @type {string} */ rawText = "") => `\x00${stash.push({ html, raw: rawText }) - 1}\x00`;
    const restoreHtml = (/** @type {string} */ str) => str.replace(/\x00(\d+)\x00/g, (_m, idx) => stash[Number(idx)]?.html ?? "");
    const restoreRaw = (/** @type {string} */ str) => str.replace(/\x00(\d+)\x00/g, (_m, idx) => stash[Number(idx)]?.raw ?? "");
    // Protect inline code spans first (supports multi-backtick spans ``a ` b``).
    let s = String(raw ?? "").replace(/(`+)([\s\S]*?)\1/g, (_m, _ticks, body) => {
      const inner = body.length > 1 && body.startsWith(" ") && body.endsWith(" ") && body.trim() ? body.slice(1, -1) : body;
      return hold(`<code>${escapeAttr(inner)}</code>`, inner);
    });
    // Images: ![alt](url "optional title") — supports one level of balanced parentheses in URLs without nested backtracking.
    s = s.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\)){1,2000})(?:\s+"([^"]*)")?\)/g, (_m, alt, url, title) => {
      const plainAlt = restoreRaw(alt);
      const src = safeMarkdownImgSrc(restoreRaw(url), reloadToken);
      if (!src) return hold(`<span class="md-img-alt">${escapeAttr(plainAlt || url)}</span>`, plainAlt);
      const titleAttr = title ? ` title="${escapeAttr(restoreRaw(title))}"` : "";
      return hold(`<img src="${escapeAttr(src)}" alt="${escapeAttr(plainAlt)}"${titleAttr} loading="lazy">`, plainAlt);
    });
    // Links: [label](url "optional title") — supports one level of balanced parentheses in URLs without nested backtracking.
    s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\)){1,2000})(?:\s+"([^"]*)")?\)/g, (_m, label, url, title) => {
      const href = safeMarkdownHref(restoreRaw(url));
      const renderedLabel = restoreHtml(formatText(label));
      if (!href) return hold(renderedLabel, restoreRaw(label));
      const titleAttr = title ? ` title="${escapeAttr(restoreRaw(title))}"` : "";
      const ext = /^https?:/i.test(href) ? ` target="_blank" rel="noopener noreferrer"` : "";
      return hold(`<a href="${escapeAttr(href)}"${titleAttr}${ext}>${renderedLabel}</a>`, restoreRaw(label));
    });
    // Autolinks: <https://...> or <mailto:...>
    s = s.replace(/<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/gi, (_m, url) => {
      const href = safeMarkdownHref(url);
      if (!href) return escapeAttr(_m);
      const shown = url.replace(/^mailto:/i, "");
      const ext = /^https?:/i.test(href) ? ` target="_blank" rel="noopener noreferrer"` : "";
      return hold(`<a href="${escapeAttr(href)}"${ext}>${escapeAttr(shown)}</a>`, shown);
    });
    s = formatText(s);
    return restoreHtml(s);
  };

  /** Escape plain text and apply bold/italic/strikethrough without crossing inline placeholders. @param {string} text */
  const formatText = (text) => {
    let s = escapeAttr(text);
    s = s.replace(/\*\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[\s(>])__([^\s_](?:[^_\n]*?[^\s_])?)__(?=$|[\s.,;:!?)]|<)/g, "$1<strong>$2</strong>");
    s = s.replace(/(^|[^*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[\s(>])_([^\s_](?:[^_\n]*?[^\s_])?)_(?=$|[\s.,;:!?)]|<)/g, "$1<em>$2</em>");
    s = s.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, "<del>$1</del>");
    return s;
  };

  /** @param {string[]} lines @param {number} depth */
  const renderBlocks = (lines, depth) => {
    /** @type {string[]} */
    const out = [];
    let i = 0;
    /** @type {string[]} */
    let para = [];
    const flushPara = () => {
      if (!para.length) return;
      const joined = para.map((l, idx) => {
        const hardBreak = /  $|\\$/.test(l);
        const stripped = l.replace(/  $|\\$/, "");
        return inline(stripped) + (idx < para.length - 1 ? (hardBreak ? "<br>" : " ") : "");
      }).join("");
      out.push(`<p>${joined}</p>`);
      para = [];
    };

    // Optional YAML front matter at document root.
    if (depth === 0 && lines.length >= 3 && lines[0].trim() === "---") {
      let end = -1;
      for (let k = 1; k < Math.min(lines.length, 45); k++) {
        if (lines[k].trim() === "---") { end = k; break; }
      }
      if (end > 1) {
        const fmLines = lines.slice(1, end);
        const looksYaml = fmLines.some((l) => /^[A-Za-z0-9_.-]+\s*:/.test(l.trim()))
          && fmLines.every((l) => !l.trim() || /^[A-Za-z0-9_.-]+\s*:/.test(l.trim()) || /^\s+/.test(l) || /^#/.test(l.trim()));
        if (looksYaml) {
          const pairs = fmLines
            .map((l) => /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(l.trim()))
            .filter(Boolean)
            .map((m) => `<span class="md-fm-item"><strong>${escapeAttr(m[1])}:</strong> ${escapeAttr(m[2])}</span>`);
          if (pairs.length) out.push(`<div class="md-frontmatter">${pairs.join("")}</div>`);
          i = end + 1;
        }
      }
    }

    while (i < lines.length) {
      const line = lines[i];

      // Fenced code blocks (``` or ~~~).
      const fence = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
      if (fence) {
        flushPara();
        const ch = fence[1][0];
        const minLen = fence[1].length;
        const closeRe = new RegExp(`^\\s*${ch === "`" ? "`" : "~"}{${minLen},}\\s*$`);
        const lang = fence[2] || "";
        const body = [];
        i++;
        while (i < lines.length && !closeRe.test(lines[i])) body.push(lines[i++]);
        if (i < lines.length) i++;
        const badge = lang ? `<div class="md-code-lang">${escapeAttr(lang)}</div>` : "";
        out.push(`<div class="md-code">${badge}<pre><code>${escapeAttr(body.join("\n"))}</code></pre></div>`);
        continue;
      }

      // ATX headings (# through ######).
      const heading = /^(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
      if (heading) {
        flushPara();
        const lvl = heading[1].length;
        const slug = headingSlug(heading[2], slugCounts);
        out.push(`<h${lvl} id="${escapeAttr(slug)}">${inline(heading[2])}</h${lvl}>`);
        i++;
        continue;
      }

      // Horizontal rules.
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        flushPara();
        out.push("<hr>");
        i++;
        continue;
      }

      // GFM tables (header + delimiter row + body rows).
      if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
        flushPara();
        const headers = splitTableCells(line);
        const aligns = splitTableCells(lines[i + 1]).map((c) => {
          const left = c.startsWith(":");
          const right = c.endsWith(":");
          if (left && right) return ' style="text-align:center"';
          if (right) return ' style="text-align:right"';
          if (left) return ' style="text-align:left"';
          return "";
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableCells(lines[i++]));
        }
        const ths = headers.map((h, idx) => `<th${aligns[idx] || ""}>${inline(h)}</th>`).join("");
        const trs = rows.map((r) => {
          const tds = headers.map((_, idx) => `<td${aligns[idx] || ""}>${inline(r[idx] ?? "")}</td>`).join("");
          return `<tr>${tds}</tr>`;
        }).join("");
        out.push(`<div class="md-table-wrap"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`);
        continue;
      }

      // Lists (unordered, ordered, nested, and GFM task lists).
      const listStart = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (listStart) {
        flushPara();
        /** @type {{indent: number, ordered: boolean, text: string}[]} */
        const items = [];
        while (i < lines.length) {
          const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (m) {
            items.push({ indent: m[1].replace(/\t/g, "  ").length, ordered: /\d/.test(m[2]), text: m[3] });
            i++;
            continue;
          }
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
            items[items.length - 1].text += " " + lines[i].trim();
            i++;
            continue;
          }
          break;
        }
        /** @type {{indent: number, tag: "ul" | "ol"}[]} */
        const stack = [];
        let html = "";
        for (const it of items) {
          const tag = it.ordered ? "ol" : "ul";
          if (!stack.length) {
            stack.push({ indent: it.indent, tag });
            html += `<${tag}>`;
          } else if (it.indent > stack[stack.length - 1].indent + 1) {
            stack.push({ indent: it.indent, tag });
            html += `<${tag}>`;
          } else {
            while (stack.length > 1 && it.indent < stack[stack.length - 1].indent) {
              html += `</${stack.pop().tag}>`;
            }
            if (stack[stack.length - 1].tag !== tag && it.indent <= stack[stack.length - 1].indent) {
              html += `</${stack.pop().tag}>`;
              stack.push({ indent: it.indent, tag });
              html += `<${tag}>`;
            }
          }
          const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
          if (task) {
            const checked = task[1].toLowerCase() === "x";
            html += `<li class="md-task"><input type="checkbox" disabled${checked ? " checked" : ""}><span>${inline(task[2])}</span></li>`;
          } else {
            html += `<li>${inline(it.text)}</li>`;
          }
        }
        while (stack.length) html += `</${stack.pop().tag}>`;
        out.push(html);
        continue;
      }

      // Blockquotes and GitHub-style alerts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION]).
      if (depth < MAX_QUOTE_DEPTH && /^\s*>\s?/.test(line)) {
        flushPara();
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
        const alertMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(quote[0] || "");
        if (alertMatch) {
          const kind = alertMatch[1].toLowerCase();
          const title = kind.charAt(0).toUpperCase() + kind.slice(1);
          const bodyHtml = renderBlocks(quote.slice(1), depth + 1);
          out.push(`<div class="md-alert md-alert-${kind}"><div class="md-alert-title">${title}</div>${bodyHtml}</div>`);
        } else {
          out.push(`<blockquote>${renderBlocks(quote, depth + 1)}</blockquote>`);
        }
        continue;
      }

      if (!line.trim()) { flushPara(); i++; continue; }
      para.push(line);
      i++;
    }
    flushPara();
    return out.join("\n");
  };

  return renderBlocks(clean.split("\n"), 0);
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
      new RegExp(`((?:^|\\s)${attrName}\\s*=\\s*)(["'])([^"']+)\\2`, "i"),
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
 * allows local webview assets + inline scripts/styles when `allowScripts` is true (required for standalone HTML
 * prototypes and onclick handlers), while blocking outbound network fetches, external `<base>`, form submissions,
 * and external CDN loads so prototypes stay offline/proxy-safe. SVGs and untrusted workspaces pass `allowScripts: false`.
 * @param {string} cspSource @param {{allowScripts?: boolean}} [options]
 */
function buildPreviewCsp(cspSource, { allowScripts = true } = {}) {
  const src = String(cspSource || "").trim() || "'self'";
  return [
    "default-src 'none'",
    `base-uri ${src}`,
    "form-action 'none'",
    `img-src ${src} data: blob:`,
    `style-src ${src} 'unsafe-inline'`,
    allowScripts ? `script-src ${src} 'unsafe-inline'` : "script-src 'none'",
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
    // Only the host can request a selection. It accepts at most one matching reply as untrusted paste text.
    `var selection=window.getSelection.bind(window);` +
    `window.addEventListener("message",function(ev){var d=ev.data;` +
      `if(!d||d.type!=="readPreviewSelection"||d.token!==tok||typeof d.id!=="string")return;` +
      `try{api.postMessage({type:"previewSelection",token:tok,id:d.id,text:String(selection()||"").slice(0,2001)});}catch(e){}` +
    `});` +
    `function ready(){try{api.postMessage({type:"previewReady",token:tok});}catch(e){}}` +
    `if(document.readyState==="complete")ready();else window.addEventListener("load",ready,{once:true});` +
  `})();`;
}

/** HTML's spaces: tab, LF, form feed, CR (which becomes a LF before tokenizing) and space. Not \v, NBSP or U+FEFF. */
const HTML_SPACE = new Set(["\t", "\n", "\f", "\r", " "]);
/** Elements whose content is text up to their own end tag: Solder skips it to look for later `<base>` tags. */
const TEXT_ONLY_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "iframe", "noembed", "noframes"]);
/** An unquoted attribute value holding a quote, "=", "<" or "`". Read on its own, apart from the tag reader below. */
const ODD_UNQUOTED_VALUE = /=[\t\n\f\r ]*[^\t\n\f\r "'>][^\t\n\f\r >]*["'=<`]/;

/** @param {string | undefined} ch */
const isAsciiAlpha = (ch) => ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"));

/**
 * One start or end tag, read from its `<` by the states of HTML's tokenizer (tag name to self-closing start tag), so it
 * ends where Chromium ends it: once an unquoted value starts it runs to a space or `>`, and quotes and `=` inside it are
 * ordinary characters. `odd` is set by anything the tokenizer reports as a parse error (a quote, `<`, `=` or a backtick
 * in an unquoted value, a quote or `<` in a name, a name that starts with `=`, a missing value, no space after a
 * value, a stray `/`, NUL), and `selfClosing` by `/>`.
 * @param {string} s @param {number} lt
 * @returns {{end: number, name: string, odd: boolean, selfClosing: boolean}} `end` is just past the `>`, or -1 when the
 * text ends inside the tag, which HTML then drops.
 */
function readHtmlTag(s, lt) {
  const n = s.length;
  let j = s[lt + 1] === "/" ? lt + 2 : lt + 1;
  let name = "";
  let odd = false;
  let state = "name";
  /** @param {boolean} selfClosing */
  const done = (selfClosing) => ({ end: j + 1, name: name.replace(/[A-Z]/g, (c) => c.toLowerCase()), odd, selfClosing });
  while (j < n) {
    const ch = s[j];
    const space = HTML_SPACE.has(ch);
    if (ch === "\0") odd = true;
    switch (state) {
      case "name":
        if (space) state = "beforeName";
        else if (ch === "/") state = "selfClosing";
        else if (ch === ">") return done(false);
        else name += ch;
        break;
      case "beforeName":
        if (space) break;
        if (ch === "/" || ch === ">") { state = "afterName"; continue; }
        state = "attrName";
        if (ch === "=") { odd = true; break; } // an attribute whose name starts with "="
        continue;
      case "attrName":
        if (space || ch === "/" || ch === ">") { state = "afterName"; continue; }
        if (ch === "=") state = "beforeValue";
        else if (ch === '"' || ch === "'" || ch === "<") odd = true;
        break;
      case "afterName":
        if (space) break;
        if (ch === "/") state = "selfClosing";
        else if (ch === "=") state = "beforeValue";
        else if (ch === ">") return done(false);
        else { state = "attrName"; continue; }
        break;
      case "beforeValue":
        if (space) break;
        if (ch === '"') state = "double";
        else if (ch === "'") state = "single";
        else if (ch === ">") { odd = true; return done(false); }
        else { state = "unquoted"; continue; }
        break;
      case "double":
        if (ch === '"') state = "afterValue";
        break;
      case "single":
        if (ch === "'") state = "afterValue";
        break;
      case "unquoted":
        if (space) state = "beforeName";
        else if (ch === ">") return done(false);
        else if (ch === '"' || ch === "'" || ch === "<" || ch === "=" || ch === "`") odd = true;
        break;
      case "afterValue":
        if (space) state = "beforeName";
        else if (ch === "/") state = "selfClosing";
        else if (ch === ">") return done(false);
        else { odd = true; state = "beforeName"; continue; }
        break;
      case "selfClosing":
        if (ch === ">") return done(true);
        odd = true;
        state = "beforeName";
        continue;
    }
    j++;
  }
  return { end: -1, name: "", odd: true, selfClosing: false };
}

/**
 * Where a comment that opens at `lt` with `<!--` ends, as HTML's tokenizer reads it: `<!-->` and `<!--->` end at once,
 * otherwise the first `-->` or `--!>`, or the end of the text. `odd` marks the forms the tokenizer reports as errors.
 * @param {string} s @param {number} lt
 */
function htmlCommentEnd(s, lt) {
  const k = lt + 4;
  if (s[k] === ">") return { end: k + 1, odd: true };
  if (s[k] === "-" && s[k + 1] === ">") return { end: k + 2, odd: true };
  const plain = s.indexOf("-->", k);
  const bang = s.indexOf("--!>", k);
  if (bang >= 0 && (plain < 0 || bang < plain)) return { end: bang + 4, odd: true };
  if (plain < 0) return { end: s.length, odd: true };
  return { end: plain + 3, odd: false };
}

/**
 * Forward-only scan for the places Solder can put its head (`<head>`, `<html>`, `<!doctype>`) and the document's own
 * `<base>` tags, reading tags, comments and the doctype the way HTML's tokenizer does, and skipping the text of
 * text-only elements (`<script>`, `<style>`, `<textarea>`, `<title>` and the like).
 *
 * Solder's policy and base may go after the page's own `<head>` only when what comes before it is plain: HTML's
 * spaces, well-formed comments, one doctype and one `<html>` start tag, with nothing in the doctype, `<html>` or
 * `<head>` tag that HTML reports as an error or that holds `<`. Anything else before it (text, any other tag, an end
 * tag, a bogus comment, `<!-->`, a self-closing `<head/>`, an unquoted value holding a quote or `=`) sets
 * `unsafePrefix`, and Solder's own head goes first at byte 0, where no reading of the page can come before it.
 * @param {string} html
 */
function scanHtmlStructure(html) {
  const s = String(html ?? "");
  let headEnd = -1;
  let htmlEnd = -1;
  let doctypeEnd = -1;
  /** @type {{start: number, end: number, tag: string}[]} */
  const baseTags = [];
  let unsafePrefix = false;
  const unsafe = () => { if (headEnd < 0) unsafePrefix = true; };
  let i = 0;
  const n = s.length;
  while (i < n) {
    const lt = s.indexOf("<", i);
    if (headEnd < 0 && !unsafePrefix && /[^\t\n\f\r ]/.test(s.slice(i, lt < 0 ? n : lt))) unsafePrefix = true;
    if (lt < 0) break;
    const next = s[lt + 1];
    if (s.startsWith("<!--", lt)) {
      const comment = htmlCommentEnd(s, lt);
      if (comment.odd) unsafe();
      i = comment.end;
      continue;
    }
    if (next === "!" && /^doctype$/i.test(s.slice(lt + 2, lt + 9))) {
      // Every doctype state ends the doctype at its first ">", quotes or not.
      const gt = s.indexOf(">", lt + 9);
      i = gt < 0 ? n : gt + 1;
      if (gt < 0 || doctypeEnd >= 0 || /[<=]/.test(s.slice(lt + 1, i))) unsafe();
      if (doctypeEnd < 0) doctypeEnd = i;
      continue;
    }
    if (next === "!" || next === "?" || (next === "/" && !isAsciiAlpha(s[lt + 2]))) {
      // A bogus comment, which ends at the first ">" (CDATA too, outside SVG and MathML), "</>", which is nothing,
      // or "</" at the end, which is text.
      unsafe();
      const gt = s.indexOf(">", lt + 2);
      i = next === "/" && s[lt + 2] === undefined ? n : gt < 0 ? n : gt + 1;
      continue;
    }
    if (next !== "/" && !isAsciiAlpha(next)) {
      unsafe(); // the "<" is text
      i = lt + 1;
      continue;
    }
    const tag = readHtmlTag(s, lt);
    if (tag.end < 0) { unsafe(); break; }
    const rawTag = s.slice(lt, tag.end);
    i = tag.end;
    if (next === "/") { unsafe(); continue; } // an end tag before the head can end it, or start a body
    if (TEXT_ONLY_TAGS.has(tag.name)) {
      unsafe();
      const close = new RegExp(`</${tag.name}[\\t\\n\\f\\r />]`, "i").exec(s.slice(i));
      if (!close) { i = n; continue; }
      const end = readHtmlTag(s, i + close.index);
      i = end.end < 0 ? n : end.end;
      continue;
    }
    if (tag.name === "plaintext") { unsafe(); break; }
    if (tag.name === "html" || tag.name === "head") {
      if (tag.odd || tag.selfClosing || rawTag.includes("<", 1) || ODD_UNQUOTED_VALUE.test(rawTag)) unsafe();
      if (tag.name === "html") {
        if (htmlEnd >= 0) unsafe();
        else htmlEnd = i;
      } else if (headEnd < 0) headEnd = i;
      continue;
    }
    if (tag.name === "base") baseTags.push({ start: lt, end: i, tag: rawTag });
    unsafe();
  }
  return { headEnd, htmlEnd, doctypeEnd, baseTags, unsafePrefix };
}

/** Extract a non-opaque origin (`https:`/`http:`/`vscode-resource:`) from a URL, or "". @param {string} raw */
function localOriginOf(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "vscode-resource:") return "";
    return u.origin && u.origin !== "null" ? u.origin : "";
  } catch { return ""; }
}

/**
 * Resolve a document's own relative `<base href="...">` against `baseHref`; strip any external or non-local `<base>`
 * whose resolved origin does not match `baseHref`/`cspSource` so an HTML file cannot redirect relative loads offsite.
 * An href is found after a space, a slash or a closing quote, as HTML reads it (`<base/href=…>`, `title="x"href=…`);
 * a tag that names href without a value that can be read is stripped. `href` is the first resolved one, for a usable tag.
 * @param {string} tag @param {string} baseHref @param {string} [cspSource]
 * @returns {{tag: string, usable: boolean, href?: string}}
 */
function resolveRelativeBaseTag(tag, baseHref, cspSource = "") {
  const allowedOrigins = new Set([localOriginOf(baseHref), localOriginOf(cspSource)].filter(Boolean));
  const attrRe = /((?:^|[\s/"'])href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let sawHref = false;
  let invalid = false;
  let first = "";
  const rewritten = tag.replace(attrRe, (whole, prefix, dq, sq, uq) => {
    sawHref = true;
    const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
    const val = dq ?? sq ?? uq ?? "";
    const trimmed = String(val).trim();
    if (!trimmed) { invalid = true; return whole; }
    /** @type {URL | null} */
    let resolved = null;
    try { resolved = baseHref ? new URL(trimmed, baseHref) : new URL(trimmed); } catch { resolved = null; }
    const okProtocol = !!resolved && (resolved.protocol === "https:" || resolved.protocol === "http:" || resolved.protocol === "vscode-resource:");
    if (!okProtocol || !resolved || !resolved.origin || resolved.origin === "null" || !allowedOrigins.has(resolved.origin)) {
      invalid = true;
      return whole;
    }
    if (!first) first = resolved.href;
    return `${prefix}${quote}${escapeAttr(resolved.href)}${quote}`;
  });
  if (!sawHref) return /href/i.test(tag.slice(5)) ? { tag: "", usable: false } : { tag, usable: false };
  if (invalid) return { tag: "", usable: false };
  return { tag: rewritten, usable: true, href: first };
}

/**
 * Transform raw HTML, SVG, or Markdown source into ready-to-render webview HTML with local-only CSP,
 * `<base href>` for relative local assets, cache-busted asset links, and (for trusted HTML) the error-capture bridge.
 * Leaves HTML layouts 100% full-bleed with zero injected visible DOM/chrome; renders Markdown, SVG, and untrusted
 * workspaces with strict zero-JS CSP.
 * @param {string} source
 * @param {{kind?: "html" | "svg" | "md", baseHref: string, cspSource: string, reloadToken?: string, allowScripts?: boolean}} options
 */
function preparePreviewHtml(source, { kind, baseHref, cspSource, reloadToken = "1", allowScripts = true }) {
  const baseTagHtml = baseHref ? `<base href="${escapeAttr(baseHref)}">` : "";
  const marker = `<!-- solder-preview:${escapeAttr(String(reloadToken))} -->`;

  if (kind === "md") {
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(buildMarkdownPreviewCsp(cspSource))}">`;
    const body = renderMarkdownHtml(source, reloadToken);
    return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}${baseTagHtml}<style>` +
      `:root{color-scheme:light dark;}` +
      `*{box-sizing:border-box;}` +
      `html,body{margin:0;padding:0;background:var(--vscode-editor-background,#1e1e1e);color:var(--vscode-editor-foreground,#d4d4d4);` +
      `font-family:var(--vscode-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif);font-size:14px;line-height:1.65;}` +
      `main.md-doc{max-width:860px;margin:0 auto;padding:28px 32px 56px;word-wrap:break-word;}` +
      `main.md-doc>*:first-child{margin-top:0;}` +
      `h1,h2,h3,h4,h5,h6{margin:1.35em 0 .55em;font-weight:600;line-height:1.25;}` +
      `h1{font-size:1.85em;padding-bottom:.3em;border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.28));}` +
      `h2{font-size:1.4em;padding-bottom:.25em;border-bottom:1px solid var(--vscode-panel-border,rgba(128,128,128,.2));}` +
      `h3{font-size:1.18em;}h4{font-size:1.02em;}h5,h6{font-size:.95em;color:var(--vscode-descriptionForeground,#9aa0a6);}` +
      `p{margin:.75em 0;}` +
      `a{color:var(--vscode-textLink-foreground,#3794ff);text-decoration:none;}` +
      `a:hover{text-decoration:underline;}` +
      `hr{border:0;border-top:1px solid var(--vscode-panel-border,rgba(128,128,128,.3));margin:1.5em 0;}` +
      `ul,ol{margin:.6em 0;padding-left:1.6em;}li{margin:.25em 0;}li>ul,li>ol{margin:.2em 0;}` +
      `li.md-task{list-style:none;margin-left:-1.35em;display:flex;align-items:flex-start;gap:.5em;}` +
      `li.md-task>input{margin-top:.32em;accent-color:var(--vscode-textLink-foreground,#3794ff);}` +
      `code{font-family:var(--vscode-editor-font-family,Consolas,"Cascadia Code",monospace);font-size:.9em;` +
      `background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.16));padding:.14em .38em;border-radius:4px;}` +
      `.md-code{position:relative;margin:.9em 0;border-radius:6px;overflow:hidden;` +
      `background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.14));border:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));}` +
      `.md-code-lang{font-size:.75em;text-transform:lowercase;letter-spacing:.03em;padding:4px 12px 0;color:var(--vscode-descriptionForeground,#9aa0a6);}` +
      `.md-code pre{margin:0;padding:12px 14px;overflow-x:auto;line-height:1.5;}` +
      `.md-code pre code{background:none;padding:0;border-radius:0;font-size:.88em;}` +
      `blockquote{margin:.9em 0;padding:.4em 1em;border-left:3px solid var(--vscode-textBlockQuote-border,#3794ff);` +
      `background:var(--vscode-textBlockQuote-background,rgba(128,128,128,.08));border-radius:0 4px 4px 0;}` +
      `blockquote>*:first-child{margin-top:0;}blockquote>*:last-child{margin-bottom:0;}` +
      `.md-alert{margin:1em 0;padding:.65em 1em;border-left:3px solid #3794ff;background:rgba(55,148,255,.08);border-radius:0 6px 6px 0;}` +
      `.md-alert-title{font-weight:600;font-size:.85em;letter-spacing:.03em;text-transform:uppercase;margin-bottom:.3em;color:#3794ff;}` +
      `.md-alert-tip{border-left-color:#3fb950;background:rgba(63,185,80,.08);}.md-alert-tip .md-alert-title{color:#3fb950;}` +
      `.md-alert-important{border-left-color:#a371f7;background:rgba(163,113,247,.08);}.md-alert-important .md-alert-title{color:#a371f7;}` +
      `.md-alert-warning{border-left-color:#d29922;background:rgba(210,153,34,.09);}.md-alert-warning .md-alert-title{color:#d29922;}` +
      `.md-alert-caution{border-left-color:#f85149;background:rgba(248,81,73,.09);}.md-alert-caution .md-alert-title{color:#f85149;}` +
      `.md-alert>*:last-child{margin-bottom:0;}` +
      `.md-table-wrap{overflow-x:auto;margin:1em 0;}` +
      `table{border-collapse:collapse;width:100%;font-size:.94em;}` +
      `th,td{padding:7px 11px;border:1px solid var(--vscode-panel-border,rgba(128,128,128,.28));text-align:left;vertical-align:top;}` +
      `th{font-weight:600;background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.12));}` +
      `tbody tr:nth-child(even){background:rgba(128,128,128,.04);}` +
      `img{max-width:100%;height:auto;border-radius:6px;display:inline-block;vertical-align:middle;}` +
      `.md-img-alt{color:var(--vscode-descriptionForeground,#9aa0a6);font-style:italic;}` +
      `.md-frontmatter{display:flex;flex-wrap:wrap;gap:6px 14px;padding:8px 12px;margin:0 0 18px;border-radius:6px;` +
      `font-size:.84em;color:var(--vscode-descriptionForeground,#9aa0a6);background:var(--vscode-textCodeBlock-background,rgba(128,128,128,.1));` +
      `border:1px solid var(--vscode-panel-border,rgba(128,128,128,.22));}` +
      `.md-fm-item strong{color:var(--vscode-editor-foreground,#d4d4d4);font-weight:600;}` +
      `</style></head><body><main class="md-doc">${body}</main>${marker}</body></html>`;
  }

  const scripts = kind !== "svg" && kind !== "md" && allowScripts !== false;
  const csp = buildPreviewCsp(cspSource, { allowScripts: scripts });
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">`;
  const bridgeTag = scripts ? `<script>${errorBridgeScript(reloadToken)}</script>` : "";

  if (kind === "svg") {
    const body = String(source ?? "").trim();
    return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}${baseTagHtml}<style>` +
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

  let html = bustLocalAssetUrls(String(source ?? "").replace(/^\uFEFF/, ""), reloadToken);
  const struct = scanHtmlStructure(html);
  // Solder's own base always comes first, right after its CSP, so no <base> in the document decides where relative
  // links go: it carries the document's first usable base, resolved against the file's folder, or the folder itself.
  let docBase = "";
  if (struct.baseTags.length) {
    for (let k = struct.baseTags.length - 1; k >= 0; k--) {
      const bt = struct.baseTags[k];
      const resolvedBase = resolveRelativeBaseTag(bt.tag, baseHref, cspSource);
      if (resolvedBase.usable && resolvedBase.href) docBase = resolvedBase.href;
      if (resolvedBase.tag !== bt.tag) {
        html = html.slice(0, bt.start) + resolvedBase.tag + html.slice(bt.end);
      }
    }
  }
  const ownBase = docBase ? `<base href="${escapeAttr(docBase)}">` : baseTagHtml;
  const inject = `${cspMeta}${ownBase}${bridgeTag}`;
  const updatedStruct = struct.baseTags.length ? scanHtmlStructure(html) : struct;

  // If non-whitespace text or unexpected markup precedes `<head>`, prepend a real `<head>` wrapper so Chromium always applies CSP.
  if (updatedStruct.unsafePrefix) {
    return `<!doctype html><html><head><meta charset="utf-8">${inject}</head>${html}\n${marker}`;
  }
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
  isAutoSkippedMarkdownPath,
  isRenderableSource,
  isLocalhostUrl,
  extractLocalhostUrls,
  shortHostLabel,
  bustLocalAssetUrls,
  buildPreviewCsp,
  buildMarkdownPreviewCsp,
  renderMarkdownHtml,
  errorBridgeScript,
  preparePreviewHtml,
  sanitizePreviewError,
  previewChipLabel,
  formatPreviewErrors,
};
