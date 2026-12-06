// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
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
  preparePreviewHtml,
  sanitizePreviewError,
  previewChipLabel,
  formatPreviewErrors,
} = require("../src/preview.js");

test("isPreviewablePath and previewKind recognize html, htm, svg, md, markdown (including :line links)", () => {
  assert.equal(isPreviewablePath("index.html"), true);
  assert.equal(isPreviewablePath("scratch/dashboard.HTM:42"), true);
  assert.equal(isPreviewablePath("assets/logo.svg"), true);
  assert.equal(isPreviewablePath("docs/notes.md"), true);
  assert.equal(isPreviewablePath("scratch/plan.MARKDOWN:12"), true);
  assert.equal(isPreviewablePath("src/app.js"), false);
  assert.equal(isPreviewablePath("styles.css"), false);
  assert.equal(isPreviewablePath(""), false);
  assert.equal(previewKind("a.svg"), "svg");
  assert.equal(previewKind("a.html"), "html");
  assert.equal(previewKind("a.md"), "md");
  assert.equal(previewKind("a.markdown"), "md");
  assert.equal(previewKind("a.ts"), "");
  assert.equal(isPreviewAssetPath("styles.css"), true);
  assert.equal(isPreviewAssetPath("app.mjs"), true);
  assert.equal(isPreviewAssetPath("README.md"), false);
});

test("isRenderableSource allows standalone HTML/SVG and skips templates and unbuilt bundler shells", () => {
  assert.equal(isRenderableSource("index.html", "<!doctype html><html><body><h1>Hi</h1></body></html>"), true);
  assert.equal(isRenderableSource("card.html", "<div class='card'>Hello</div>"), true);
  assert.equal(isRenderableSource("icon.svg", "<svg viewBox='0 0 10 10'><circle cx='5' cy='5' r='4'/></svg>"), true);
  assert.equal(isRenderableSource("empty.html", "   \n  "), false);
  assert.equal(isRenderableSource("plain.html", "just some notes with no tags"), false);
  // Server-side templates skipped for proactive auto-open
  assert.equal(isRenderableSource("page.html", "<html><body><h1>{{ title }}</h1></body></html>"), false);
  assert.equal(isRenderableSource("page.html", "{% extends 'base.html' %}<p>hi</p>"), false);
  assert.equal(isRenderableSource("page.html", "<div><%= user.name %></div>"), false);
  assert.equal(isRenderableSource("page.html", "<html xmlns:th='http://www.thymeleaf.org'><p th:text='x'></p></html>"), false);
  // Vite / React / Svelte / Vue unbuilt entrypoints skipped
  assert.equal(isRenderableSource("index.html", "<!doctype html><html><body><div id='root'></div><script type='module' src='/src/main.tsx'></script></body></html>"), false);
  assert.equal(isRenderableSource("index.html", "<script type='module' src='./main.ts'></script><div>ok</div>"), false);
  assert.equal(isRenderableSource("index.html", "<script type='module' src='./App.jsx'></script><div>ok</div>"), false);
  // Plain JS scripts ARE renderable
  assert.equal(isRenderableSource("index.html", "<!doctype html><html><body><div id='app'></div><script type='module' src='./app.js'></script></body></html>"), true);
});

test("isLocalhostUrl strictly allows only http/https loopback hosts", () => {
  assert.equal(isLocalhostUrl("http://localhost:5173"), true);
  assert.equal(isLocalhostUrl("https://localhost:3000/dashboard?tab=1"), true);
  assert.equal(isLocalhostUrl("http://127.0.0.1:8080/"), true);
  assert.equal(isLocalhostUrl("http://[::1]:4000/app"), true);
  assert.equal(isLocalhostUrl("http://app.localhost:3000"), true);
  assert.equal(isLocalhostUrl("https://example.com"), false);
  assert.equal(isLocalhostUrl("http://localhost.evil.com:3000"), false);
  assert.equal(isLocalhostUrl("file:///C:/index.html"), false);
  assert.equal(isLocalhostUrl("javascript:alert(1)"), false);
  assert.equal(isLocalhostUrl("not a url"), false);
});

