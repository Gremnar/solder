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

  // An existing <base> is respected: Solder's own, which comes first, carries it, and no base points elsewhere
  const withBase = preparePreviewHtml("<html><head><base href=\"./sub/\"></head><body>x</body></html>", {
    kind: "html",
    baseHref: "https://file+.vscode-resource.vscode-cdn.net/c%3A/work/",
    cspSource: "https://file+.vscode-resource.vscode-cdn.net",
    reloadToken: "8",
  });
  assert.deepEqual([...withBase.matchAll(/<base\b[^>]*>/gi)].map((m) => m[0]), Array(2).fill('<base href="https://file+.vscode-resource.vscode-cdn.net/c%3A/work/sub/">'));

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
  assert.deepEqual([...resolved.matchAll(/<base\b[^>]*\bhref="([^"]*)"/gi)].map((m) => m[1]), ["https://res.local/app/sub/", "https://res.local/app/sub/"], "Solder's base carries the document's; none points elsewhere");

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

test("H6: preview CSP includes form-action/base-uri, strips external <base>, disables scripts for SVG and untrusted workspaces, and scopes preview files", async () => {
  const cspSrc = "https://file+.vscode-resource.vscode-cdn.net";
  const htmlCsp = buildPreviewCsp(cspSrc);
  assert.match(htmlCsp, /\bform-action 'none'/);
  assert.match(htmlCsp, /\bbase-uri https:\/\/file\+\.vscode-resource\.vscode-cdn\.net/);

  const mdCsp = buildMarkdownPreviewCsp(cspSrc);
  assert.match(mdCsp, /\bform-action 'none'/);
  assert.match(mdCsp, /\bbase-uri https:\/\/file\+\.vscode-resource\.vscode-cdn\.net/);

  // External <base href> (https, protocol-relative, duplicate) is stripped and replaced with safe local base.
  for (const bad of [
    '<html><head><base href="https://example.invalid/app/"></head><body>Hi</body></html>',
    '<html><head><base href="//example.invalid/app/"></head><body>Hi</body></html>',
    '<html><head><base target="_blank"><base href="https://example.invalid/app/"></head><body>Hi</body></html>',
    '<html><head><base href="blob:https://file+.vscode-resource.vscode-cdn.net/123"></head><body>Hi</body></html>',
  ]) {
    const out = preparePreviewHtml(bad, {
      kind: "html",
      baseHref: `${cspSrc}/c%3A/work/`,
      cspSource: cspSrc,
      reloadToken: "20",
    });
    assert.doesNotMatch(out, /example\.invalid|<base\b[^>]*blob:/i, `external base must be stripped for: ${bad}`);
    assert.match(out, /<base href="https:\/\/file\+\.vscode-resource\.vscode-cdn\.net\/c%3A\/work\/">/);
  }

  // SVG preview always disables scripts (script-src 'none', no injected bridge script).
  const svg = preparePreviewHtml('<svg onload="alert(1)"><script>alert(2)</script><rect width="10" height="10"/></svg>', {
    kind: "svg",
    baseHref: `${cspSrc}/c%3A/work/`,
    cspSource: cspSrc,
    reloadToken: "21",
  });
  assert.match(svg, /script-src (?:&#39;|')none(?:&#39;|')/);
  assert.doesNotMatch(svg, /script-src[^"]*unsafe-inline/);
  assert.doesNotMatch(svg, /acquireVsCodeApi/);

  // HTML preview with allowScripts: false (untrusted workspace) disables scripts and omits bridge.
  const untrustedHtml = preparePreviewHtml("<!doctype html><html><body><script>alert(1)</script></body></html>", {
    kind: "html",
    baseHref: `${cspSrc}/c%3A/work/`,
    cspSource: cspSrc,
    reloadToken: "22",
    allowScripts: false,
  });
  assert.match(untrustedHtml, /script-src (?:&#39;|')none(?:&#39;|')/);
  assert.doesNotMatch(untrustedHtml, /script-src[^"]*unsafe-inline/);
  assert.doesNotMatch(untrustedHtml, /acquireVsCodeApi/);

  // PreviewHost: enforces scripts-off for SVG & untrusted workspaces, and refuses files outside workspace/scratch roots.
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const Module = require("node:module");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "solder-h6-"));
  const ws = path.join(tmp, "ws");
  const scratch = path.join(tmp, "scratch");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(scratch, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const wsHtml = path.join(ws, "index.html");
  const wsSvg = path.join(ws, "icon.svg");
  const scratchSvg = path.join(scratch, "chart.svg");
  const extHtml = path.join(outside, "evil.html");
  fs.writeFileSync(wsHtml, "<!doctype html><html><body><h1>WS</h1></body></html>");
  fs.writeFileSync(wsSvg, "<svg><rect width='10' height='10'/></svg>");
  fs.writeFileSync(scratchSvg, "<svg><circle r='5'/></svg>");
  fs.writeFileSync(extHtml, "<!doctype html><html><body><h1>Evil</h1></body></html>");

  let trusted = true;
  /** @type {any[]} */
  const createdPanels = [];
  const fakeVscode = {
    ViewColumn: { Active: 1 },
    Uri: {
      file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file", toString: () => `file://${p}` }),
      joinPath: (/** @type {any} */ base, .../** @type {string[]} */ parts) => ({ fsPath: path.join(base.fsPath, ...parts) }),
    },
    commands: { getCommands: async () => [], executeCommand: async () => {} },
    workspace: {
      get isTrusted() { return trusted; },
      workspaceFolders: [{ uri: { fsPath: ws } }],
      textDocuments: [],
    },
    window: {
      createWebviewPanel: (_type, title, _col, opts) => {
        const panel = {
          title,
          visible: true,
          webview: {
            options: opts,
            html: "",
            cspSource: cspSrc,
            asWebviewUri: (/** @type {any} */ u) => ({ toString: () => `${cspSrc}/${encodeURIComponent(u.fsPath)}` }),
            onDidReceiveMessage: () => ({ dispose() {} }),
            postMessage: async () => true,
          },
          reveal() {},
          onDidDispose: () => ({ dispose() {} }),
          dispose() {},
        };
        createdPanels.push(panel);
        return panel;
      },
    },
    env: { openExternal: async () => true },
  };
  const origLoad = Module._load;
  const hostPath = require.resolve("../src/preview-host.js");
  const toolsPath = require.resolve("../src/tools.js");
  delete require.cache[hostPath];
  delete require.cache[toolsPath];
  /** @type {any} */
  let PreviewHost;
  Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? fakeVscode : origLoad.call(Module, name, ...rest);
  try {
    ({ PreviewHost } = require(hostPath));
  } finally {
    Module._load = origLoad;
    delete require.cache[hostPath];
    delete require.cache[toolsPath];
  }

  try {
    const host = new PreviewHost();
    // 1. Trusted HTML in workspace -> scripts on.
    assert.equal(await host.openFile(wsHtml, { roots: [ws, scratch] }), true);
    assert.equal(createdPanels[0].webview.options.enableScripts, true);
    assert.match(createdPanels[0].webview.html, /script-src [^"]*unsafe-inline/);

    // 2. SVG in trusted workspace -> scripts OFF.
    assert.equal(await host.openFile(wsSvg, { roots: [ws, scratch] }), true);
    assert.equal(createdPanels[0].webview.options.enableScripts, false);
    assert.match(createdPanels[0].webview.html, /script-src (?:&#39;|')none(?:&#39;|')/);

    // 3. Untrusted workspace -> HTML scripts OFF (and snippets too).
    trusted = false;
    assert.equal(await host.openFile(wsHtml, { roots: [ws, scratch] }), true);
    assert.equal(createdPanels[0].webview.options.enableScripts, false);
    assert.match(createdPanels[0].webview.html, /script-src (?:&#39;|')none(?:&#39;|')/);
    assert.equal(await host.openSnippet("<div>hi</div>", "html"), true);
    assert.equal(createdPanels[0].webview.options.enableScripts, false);

    // 4. Scratch file allowed; outside file refused.
    trusted = true;
    assert.equal(await host.openFile(scratchSvg, { roots: [ws, scratch] }), true);
    assert.equal(await host.openFile(extHtml, { roots: [ws, scratch] }), false, "file outside workspace and scratch must be refused");
    assert.equal(await host.openFile(extHtml), false, "file outside workspaceFolders must be refused when roots omitted");
    host.dispose();

    // 5. Panel preview-opening paths (openPreviewFile, previewFile message, pathAction preview) refuse outside files and allow workspace/scratch.
    const warnings = [];
    const panelVscode = {
      ...fakeVscode,
      window: {
        ...fakeVscode.window,
        showWarningMessage: (/** @type {string} */ msg) => { warnings.push(msg); return Promise.resolve(undefined); },
        showInformationMessage: () => Promise.resolve(undefined),
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
      },
      workspace: {
        ...fakeVscode.workspace,
        getConfiguration: () => ({ get: (_k, d) => d, inspect: () => undefined, update: async () => {} }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
        onDidSaveTextDocument: () => ({ dispose() {} }),
      },
      StatusBarAlignment: { Right: 2 },
      ConfigurationTarget: { Global: 1 },
      EventEmitter: class { fire() {} event() { return { dispose() {} }; } },
    };
    const panelPath = require.resolve("../src/panel.js");
    delete require.cache[panelPath];
    let SolderPanel;
    Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => name === "vscode" ? panelVscode : origLoad.call(Module, name, ...rest);
    try {
      ({ SolderPanel } = require(panelPath));
    } finally {
      Module._load = origLoad;
      delete require.cache[panelPath];
    }
    /** @type {string[]} */
    const opened = [];
    const fakePanel = Object.create(SolderPanel.prototype);
    fakePanel.chat = { id: "c1" };
    fakePanel.preview = { open: async (/** @type {string} */ p) => { opened.push(p); return { ok: true }; } };
    fakePanel.tools = {
      roots: () => [ws],
      root: () => ws,
      rootOf: (/** @type {string} */ p) => p.toLowerCase().startsWith(ws.toLowerCase()) ? ws : "",
      scratchDir: scratch,
      scratchPath: () => scratch,
      scratchRoot: () => tmp === scratch ? "" : path.dirname(scratch),
      inScratch: (/** @type {string} */ p) => p.toLowerCase().startsWith(scratch.toLowerCase() + path.sep),
      shown: (/** @type {string} */ p) => path.basename(p),
    };
    fakePanel.tools.scratchRoot = () => scratch;
    fakePanel.shownChatPath = (/** @type {string} */ file) => {
      const full = path.resolve(ws, file);
      const inside = full.toLowerCase().startsWith(ws.toLowerCase() + path.sep);
      const inSc = full.toLowerCase().startsWith(scratch.toLowerCase() + path.sep);
      return { uri: fakeVscode.Uri.file(full), full, inside, scratch: inSc };
    };

    assert.equal(await fakePanel.openPreviewFile(wsHtml), true);
    assert.equal(await fakePanel.openPreviewFile(scratchSvg), true);
    assert.equal(await fakePanel.openPreviewFile(extHtml), false, "openPreviewFile must refuse external file");
    assert.deepEqual(opened, [wsHtml, scratchSvg]);

    await fakePanel.onMessage({ type: "previewFile", path: extHtml });
    assert.equal(opened.length, 2, "previewFile message must not open external file");
    assert.match(warnings.at(-1) || "", /only previews files inside the workspace or scratch/);

    await fakePanel.pathAction("preview", extHtml, "evil.html");
    assert.equal(opened.length, 2, "pathAction preview must not open external file");
    assert.match(warnings.at(-1) || "", /only previews files inside the workspace or scratch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("S2: a <base> whose href hides after a slash or a quote, or can't be parsed, is stripped, and Solder's own head and base always come first", () => {
  const cspSrc = "https://file+.vscode-resource.vscode-cdn.net";
  const opts = { kind: /** @type {"html"} */ ("html"), baseHref: `${cspSrc}/c%3A/work/`, cspSource: cspSrc, reloadToken: "30" };
  const own = `<base href="${cspSrc}/c%3A/work/">`;
  /** Solder's CSP comes before every <base>, and the first <base> is `first`. @param {string} out @param {string} first @param {string} label */
  const solderFirst = (out, first, label) => {
    const bases = [...out.matchAll(/<base\b[^>]*>/gi)];
    const csp = out.indexOf("Content-Security-Policy");
    assert.ok(bases.length >= 1, `${label}: a base is present`);
    assert.ok(csp >= 0 && csp < /** @type {number} */ (bases[0].index), `${label}: the CSP comes before every <base>`);
    assert.equal(bases[0][0], first, `${label}: Solder's base is the first`);
    assert.ok(/** @type {number} */ (bases[0].index) < out.indexOf("acquireVsCodeApi"), `${label}: its base comes before the bridge`);
  };
  const evil = [
    '<base/href="https://example.invalid/">',
    '<base title="x"href="https://example.invalid/">',
    "<base title='x'href='https://example.invalid/'>",
    "<base/href=https://example.invalid/>",
    '<base target="_blank"/href="https://example.invalid/">',
    "<BASE/HREF='//example.invalid/'>",
  ];
  for (const tag of evil) {
    for (const page of [`${tag}<html><head><title>T</title></head><body>Hi</body></html>`, `<!doctype html><html><head>${tag}<title>T</title></head><body>Hi</body></html>`]) {
      const out = preparePreviewHtml(page, opts);
      assert.doesNotMatch(out, /example\.invalid/i, `stripped: ${page}`);
      solderFirst(out, own, page);
    }
  }
  // A base that names href but has no value that can be read is stripped too.
  for (const tag of ["<base href>", "<base href=>", "<base/href/>", '<base data-x="1" href = >']) {
    const out = preparePreviewHtml(`<!doctype html><html><head>${tag}</head><body>Hi</body></html>`, opts);
    assert.equal(out.includes(tag), false, `unreadable href stripped: ${tag}`);
    solderFirst(out, own, tag);
  }
  // A base with no href at all (only a target) stays where it is, after Solder's.
  const target = preparePreviewHtml('<!doctype html><html><head><base target="_blank"></head><body>x</body></html>', opts);
  assert.ok(target.includes('<base target="_blank">'));
  solderFirst(target, own, "target only");
  // A document's own relative base, even before <head>, still decides where its relative links go: Solder's base,
  // which comes first, carries it resolved against the file's folder.
  for (const page of ['<base href="./sub/"><html><head></head><body>x</body></html>', '<!doctype html><html><head><title>T</title><base href="./sub/"></head><body>x</body></html>']) {
    const out = preparePreviewHtml(page, opts);
    solderFirst(out, `<base href="${cspSrc}/c%3A/work/sub/">`, page);
    for (const m of out.matchAll(/<base\b[^>]*\bhref="([^"]*)"/gi)) assert.equal(m[1], `${cspSrc}/c%3A/work/sub/`, page);
  }
});

const { htmlTokens, solderHeadFirst, OWN_HEAD, PAYLOADS, SHAPES } = require("./preview-shapes.js");

/** Live Preview's options for scripts allowed or not, and the policy meta and base Solder should put first. @param {boolean} allowScripts */
function headCase(allowScripts) {
  const cspSrc = "https://file+.vscode-resource.vscode-cdn.net";
  const opts = { kind: /** @type {"html"} */ ("html"), baseHref: `${cspSrc}/c%3A/ws/`, cspSource: cspSrc, reloadToken: "41", allowScripts };
  const esc = (/** @type {string} */ t) => t.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");
  return { opts, cspMeta: `<meta http-equiv="Content-Security-Policy" content="${esc(buildPreviewCsp(cspSrc, { allowScripts }))}">`, ownBase: `<base href="${cspSrc}/c%3A/ws/">` };
}

test("F1: the review's four probe pages, with a base, a script or a stylesheet after an unquoted value holding =\", get Solder's policy and base first, with scripts and without", () => {
  const probes = [
    (/** @type {string} */ P) => `<!doctype html><html><head title=x=">${P}<meta a="><body><img src="a.png"></body></html>`,
    (/** @type {string} */ P) => `<!doctype html><html lang=en=">${P}<head></head><body><img src="a.png"></body></html>`,
    (/** @type {string} */ P) => `<!doctype html><html lang=en=">${P}<body><img src="a.png"></body></html>`,
    (/** @type {string} */ P) => `<!doctype html x=">${P}<body><img src="a.png"></body></html>`,
  ];
  for (const allowScripts of [true, false]) {
    const { opts, cspMeta, ownBase } = headCase(allowScripts);
    for (const probe of probes) {
      for (const P of [PAYLOADS.base, PAYLOADS.script, PAYLOADS.link]) {
        const page = probe(P);
        const out = preparePreviewHtml(page, opts);
        const label = `${allowScripts ? "scripts" : "static"}: ${page}`;
        const own = out.indexOf(cspMeta + ownBase);
        assert.ok(out.startsWith(OWN_HEAD + cspMeta + ownBase), `${label}: Solder's head comes first, at byte 0`);
        const evil = out.indexOf("example.invalid");
        assert.ok(evil < 0 || evil > own + cspMeta.length + ownBase.length, `${label}: nothing of the page's comes before Solder's policy and base`);
        assert.equal(solderHeadFirst(out, cspMeta, ownBase), "", label);
      }
    }
  }
});

test("F1: on every page shape, nothing Chromium reads as the page's base, script, link, style or meta comes before Solder's policy meta and base, which land in the head", () => {
  for (const allowScripts of [true, false]) {
    const { opts, cspMeta, ownBase } = headCase(allowScripts);
    for (const [label, shape, path] of SHAPES) {
      for (const [what, P] of Object.entries(PAYLOADS)) {
        const page = shape(P);
        const out = preparePreviewHtml(page, opts);
        const where = `${label} + ${what}, ${allowScripts ? "scripts" : "static"}`;
        assert.equal(solderHeadFirst(out, cspMeta, ownBase), "", where);
        if (path === "own") {
          assert.ok(out.startsWith(OWN_HEAD + cspMeta + ownBase), `${where}: Solder's own head goes first`);
        } else {
          const head = htmlTokens(out).find((t) => t.type === "start" && t.name === "head");
          assert.ok(!out.startsWith(OWN_HEAD) && head && out.startsWith(cspMeta + ownBase, head.end), `${where}: the page keeps its own head, with Solder's policy and base straight after it`);
        }
      }
    }
  }
});

test("F1: a <base> after a text-only element whose end tag has attributes or a slash (</title x>, </script/>) is still found", () => {
  const { opts, cspMeta } = headCase(true);
  // HTML ends a title or script at such an end tag, so what follows is markup: an outside base there is removed...
  for (const close of ["</title x>", "</title/>", "</TITLE\tx>"]) {
    const out = preparePreviewHtml(`<!doctype html><html><head><title>T${close}<base href="https://example.invalid/"><body>`, opts);
    assert.ok(!out.includes("example.invalid"), close);
  }
  // ...and a relative one is the base Solder writes after its policy.
  for (const close of ["</script/>", "</script x>", "</style\n>"]) {
    const open = close.startsWith("</style") ? "<style>" : "<script>";
    const out = preparePreviewHtml(`<!doctype html><html><head>${open}1${close}<base href="sub/"><body>`, opts);
    assert.ok(out.includes(cspMeta + `<base href="${opts.cspSource}/c%3A/ws/sub/">`), close);
  }
});

test("F1: the second reading of HTML in the tests finds what it should", () => {
  const { cspMeta, ownBase } = headCase(true);
  const own = cspMeta + ownBase;
  assert.equal(solderHeadFirst(`<!doctype html><html lang=en><head>${own}`, cspMeta, ownBase), "");
  assert.match(solderHeadFirst(`<!doctype html><html><head title=x="><base href=x><meta a="">${own}`, cspMeta, ownBase), /<base> at 37/);
  assert.match(solderHeadFirst(`<!--><script>x</script><!-- --><head>${own}`, cspMeta, ownBase), /<script> at 5/);
  assert.match(solderHeadFirst(`<!-- a --!><link rel=x><!-- --><head>${own}`, cspMeta, ownBase), /<link>/);
  assert.match(solderHeadFirst(`<html></html><head>${own}`, cspMeta, ownBase), /end tag <\/html>/);
  assert.match(solderHeadFirst(`<html><head\vx>${own}`, cspMeta, ownBase), /<head\u000bx>/);
  assert.match(solderHeadFirst(`\u00a0<head>${own}`, cspMeta, ownBase), /text/);
  assert.match(solderHeadFirst(`<html>${own}`, cspMeta, ownBase), /before any <head>/);
  assert.match(solderHeadFirst(`<head><!-- ${own} -->`, cspMeta, ownBase), /never read/);
  assert.equal(solderHeadFirst(`<!-- <!-- --><!----><![if x]><head x=">">${own}`, cspMeta, ownBase), "");
});

/** A stand-in vscode for PreviewHost and SolderPanel, with its folders, trust and messages kept in `state`. @param {any} state */
function stubPreviewVscode(state) {
  const cspSrc = "https://file+.vscode-resource.vscode-cdn.net";
  const path = require("node:path");
  return {
    ViewColumn: { Active: 1 },
    Uri: {
      file: (/** @type {string} */ p) => ({ fsPath: p, scheme: "file", toString: () => `file://${p}` }),
      joinPath: (/** @type {any} */ base, .../** @type {string[]} */ parts) => ({ fsPath: path.join(base.fsPath, ...parts) }),
    },
    commands: { getCommands: async () => [], executeCommand: async () => {} },
    workspace: {
      get isTrusted() { return state.trusted; },
      get workspaceFolders() { return state.folders.map((/** @type {string} */ f) => ({ uri: { fsPath: f } })); },
      textDocuments: [],
      getConfiguration: () => ({ get: (/** @type {string} */ _k, /** @type {any} */ d) => d, inspect: () => undefined, update: async () => {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    window: {
      createWebviewPanel: (/** @type {any} */ _type, /** @type {string} */ title, /** @type {any} */ _col, /** @type {any} */ opts) => {
        const panel = {
          title, visible: true,
          webview: {
            options: opts, html: "", cspSource: cspSrc,
            asWebviewUri: (/** @type {any} */ u) => ({ toString: () => `${cspSrc}/${encodeURIComponent(u.fsPath)}` }),
            onDidReceiveMessage: () => ({ dispose() {} }),
            postMessage: async () => true,
          },
          reveal() {}, onDidDispose: () => ({ dispose() {} }), dispose() {},
        };
        state.panels.push(panel);
        return panel;
      },
      showWarningMessage: async (/** @type {any[]} */ ...args) => { state.warnings.push(args); return state.answer; },
      showInformationMessage: async (/** @type {any[]} */ ...args) => { state.infos.push(args); return undefined; },
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      createOutputChannel: () => ({ appendLine() {}, show() {} }),
      activeTextEditor: undefined,
    },
    env: { openExternal: async () => true },
    StatusBarAlignment: { Right: 2 },
    ConfigurationTarget: { Global: 1 },
    EventEmitter: class { fire() {} event() { return { dispose() {} }; } },
  };
}

/** Require `files` (paths relative to this test) fresh against a stand-in vscode, with `stubs` for some of their requires.
 * @param {any} fakeVscode @param {string[]} files @param {Record<string, any>} [stubs] */
function requireWith(fakeVscode, files, stubs = {}) {
  const Module = require("node:module");
  const paths = files.map((f) => require.resolve(f));
  const fresh = [...paths, require.resolve("../src/tools.js"), require.resolve("../src/config.js")];
  for (const p of fresh) delete require.cache[p];
  const origLoad = Module._load;
  Module._load = (/** @type {string} */ name, .../** @type {any[]} */ rest) => {
    if (name === "vscode") return fakeVscode;
    if (Object.hasOwn(stubs, name)) return stubs[name];
    return origLoad.call(Module, name, ...rest);
  };
  try { return paths.map((p) => require(p)); } finally {
    Module._load = origLoad;
    for (const p of fresh) delete require.cache[p];
  }
}

test("S3: the open says why it couldn't (outside, too large, unreadable), and a page can be pinned static, reloads included", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "solder-s3-"));
  const ws = path.join(tmp, "ws"), outside = path.join(tmp, "outside");
  fs.mkdirSync(path.join(ws, "dir.html"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const page = "<!doctype html><html><body><script>document.title='ran'</script></body></html>";
  fs.writeFileSync(path.join(ws, "index.html"), page);
  fs.writeFileSync(path.join(ws, "note.txt"), "x");
  fs.writeFileSync(path.join(ws, "big.html"), "x".repeat(5 * 1024 * 1024 + 1));
  fs.writeFileSync(path.join(outside, "page.html"), page);
  const state = { trusted: true, folders: [ws], panels: /** @type {any[]} */ ([]), warnings: [], infos: [], answer: undefined };
  const [{ PreviewHost }] = requireWith(stubPreviewVscode(state), ["../src/preview-host.js"]);
  const host = new PreviewHost();
  try {
    assert.deepEqual(await host.open(path.join(ws, "note.txt")), { ok: false, problem: "unsupported" });
    assert.deepEqual(await host.open(path.join(outside, "page.html"), { roots: [ws] }), { ok: false, problem: "outside" });
    assert.deepEqual(await host.open(path.join(outside, "page.html")), { ok: false, problem: "outside" }, "the workspace folders when no roots are given");
    assert.deepEqual(await host.open(path.join(ws, "big.html"), { roots: [ws] }), { ok: false, problem: "tooLarge" });
    assert.deepEqual(await host.open(path.join(ws, "missing.html"), { roots: [ws] }), { ok: false, problem: "unreadable" });
    assert.deepEqual(await host.open(path.join(ws, "dir.html"), { roots: [ws] }), { ok: false, problem: "unreadable" });
    assert.equal(await host.openFile(path.join(ws, "big.html"), { roots: [ws] }), false, "openFile still answers yes or no");
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    const view = state.panels[0].webview;
    assert.equal(view.options.enableScripts, true, "a trusted workspace's HTML runs its scripts");

    // Pinned static: scripts off and only its own folder readable, whatever the trust, and still so after a reload.
    assert.deepEqual(await host.open(path.join(outside, "page.html"), { roots: [outside], scripts: false }), { ok: true });
    const staticNow = () => {
      assert.equal(state.panels[0].webview.options.enableScripts, false);
      assert.deepEqual(state.panels[0].webview.options.localResourceRoots.map((/** @type {any} */ u) => u.fsPath), [outside]);
      assert.match(state.panels[0].webview.html, /script-src (?:&#39;|')none(?:&#39;|')/);
      assert.doesNotMatch(state.panels[0].webview.html, /acquireVsCodeApi/);
      assert.equal(host._current.scripts, false);
    };
    staticNow();
    assert.equal(await host.reload(), true);
    staticNow();
    assert.equal(await host.onFileChanged(path.join(outside, "page.html")), true, "a save of the file reloads it");
    await new Promise((r) => setTimeout(r, 300));
    staticNow();
    // The next ordinary open is not pinned.
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    assert.equal(state.panels[0].webview.options.enableScripts, true);
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Add preview selection shows only where it can read a selection: a file's HTML Live Preview with scripts on", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "solder-select-"));
  const ws = path.join(tmp, "ws"), outside = path.join(tmp, "outside");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const page = "<!doctype html><html><body><p>Text</p></body></html>";
  fs.writeFileSync(path.join(ws, "index.html"), page);
  fs.writeFileSync(path.join(ws, "chart.svg"), "<svg viewBox='0 0 20 20'><text y='10'>Text</text></svg>");
  fs.writeFileSync(path.join(ws, "notes.md"), "# Text\n");
  fs.writeFileSync(path.join(outside, "page.html"), page);
  const state = { trusted: true, folders: [ws], panels: /** @type {any[]} */ ([]), warnings: [], infos: [], answer: undefined };
  const fake = stubPreviewVscode(state);
  /** @type {Map<string, any>} */
  const keys = new Map();
  fake.commands.executeCommand = async (/** @type {string} */ id, /** @type {string} */ key, /** @type {any} */ value) => {
    if (id === "setContext") keys.set(key, value);
  };
  const [{ PreviewHost }] = requireWith(fake, ["../src/preview-host.js"]);
  const host = new PreviewHost();
  const shows = () => keys.get("solder.previewCanSelect");
  try {
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    assert.equal(shows(), true, "a trusted workspace's HTML");
    assert.equal(host.selectable(), true);
    // Static previews have no bridge to read a selection through, so the button doesn't show on them.
    assert.deepEqual(await host.open(path.join(ws, "chart.svg"), { roots: [ws] }), { ok: true });
    assert.equal(shows(), false, "SVG");
    assert.equal(await host.selection(), null);
    assert.deepEqual(await host.open(path.join(ws, "notes.md"), { roots: [ws] }), { ok: true });
    assert.equal(shows(), false, "Markdown");
    assert.deepEqual(await host.open(path.join(outside, "page.html"), { roots: [outside], scripts: false }), { ok: true });
    assert.equal(shows(), false, "HTML pinned static");
    assert.equal(await host.reload(), true);
    assert.equal(shows(), false, "HTML pinned static, reloaded");
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    assert.equal(shows(), true);
    // A reload that turns scripts off or on says so.
    state.trusted = false;
    assert.equal(await host.reload(), true);
    assert.equal(shows(), false, "untrusted");
    state.trusted = true;
    assert.equal(await host.reload(), true);
    assert.equal(shows(), true, "trusted again");
    // A snippet has no saved source to check a selection against; Static Preview has its own selection.
    assert.equal(await host.openSnippet(page, "html"), true);
    assert.equal(shows(), false, "snippet");
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    host.openVisual(/** @type {any} */ ({ full: path.join(ws, "index.html"), shown: "index.html", source: () => page, open() {}, reload() {}, receive() {}, dispose() {} }));
    assert.equal(shows(), false, "Static Preview");
    assert.equal(host.selectable(), false);
    assert.deepEqual(await host.open(path.join(ws, "index.html"), { roots: [ws] }), { ok: true });
    assert.equal(shows(), true);
    host.close();
    assert.equal(shows(), false, "closed");
    // The editor title's button follows the key.
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    const button = pkg.contributes.menus["editor/title"].find((/** @type {any} */ m) => m.command === "solder.preview.selection");
    assert.match(button.when, /(?:^|&& )solder\.previewCanSelect(?: &&|$)/);
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("S3: the panel opens a file outside the workspace only when asked to, static and limited to its folder; chat paths stay refused", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "solder-s3p-"));
  const ws = path.join(tmp, "ws"), outside = path.join(tmp, "outside"), scratch = path.join(tmp, "scratch");
  for (const d of [ws, outside, scratch]) fs.mkdirSync(d, { recursive: true });
  const wsHtml = path.join(ws, "index.html"), extHtml = path.join(outside, "page.html");
  fs.writeFileSync(wsHtml, "<p>ws</p>");
  fs.writeFileSync(extHtml, "<p>out</p>");
  const state = { trusted: true, folders: [ws], panels: [], warnings: /** @type {any[]} */ ([]), infos: [], answer: undefined };
  const [{ SolderPanel }] = requireWith(stubPreviewVscode(state), ["../src/panel.js"]);
  /** @type {[string, any][]} */
  const calls = [];
  const fakePanel = Object.create(SolderPanel.prototype);
  let roots = [ws];
  fakePanel.chat = { id: "c1" };
  fakePanel.preview = { open: async (/** @type {string} */ p, /** @type {any} */ o) => { calls.push([p, o]); return { ok: true }; } };
  fakePanel.tools = {
    roots: () => roots, root: () => roots[0] || "",
    rootOf: (/** @type {string} */ p) => roots.find((r) => p.toLowerCase().startsWith(r.toLowerCase() + path.sep)) || "",
    scratchDir: scratch, scratchPath: () => scratch, scratchRoot: () => scratch,
    inScratch: (/** @type {string} */ p) => p.toLowerCase().startsWith(scratch.toLowerCase() + path.sep),
    shown: (/** @type {string} */ p) => path.basename(p),
  };
  fakePanel.shownChatPath = (/** @type {string} */ file) => {
    const full = path.resolve(ws, file);
    return { uri: { fsPath: full }, full, inside: full.toLowerCase().startsWith(ws.toLowerCase() + path.sep), scratch: false };
  };
  try {
    assert.deepEqual(await fakePanel.previewFileOutcome(extHtml), { ok: false, problem: "outside" });
    assert.equal(await fakePanel.openPreviewFile(extHtml), false);
    assert.equal(calls.length, 0, "nothing is opened without the user's yes");

    assert.deepEqual(await fakePanel.previewFileOutcome(extHtml, { outside: true }), { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], extHtml);
    assert.deepEqual(calls[0][1].roots, [outside], "only its own folder");
    assert.equal(calls[0][1].scripts, false, "static");
    assert.equal(calls[0][1].auto, false);

    // A workspace file opens as before, whatever `outside` says.
    assert.equal(await fakePanel.openPreviewFile(wsHtml), true);
    assert.equal(calls[1][1].scripts, undefined);
    assert.ok(calls[1][1].roots.includes(ws));

    // A window with no folder: everything outside the scratch area counts as outside.
    roots = [];
    assert.deepEqual(await fakePanel.previewFileOutcome(wsHtml), { ok: false, problem: "outside" });
    roots = [ws];

    // Paths from chat or the model never pass `outside`: still refused, with the workspace message.
    const before = calls.length;
    await fakePanel.onMessage({ type: "previewFile", path: extHtml });
    await fakePanel.pathAction("preview", extHtml, "page.html");
    assert.equal(calls.length, before);
    assert.equal(state.warnings.filter((w) => /only previews files inside the workspace or scratch/.test(w[0])).length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// The preview's scope check and resolve()'s refusal of links to a network share came from separate branches: here they
// meet with the real WorkspaceTools behind the panel, not a stand-in for shownChatPath.
test("A chat link to a page through a workspace link to a share isn't previewed, and the share isn't reached: resolve() refuses it first", { skip: process.platform !== "win32" }, async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "solder-preview-share-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ws = path.join(tmp, "ws"), elsewhere = path.join(tmp, "elsewhere");
  for (const d of [ws, elsewhere]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(ws, "index.html"), "<p>ws</p>");
  fs.writeFileSync(path.join(elsewhere, "page.html"), "<p>share</p>");
  const link = path.join(ws, "site");
  fs.symlinkSync(elsewhere, link, "junction");
  const state = { trusted: true, folders: [ws], panels: [], warnings: /** @type {any[]} */ ([]), infos: [], answer: undefined };
  const fakeVscode = { ...stubPreviewVscode(state), languages: { onDidChangeDiagnostics: () => ({ dispose() {} }), getDiagnostics: () => [] } };
  const [{ SolderPanel }, { WorkspaceTools }] = requireWith(fakeVscode, ["../src/panel.js", "../src/tools.js"]);
  const tools = new WorkspaceTools(/** @type {any} */ ({ globalStorageUri: { fsPath: path.join(tmp, "store") }, subscriptions: [] }));
  tools.roots = () => [ws];
  tools.referenceFolders = () => [];
  const panel = Object.create(SolderPanel.prototype);
  panel.chat = { id: "c1" };
  panel.tools = tools;
  panel.useChat = () => {};
  /** @type {[string, any][]} */
  const opened = [];
  panel.preview = { open: async (/** @type {string} */ p, /** @type {any} */ o) => { opened.push([p, o]); return { ok: true }; } };

  // The junction's own text names a share (one made to a mapped drive's share reads so): read on this PC, never followed.
  const readlink = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (/** @type {string} */ p, /** @type {any[]} */ ...rest) => p === link ? "\\\\server\\share\\site" : readlink(p, ...rest));
  const unc = (/** @type {any} */ p) => /^[\\/]{2}/.test(String(p));
  const lstat = fs.lstatSync, real = fs.realpathSync.native;
  /** Paths that would reach the share: a network path, or one through the link (which leads there). @type {string[]} */
  const reached = [];
  const through = (/** @type {any} */ p) => String(p).toLowerCase().startsWith(link.toLowerCase() + path.sep);
  t.mock.method(fs, "lstatSync", (/** @type {string} */ p, /** @type {any} */ o) => {
    if (unc(p) || through(p)) reached.push(String(p));
    return unc(p) ? undefined : lstat(p, o);
  });
  t.mock.method(fs.realpathSync, "native", (/** @type {string} */ p, /** @type {any[]} */ ...rest) => {
    if (unc(p) || through(p)) reached.push(String(p));
    return unc(p) ? p : real(p, ...rest);
  });

  await panel.onMessage({ type: "previewFile", path: "site/page.html" });
  await panel.pathAction("preview", "site/page.html", "site/page.html");
  assert.deepEqual(opened, [], "nothing is previewed");
  assert.deepEqual(reached, [], "nothing on the way to the share was looked at");
  assert.deepEqual(state.warnings.map((w) => w[0]), ["Solder: couldn't preview site/page.html.", "Solder: site/page.html isn't a path that can be used here."]);

  // The same chain previews a page that's really in the workspace, as before.
  await panel.onMessage({ type: "previewFile", path: "index.html" });
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], path.join(ws, "index.html"));
  assert.equal(opened[0][1].scripts, undefined, "not pinned static");
  assert.ok(opened[0][1].roots.includes(ws));
  assert.equal(state.warnings.length, 2);
});

test("S3: the Preview command asks before opening a file outside the workspace, and says why an open failed", async () => {
  const state = { trusted: true, folders: ["C:\\work"], panels: [], warnings: /** @type {any[]} */ ([]), infos: /** @type {any[]} */ ([]), answer: /** @type {string | undefined} */ (undefined) };
  const [extension] = requireWith(stubPreviewVscode(state), ["../src/extension.js"], { "./panel.js": { SolderPanel: class {}, KEY: "solder.apiKey" } });
  /** @type {any[]} */
  let outcomes = [];
  /** @type {any[]} */
  const calls = [];
  const panel = { previewFileOutcome: async (/** @type {string} */ full, /** @type {any} */ opts) => { calls.push([full, opts]); return outcomes.shift(); } };
  const uri = (/** @type {string} */ p) => ({ scheme: "file", fsPath: p });
  const reset = (/** @type {any[]} */ next, /** @type {string | undefined} */ answer) => {
    outcomes = next; calls.length = 0; state.warnings.length = 0; state.infos.length = 0; state.answer = answer;
  };

  reset([{ ok: true }], undefined);
  await extension.previewFromCommand(panel, uri("C:\\work\\a.html"));
  assert.deepEqual(calls.map((c) => c[1].outside), [undefined]);
  assert.equal(state.warnings.length, 0, "a workspace file opens without a question");

  reset([{ ok: false, problem: "outside" }], undefined);
  await extension.previewFromCommand(panel, uri("D:\\elsewhere\\page.html"));
  assert.equal(state.warnings.length, 1);
  const [question, options, ...buttons] = state.warnings[0];
  assert.match(question, /page\.html/);
  assert.equal(options.modal, true, "asked with a modal");
  assert.match(options.detail, /scripts/i);
  assert.deepEqual(buttons, ["Preview"]);
  assert.equal(calls.length, 1, "cancelled: nothing more is opened");

  reset([{ ok: false, problem: "outside" }, { ok: true }], "Preview");
  await extension.previewFromCommand(panel, uri("D:\\elsewhere\\page.html"));
  assert.deepEqual(calls.map((c) => c[1].outside), [undefined, true], "opened outside only after the yes");
  assert.equal(state.warnings.length, 1, "no failure message after it opened");

  for (const [problem, text] of [["tooLarge", /page\.html.*larger than 5 MB/], ["unreadable", /couldn't read page\.html/], ["outside", /couldn't preview page\.html/]]) {
    reset([{ ok: false, problem: "outside" }, { ok: false, problem }], "Preview");
    await extension.previewFromCommand(panel, uri("D:\\elsewhere\\page.html"));
    assert.match(state.warnings.at(-1)[0], text, problem);
    reset([{ ok: false, problem }], undefined);
    if (problem === "outside") continue;
    await extension.previewFromCommand(panel, uri("C:\\work\\page.html"));
    assert.equal(state.warnings.length, 1);
    assert.match(state.warnings[0][0], text, problem + " inside the workspace");
    assert.doesNotMatch(state.warnings[0][0], /workspace or scratch/, "not the workspace message");
  }

  reset([{ ok: false, problem: "superseded" }], undefined);
  await extension.previewFromCommand(panel, uri("C:\\work\\a.html"));
  assert.equal(state.warnings.length, 0, "a newer preview took its place: nothing to say");

  reset([], undefined);
  await extension.previewFromCommand(panel, uri("C:\\work\\notes.txt"));
  assert.equal(calls.length, 0);
  assert.match(state.infos[0][0], /supports \.html/);
  await extension.previewFromCommand(panel, undefined);
  assert.match(state.infos[1][0], /Open an HTML/);
});