test("extractLocalhostUrls finds unique loopback URLs and normalizes 0.0.0.0:port", () => {
  const vite = [
    "  VITE v5.4.0  ready in 210 ms",
    "  ➜  Local:   http://localhost:5173/",
    "  ➜  Network: http://192.168.1.25:5173/",
  ].join("\n");
  assert.deepEqual(extractLocalhostUrls(vite), ["http://localhost:5173/"]);

  const py = "Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...";
  assert.deepEqual(extractLocalhostUrls(py), ["http://localhost:8000/"]);

  const mixed = "Open http://127.0.0.1:3000/docs, or https://localhost:8443/api). Duplicate: http://127.0.0.1:3000/docs.";
  assert.deepEqual(extractLocalhostUrls(mixed), ["http://127.0.0.1:3000/docs", "https://localhost:8443/api"]);
  assert.equal(shortHostLabel("http://localhost:5173/"), "localhost:5173");
  assert.equal(shortHostLabel("http://localhost:3000/app/view"), "localhost:3000/app/view");
});

test("bustLocalAssetUrls updates only relative local link/script tags and preserves query/hash", () => {
  const html = [
    `<link rel="stylesheet" href="styles.css">`,
    `<link rel="stylesheet" href="./theme.css?dark=1#top">`,
    `<link rel="stylesheet" href="https://cdn.example.com/lib.css">`,
    `<script src="app.js"></script>`,
    `<script src="data:text/javascript,alert(1)"></script>`,
    `<script>const s = '<script src="inline.js"></script>';</script>`,
  ].join("\n");
  const out = bustLocalAssetUrls(html, "42");
  assert.match(out, /href="styles\.css\?solder_r=42"/);
  assert.match(out, /href="\.\/theme\.css\?dark=1&solder_r=42#top"/);
  assert.match(out, /href="https:\/\/cdn\.example\.com\/lib\.css"/);
  assert.match(out, /src="app\.js\?solder_r=42"/);
  assert.match(out, /src="data:text\/javascript,alert\(1\)"/);
  assert.match(out, /'<script src="inline\.js"><\/script>'/);
});

test("preparePreviewHtml injects local-only CSP, base href, and error bridge cleanly for HTML and SVG", () => {
  const csp = buildPreviewCsp("https://file+.vscode-resource.vscode-cdn.net");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /script-src https:\/\/file\+\.vscode-resource\.vscode-cdn\.net 'unsafe-inline'/);
  assert.doesNotMatch(csp, /'nonce-/); // nonce would disable user inline scripts!

  const html = preparePreviewHtml("<!doctype html><html><head><title>Demo</title><link rel=\"stylesheet\" href=\"a.css\"></head><body><h1>Hi</h1></body></html>", {
    kind: "html",
    baseHref: "https://file+.vscode-resource.vscode-cdn.net/c%3A/work/",
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    reloadToken: "7",
  });
  assert.match(html, /<head><meta http-equiv="Content-Security-Policy"/);
  assert.match(html, /<base href="https:\/\/file\+\.vscode-resource\.vscode-cdn\.net\/c%3A\/work\/">/);
  assert.match(html, /acquireVsCodeApi/);
  assert.match(html, /href="a\.css\?solder_r=7"/);
  assert.match(html, /<!-- solder-preview:7 -->/);

  // Existing <base> is respected rather than duplicated
  const withBase = preparePreviewHtml("<html><head><base href=\"./sub/\"></head><body>x</body></html>", {
    kind: "html",
    baseHref: "https://file+.vscode-resource.vscode-cdn.net/c%3A/work/",
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    reloadToken: "8",
  });
  assert.equal((withBase.match(/<base\b/gi) || []).length, 1);

  // SVG renders in a centered responsive wrapper
  const svg = preparePreviewHtml("<svg width='20' height='20'><rect width='20' height='20'/></svg>", {
    kind: "svg",
    baseHref: "https://file+.vscode-resource.vscode-cdn.net/c%3A/work/",
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    reloadToken: "9",
  });
  assert.match(svg, /solder-svg-stage/);
  assert.match(svg, /<svg width='20' height='20'>/);
});

test("sanitizePreviewError, previewChipLabel, and formatPreviewErrors bound and format errors", () => {
  assert.equal(sanitizePreviewError(null), null);
  assert.equal(sanitizePreviewError({ message: "   " }), null);
  const e1 = sanitizePreviewError({ kind: "runtime", message: "TypeError: x is null", file: "app.js", line: 14, col: 5, stack: "TypeError: x is null\n  at render (app.js:14:5)" });
  assert.ok(e1);
  assert.equal(e1.kind, "runtime");
  assert.equal(e1.line, 14);
  const e2 = sanitizePreviewError({ kind: "weird", message: "Boom\x00!" });
  assert.ok(e2);
  assert.equal(e2.kind, "runtime");
  assert.equal(e2.message, "Boom!");

  assert.equal(previewChipLabel("src/dashboard.html", [e1]), "Preview · dashboard.html · 1 error");
  assert.equal(previewChipLabel("src/dashboard.html", [e1, e2]), "Preview · dashboard.html · 2 errors");
  const formatted = formatPreviewErrors("src/dashboard.html", [e1, e2]);
  assert.match(formatted, /^File: src\/dashboard\.html/);
  assert.match(formatted, /1\. \[runtime\] app\.js:14:5 — TypeError: x is null/);
  assert.match(formatted, /at render \(app\.js:14:5\)/);
  assert.match(formatted, /2\. \[runtime\] Boom!/);
});

test("Phase 2 preview hardening: comment/script-safe HTML injection, relative <base> resolution, strict localhost boundaries", () => {
  // 1. Commented-out <head> and <head> inside <script> must NOT trap CSP/bridge injection.
  const tricky = '<!doctype html><!-- <head><base href="http://evil/"></head> --><html><head><title>Real</title></head><body><script>const s = "<head>";</script></body></html>';
  const out = preparePreviewHtml(tricky, { cspSource: "https://csp.local", baseHref: "https://res.local/dir/" });
  const commentEnd = out.indexOf("-->");
  const cspAt = out.indexOf("Content-Security-Policy");
  const realHeadAt = out.indexOf("<head><title>Real</title>");
  assert.ok(cspAt > commentEnd, "CSP injected after HTML comment, not inside comment");
  assert.ok(cspAt < out.indexOf("<title>Real</title>"), "CSP injected inside real <head>");
  assert.equal(realHeadAt, -1, "real <head> received injected tags right after opening");
  assert.ok(out.includes('<base href="https://res.local/dir/">'), "base tag injected despite commented <base>");

  // 2. Genuine relative <base href="./sub/"> resolves against baseHref rather than vscode-webview:// origin.
  const relBase = '<!doctype html><html><head><base href="./sub/"></head><body>Hi</body></html>';
  const resolved = preparePreviewHtml(relBase, { cspSource: "https://csp.local", baseHref: "https://res.local/app/" });
  assert.ok(resolved.includes('href="https://res.local/app/sub/"'), "relative <base> resolved against baseHref");
  assert.equal((resolved.match(/<base\b/gi) || []).length, 1, "does not duplicate existing <base>");

  // 3. extractLocalhostUrls rejects lookalike hosts (localhost.evil.com) and respects completeOnly for streaming chunks.
  assert.deepEqual(extractLocalhostUrls("See http://localhost.evil.com:3000/app"), [], "rejects localhost.evil.com");
  assert.deepEqual(extractLocalhostUrls("http://localhost:51", { completeOnly: true }), [], "incomplete port at chunk end held back");
  assert.deepEqual(extractLocalhostUrls("http://localhost:5173/\n", { completeOnly: true }), ["http://localhost:5173/"], "delimited URL accepted");
});

test("Markdown preview: auto-open exclusions, GFM rendering, strict XSS escaping, and zero-JS CSP", () => {
  // Auto-open allows regular docs/plans/notes and skips internal rule/skill/changelog files.
  assert.equal(isRenderableSource("docs/report.md", "# Report\n\nAll good."), true);
  assert.equal(isRenderableSource("scratch/plan.md", "## Plan"), true);
  assert.equal(isRenderableSource("README.md", "# Project"), true);
  assert.equal(isRenderableSource("empty.md", "   \n "), false);
  for (const skipped of [
    "AGENTS.md",
    "sub/AGENTS.md",
    "CLAUDE.md",
    "CHANGELOG.md",
    "SKILL.md",
    ".solder/skills/deploy.md",
    "proj\\.solder\\skills\\my_skill.md",
    ".github/copilot-instructions.md",
  ]) {
    assert.equal(isAutoSkippedMarkdownPath(skipped), true, `expected auto-skip for ${skipped}`);
    assert.equal(isRenderableSource(skipped, "# Internal"), false, `isRenderableSource should skip ${skipped}`);
  }

  // Zero-script CSP for Markdown preview.
  const mdCsp = buildMarkdownPreviewCsp("https://file+.vscode-resource.vscode-cdn.net");
  assert.match(mdCsp, /script-src 'none'/);
  assert.match(mdCsp, /connect-src 'none'/);
  assert.match(mdCsp, /img-src https:\/\/file\+\.vscode-resource\.vscode-cdn\.net data: blob:/);

  // Full GFM feature rendering + XSS stripping.
  const sample = [
    "---",
    "title: Release Notes",
    "status: Draft",
    "---",
    "# Main Title",
    "",
    "See [**`code_link`**](https://example.com/docs) and 2 * 3 * 4 plus *italic* and ~~old~~.",
    "",
    "![Diagram](./img/arch.png \"Architecture\")",
    "",
    "- [x] Shipped",
    "- [ ] Pending",
    "  - Nested bullet",
    "",
    "| Col A | Col B |",
    "| :--- | ---: |",
    "| val\\|1 | 42 |",
    "",
    "> [!TIP]",
    "> Remember to reload.",
    "",
    "```js",
    "const x = '<script>alert(1)</script>';",
    "```",
    "",
    "<script>alert('xss')</script> <img src=x onerror=alert(1)> [bad](javascript:alert(1))",
  ].join("\n");

  const body = renderMarkdownHtml(sample, "11");
  assert.match(body, /class="md-frontmatter"[\s\S]*Release Notes/);
  assert.match(body, /<h1 id="main-title">Main Title<\/h1>/);
  assert.match(body, /<a href="https:\/\/example\.com\/docs"[^>]*><strong><code>code_link<\/code><\/strong><\/a>/);
  assert.match(body, /2 \* 3 \* 4 plus <em>italic<\/em> and <del>old<\/del>/);
  assert.match(body, /<img src="\.\/img\/arch\.png\?solder_r=11" alt="Diagram" title="Architecture"/);
  assert.match(body, /class="md-task"><input type="checkbox" disabled checked><span>Shipped<\/span>/);
  assert.match(body, /class="md-task"><input type="checkbox" disabled><span>Pending<\/span>/);
  assert.match(body, /<ul><li>Nested bullet<\/li><\/ul>/);
  assert.match(body, /<th style="text-align:right">Col B<\/th>[\s\S]*<td style="text-align:left">val\|1<\/td><td style="text-align:right">42<\/td>/);
  assert.match(body, /class="md-alert md-alert-tip"[\s\S]*Remember to reload/);
  assert.match(body, /class="md-code-lang">js<\/div>/);
  // Strict XSS guarantees: no raw script tag, no unescaped onerror, no javascript: href, clean balanced-paren strip.
  assert.doesNotMatch(body, /<script\b/i);
  assert.doesNotMatch(body, /<img[^>]*onerror=/i);
  assert.doesNotMatch(body, /href="javascript:/i);
  assert.match(body, /&lt;script&gt;alert\(&#39;xss&#39;\)&lt;\/script&gt; &lt;img src=x onerror=alert\(1\)&gt; bad<\/p>/);

  const page = preparePreviewHtml("# Hello", {
    kind: "md",
    baseHref: "https://file+.vscode-resource.vscode-cdn.net/c%3A/work/",
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    reloadToken: "12",
  });
  assert.match(page, /script-src &#39;none&#39;|script-src 'none'/);
  assert.doesNotMatch(page, /<script\b/i);
  assert.match(page, /<base href="https:\/\/file\+\.vscode-resource\.vscode-cdn\.net\/c%3A\/work\/">/);
  assert.match(page, /<main class="md-doc"><h1 id="hello">Hello<\/h1><\/main>/);
});
