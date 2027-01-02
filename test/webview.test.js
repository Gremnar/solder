// @ts-check
"use strict";
/**
 * The panel's Markdown renderer (media/panel.js), under plain node: the script runs in a vm with a stand-in DOM (every
 * element is a permissive proxy), and exposes `markdown` on `window.__solder` as the browser harness does. What's
 * checked is what reaches innerHTML from a model's answer: escaped, with nothing a reply can say turning into markup.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

/** An element that takes anything: properties are more of the same, methods do nothing. */
function element() {
  const bag = { classList: { toggle() {}, add() {}, remove() {}, contains() { return true; } }, style: {}, dataset: {}, value: "", children: [] };
  return new Proxy(bag, {
    get(target, key) {
      if (key in target) return target[/** @type {string} */ (key)];
      if (key === Symbol.iterator) return function* () {};
      return (/** @type {any} */ target)[/** @type {string} */ (key)] = (...args) => (typeof args[0] === "string" && key === "querySelectorAll" ? [] : element());
    },
    set(target, key, value) { (/** @type {any} */ target)[/** @type {string} */ (key)] = value; return true; },
  });
}

/** media/panel.js loaded once: what it exposes for tests (its markdown function, and the paste rule). @returns {any} */
function loadPanel() {
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  const sandbox = /** @type {any} */ ({ document: element(), setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, console, performance: { now: () => 0 } });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.matchMedia = () => ({ matches: true });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  return sandbox.__solder;
}

const panel = loadPanel();
const markdown = panel.markdown;

test("a reply's text is escaped before any Markdown: tags, attributes and quotes in it can't become markup", () => {
  const html = markdown('<img src=x onerror=alert(1)> **b<i>old</i>** `a"b` [x](https://h/?a="b)');
  assert.doesNotMatch(html, /<img|<i>|<\/i>/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<code>a&quot;b<\/code>/);
  assert.match(html, /<a href="https:\/\/h\/\?a=&quot;b" title="https:\/\/h\/\?a=&quot;b">x<\/a>/);
});

test("unsafe URI schemes never become clickable links; valid paths and file:// links become safe path links", () => {
  const html = markdown(
    "[run](javascript:alert(1)) [cmd](command:workbench.action.terminal.new) [vs](vscode://file/C:/win.ini) "
    + "[data](data:text/html,hi) [file](src/app.js:12) [range](src/app.js:12-20) [base](app.js:12-20) [cols](app.js:12:4-20:8) "
    + "[Open state.txt](file:///C:/Users/alice/My%20Folder/state.txt#L12-L20) "
    + "[Spaced](<file:///C:/Users/alice/My Folder/state.txt>) "
    + "and `file:///C:/Users/alice/state.txt:12:3` and `src/app.js:12:3` and `src/app.js:12-20` and `app.js:12:4-20:8` and `src/app.js#L12`."
  );
  assert.doesNotMatch(html, /href="(?:javascript|command|vscode|data):/i);
  assert.doesNotMatch(html, /data-path="(?:javascript|command|vscode|data):/i);
  assert.match(html, /^<p>run cmd vs data /);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app\.js:12"><code class="path">file<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app\.js:12-20"><code class="path">range<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="app\.js:12-20"><code class="path">base<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="app\.js:12:4-20:8"><code class="path">cols<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="file:\/\/\/C:\/Users\/alice\/My%20Folder\/state\.txt#L12-L20"><code class="path">Open state\.txt<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="file:\/\/\/C:\/Users\/alice\/My Folder\/state\.txt"><code class="path">Spaced<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="file:\/\/\/C:\/Users\/alice\/state\.txt:12:3"><code class="path">file:\/\/\/C:\/Users\/alice\/state\.txt:12:3<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app\.js:12:3"><code class="path">src\/app\.js:12:3<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app\.js:12-20"><code class="path">src\/app\.js:12-20<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="app\.js:12:4-20:8"><code class="path">app\.js:12:4-20:8<\/code><\/a>/);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app\.js#L12"><code class="path">src\/app\.js#L12<\/code><\/a>/);

  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/state.txt#L12-L20") }, {
    path: "file:///C:/Users/alice/state.txt", line: 12, column: undefined, endLine: 20, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/state.txt:12:3") }, {
    path: "file:///C:/Users/alice/state.txt", line: 12, column: 3, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("src/app.js:12-20") }, {
    path: "src/app.js", line: 12, column: undefined, endLine: 20, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("app.js:12:4-20:8") }, {
    path: "app.js", line: 12, column: 4, endLine: 20, endColumn: 8,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/app.js?v=1:12") }, {
    path: "file:///C:/Users/alice/app.js", line: undefined, column: undefined, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/app.js?time=12:15:4") }, {
    path: "file:///C:/Users/alice/app.js", line: undefined, column: undefined, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/app.js:12:4?v=1") }, {
    path: "file:///C:/Users/alice/app.js", line: 12, column: 4, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/app.js?v=1#L12C4") }, {
    path: "file:///C:/Users/alice/app.js", line: 12, column: 4, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("file:///C:/Users/alice/README.md#overview") }, {
    path: "file:///C:/Users/alice/README.md", line: undefined, column: undefined, endLine: undefined, endColumn: undefined,
  });
  assert.deepEqual({ ...panel.splitPathRef("docs/c#/notes.md") }, {
    path: "docs/c#/notes.md", line: undefined, column: undefined, endLine: undefined, endColumn: undefined,
  });

  // Left-click handler forwards raw file:// URIs to host (ignoring numeric query suffixes) and splits colon ranges on paths.
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {any[]} */ const posted = [];
  /** @type {((e: any) => void) | null} */ let onClick = null;
  const doc = element();
  doc.addEventListener = (/** @type {string} */ name, /** @type {any} */ fn) => { if (name === "click") onClick = fn; };
  const sb = /** @type {any} */ ({
    document: doc,
    acquireVsCodeApi: () => ({ postMessage: (/** @type {any} */ m) => posted.push(m), getState: () => null, setState() {} }),
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, console, performance: { now: () => 0 },
  });
  sb.window = sb;
  sb.window.addEventListener = () => {};
  sb.window.matchMedia = () => ({ matches: true });
  sb.window.innerHeight = 800;
  vm.runInNewContext(source, sb, { filename: "panel.js" });
  assert.ok(onClick);
  const clickPath = (/** @type {string} */ p) => {
    posted.length = 0;
    const link = { dataset: { path: p }, matches: () => false };
    /** @type {any} */ (onClick)({ target: { closest: (/** @type {string} */ sel) => sel.includes("[data-path]") ? link : null }, preventDefault() {} });
    const msg = posted.find((m) => m.type === "openFile");
    return msg ? { ...msg } : undefined;
  };
  assert.deepEqual(clickPath("file:///C:/Users/alice/app.js?v=1:12"), { type: "openFile", path: "file:///C:/Users/alice/app.js?v=1:12" });
  assert.deepEqual(clickPath("file:///C:/Users/alice/app.js?time=12:15:4"), { type: "openFile", path: "file:///C:/Users/alice/app.js?time=12:15:4" });
  assert.deepEqual(clickPath("src/app.js:12-20"), { type: "openFile", path: "src/app.js", line: 12, column: undefined, endLine: 20, endColumn: undefined });
  assert.deepEqual(clickPath("app.js:12:4-20:8"), { type: "openFile", path: "app.js", line: 12, column: 4, endLine: 20, endColumn: 8 });
});

test("NUL characters in a reply don't break the renderer (they look like the inline-code placeholders)", () => {
  // A model (or a file it quotes) can send \u0000: with digits around, it read as a placeholder for a code span that
  // didn't exist, and the whole panel stopped drawing on a TypeError. Now it renders, and real code spans still do.
  const html = markdown("a `real` span, then \u00001\u0000 end");
  assert.match(html, /<code>real<\/code>/);
  assert.match(html, /then \u00001\u0000 end/);
  assert.doesNotThrow(() => markdown("\u00007\u0000"));
  assert.doesNotThrow(() => markdown("`a`\u00001\u0000"));
});

test("a link's address keeps its underscores and stars: only its label is formatted", () => {
  const html = markdown("See [the **docs**](https://example.com/some_page_name/a*b*c) and _this_.");
  assert.match(html, /href="https:\/\/example\.com\/some_page_name\/a\*b\*c"/);
  assert.match(html, />the <strong>docs<\/strong><\/a>/);
  assert.match(html, /<em>this<\/em>/);
  assert.doesNotThrow(() => markdown("stray \u00013\u0001 marker"));
});

test("a shell's code block gets Paste in terminal beside Copy; other code doesn't", () => {
  const T = "```";
  const shell = markdown(T + "powershell\nGet-ChildItem\n" + T);
  assert.match(shell, /<pre class="shell"><div class="code-acts"><button class="paste"[^>]*>Paste in terminal<\/button><button class="save"[^>]*>Save<\/button><button class="copy">Copy<\/button><\/div>/);
  for (const lang of ["bash", "PS1", "cmd", "console"]) assert.match(markdown(T + lang + "\nx\n" + T), /class="paste"/, lang);
  assert.doesNotMatch(markdown(T + "js\nlet a = 1;\n" + T), /class="paste"/);
  assert.doesNotMatch(markdown(T + "\nplain\n" + T), /class="paste"/, "no language: no guess");
});

test("a paste of more than 40 lines, or 4,000 characters, goes as a chip; a shorter one into the box", () => {
  const { pasteAsChip } = panel;
  assert.equal(pasteAsChip("one line"), false);
  assert.equal(pasteAsChip(Array.from({ length: 40 }, (_, i) => "line " + i).join("\n")), false, "40 lines still fit the box");
  assert.equal(pasteAsChip(Array.from({ length: 41 }, (_, i) => "line " + i).join("\n")), true);
  assert.equal(pasteAsChip("x".repeat(4001)), true, "one very long line too");
});

test("a project's own text (its name, folder, rules, skills, chats) is escaped on the Projects screen: someone else's project can't put markup in the panel", () => {
  const bad = '"><img src=x onerror=alert(1)>';
  const chats = [{ id: bad, title: bad, updated: 0 }];
  const list = panel.projectsHtml({ projects: [{ path: bad, name: bad, missing: false, here: true, chats }, { path: "gone" + bad, name: bad, missing: true, here: false, chats: [] }],
    other: chats, found: [{ path: bad, name: bad }], page: null, skillForm: false, notice: bad, noticeKind: bad, current: "" });
  const page = panel.projectsHtml({ projects: [], other: [], found: [], skillForm: true, notice: bad, noticeKind: "bad", current: "",
    page: { path: bad, name: bad, here: true, ruleName: bad, skillsLocked: false, chats,
      rules: [{ name: bad, text: bad + "\n\n<script>alert(1)</script>", cut: true }],
      skills: [{ name: bad, when: bad, text: bad, cut: false, problem: "" }, { name: "b", when: "", text: "", cut: false, problem: bad }] } });
  const none = panel.projectsHtml({ projects: [], other: [], found: [], skillForm: false, notice: "", noticeKind: "", current: "",
    page: { path: bad, name: bad, here: true, ruleName: bad, skillsLocked: false, chats: [], rules: [], skills: [] } });
  for (const html of [list, page, none]) {
    assert.doesNotMatch(html, /<img|<script/);
    assert.doesNotMatch(html, /="[^"]*"><img/, "no attribute is closed early");
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  }
  assert.match(list, /Use it…/);
  assert.match(page, /Only its first 40,000 characters are used/);
});

test("the Projects screen with no projects yet says what one is, offers New project, and still lists the other chats", () => {
  const html = panel.projectsHtml({ projects: [], other: [], found: [], page: null, skillForm: false, notice: "", noticeKind: "", current: "" });
  assert.match(html, /New project…/);
  assert.match(html, /A project is a folder you work in/);
  assert.match(html, /Other chats/);
});

test("deep quote marks don't break the renderer: quotes nest a few deep, the rest is text", () => {
  assert.doesNotThrow(() => markdown(">".repeat(10_000) + " deep"));
  const html = markdown("> > quoted twice\n\nplain");
  assert.match(html, /<blockquote><blockquote><p>quoted twice<\/p><\/blockquote><\/blockquote>/);
  const deep = markdown("> ".repeat(12) + "x");
  assert.equal((deep.match(/<blockquote>/g) || []).length, 8, "eight deep at most");
  assert.match(deep, /&gt; &gt; &gt; &gt; x/, "the marks past that are shown as they are");
});

test("a code block ends only at a line of its own marks alone: a fence line inside it is still code", () => {
  const html = markdown(["```bash", "cat > note.md <<'EOF'", "```js", "const a = 1;", "EOF", "```", "after"].join("\n"));
  const code = /<code>([\s\S]*?)<\/code>/.exec(html)?.[1] ?? "";
  assert.match(code, /```js\nconst a = 1;\nEOF$/, "all of it is in the block, so Copy takes all of it");
  assert.match(html, /<p>after<\/p>/);
  assert.match(markdown("~~~\na\n~~~~\nb"), /<code>a<\/code><\/pre><p>b<\/p>/, "more marks than opened it closes it too");
  assert.match(markdown("````\n```\ninner\n```\n````"), /<code>```\ninner\n```<\/code>/, "fewer marks don't");
});

test("words appear at a reading pace, but the screen is never far behind: a backlog drains in seconds, and at once when the reply is done", () => {
  const take = panel.revealTake;
  const TICK = 30;
  /** How long a backlog takes to appear, in ms, when nothing more arrives. */
  const drain = (/** @type {number} */ length, /** @type {boolean} */ pending) => {
    let ticks = 0;
    while (length > 0 && ticks < 100_000) { length -= Math.min(length, take(length, pending, false)); ticks++; }
    return ticks * TICK;
  };
  assert.equal(take(200, false, false), 1, "a little waiting: one word at a time");
  assert.equal(take(600, false, false), 18, "a modest backlog: the pace it always had");
  // 21,000 characters at once (a long answer, or code): it took 35 seconds to appear. Now it's within reach of the
  // stream in a few seconds, and the last 360 characters keep the reading pace.
  let left = 21_000;
  let ticks = 0;
  while (left > 900) { left -= take(left, false, false); ticks++; }
  assert.ok(ticks * TICK <= 3500, `caught up in ${ticks * TICK} ms`);
  // The reply has finished (its buttons are waiting to be shown): what's left appears in well under a second.
  assert.ok(drain(21_000, true) <= 900, `a finished reply's backlog took ${drain(21_000, true)} ms`);
  assert.ok(drain(400, true) <= 330, `a short tail took ${drain(400, true)} ms`);
  assert.equal(take(5000, false, true), 5000, "with reduced motion, all of it at once");
});

test("an approval card's change: lines taken out and put in, with nothing in them turning into markup", () => {
  const html = panel.changeLines('if (a < b) {\n  x = "<b>";\n}', "if (a <= b) {\r\n  x = '&';\r\n}");
  assert.equal(html.split("\n").length, 6);
  assert.ok(html.startsWith('<span class="del">− if (a &lt; b) {</span>'));
  assert.ok(html.includes('<span class="del">−   x = &quot;&lt;b&gt;&quot;;</span>'));
  assert.ok(html.includes('<span class="add">+   x = &#39;&amp;&#39;;</span>') || html.includes("<span class=\"add\">+   x = '&amp;';</span>"));
  assert.ok(!/<b>|<script/i.test(html));
  assert.equal(panel.changeLines("", "new line"), '<span class="add">+ new line</span>', "nothing taken out: only what's put in");
  assert.equal(panel.changeLines("gone", ""), '<span class="del">− gone</span>');
});

test("a turn's working time reads as seconds, minutes and seconds, or hours and minutes", () => {
  assert.equal(panel.workedFor(2400), "2s");
  assert.equal(panel.workedFor(59_400), "59s");
  assert.equal(panel.workedFor(615_000), "10m 15s");
  assert.equal(panel.workedFor(3_840_000), "1h 4m");
});

test("code inside a link stays the link's own: plain code in its label, its backticks as text in its address", () => {
  const labelled = markdown("See [`src/panel.js`](https://example.com/docs) for more.");
  assert.equal((labelled.match(/<a /g) || []).length, 1, labelled);
  assert.match(labelled, /<a href="https:\/\/example\.com\/docs"[^>]*><code>src\/panel\.js<\/code><\/a>/);
  const addressed = markdown("[click](https://example.com/`a/b`)");
  assert.equal((addressed.match(/<a /g) || []).length, 1, addressed);
  assert.doesNotMatch(addressed, /href="[^"]*</, addressed);
  const pathLink = markdown("[`app.js`](src/app.js)");
  assert.equal((pathLink.match(/<a /g) || []).length, 1, pathLink);
  assert.match(pathLink, /data-path="src\/app\.js"><code class="path">app\.js<\/code><\/a>/);
  // A code span outside any link still becomes a file link, as before.
  assert.match(markdown("Open `src/app.js` now."), /class="path-link" data-path="src\/app\.js"/);
});

test("modelMenuHtml groups Tool and Assist models when both lanes exist, omits headers for a single lane, and escapes text", () => {
  const mixed = panel.modelMenuHtml([
    { id: "model-a-tools", name: "Model A", assist: false },
    { id: "model-a", name: 'Model <A>', assist: true },
  ], "model-a-tools", "model-a-tools");
  assert.match(mixed, /<div class="group" role="presentation">Tool models<\/div>/);
  assert.match(mixed, /<div class="group" role="presentation">Assist models · free \(depends on gateway\)<\/div>/);
  assert.doesNotMatch(mixed, /<A>/);
  assert.match(mixed, /Model &lt;A&gt;/);
  const toolOnly = panel.modelMenuHtml([{ id: "model-a", name: "Model A", assist: false }], "model-a", "model-a");
  assert.doesNotMatch(toolOnly, /class="group"/);
  assert.match(panel.modelMenuHtml([], "", ""), /No models listed/);
});

test("footerHtml shows 'in context' only on the active lane after switching between Tool and Assist", () => {
  const baseChat = { tokens: 41_000, context: 13_000, freeTokens: 18_000, assistContext: 14_000, compactAt: 100_000 };
  const onTool = panel.footerHtml({ assist: false, chat: baseChat, credits: null }).html;
  assert.match(onTool, /41k spent · 13k in context/);
  assert.match(onTool, /18k assist</);
  assert.equal((onTool.match(/in context/g) || []).length, 1);

  const onAssist = panel.footerHtml({ assist: true, chat: baseChat, credits: null }).html;
  assert.match(onAssist, /41k spent</);
  assert.match(onAssist, /18k assist · 14k in context/);
  assert.equal((onAssist.match(/in context/g) || []).length, 1);

  const withCache = panel.footerHtml({ assist: false, chat: { ...baseChat, cachedPct: 87, cachedTokens: 32_000, cacheSaved: 24_000 }, credits: null }).html;
  assert.match(withCache, /41k spent · 87% cached · 13k in context/);
  assert.match(withCache, /~24,000 saved/);
  const assistWithCache = panel.footerHtml({ assist: true, chat: { ...baseChat, cachedPct: 87, cachedTokens: 32_000, cacheSaved: 24_000 }, credits: null }).html;
  assert.doesNotMatch(assistWithCache, /87% cached/);
});

test("Preview chips describe single-turn sharing and inline-only selection limits", () => {
  const image = { id: "view", label: "Static Preview", image: true, tokens: 1100 };
  const preview = panel.attachmentChipHtml({ ...image, visual: true }, {});
  assert.match(preview, /full image for this turn only/);
  assert.doesNotMatch(preview, /low detail|later|NaN/);
  assert.match(panel.attachmentChipHtml({ ...image, later: 90 }, {}), /sent at low detail/);
  const selection = panel.attachmentChipHtml({ id: "part", label: "Selection", visual: true, overLimit: true }, {});
  assert.match(selection, /over limit/);
  assert.match(selection, /Remove a large attachment/);
  assert.doesNotMatch(selection, /by path|Goes with your next message/);
});

test("composerBarHtml places working folder on the left and Fix/Explain actions on the right (keeping attachmentChipHtml focused on attachments)", () => {
  const errChip = { id: "t1", label: "Terminal · get-datee · exit 1 · 6 lines", terminal: true, failed: true, peek: "Command: get-datee", tokens: 90, byPath: false };
  // Attachment chip itself no longer duplicates Fix/Explain inline.
  const chipHtml = panel.attachmentChipHtml(errChip, { assist: false, busy: false, readOnly: false });
  assert.match(chipHtml, /class="chip on attached terminal terminal-err"/);
  assert.doesNotMatch(chipHtml, /data-term-act=/, "Fix/Explain live in the composer bar above, not inline in #chips");

  // Composer bar renders folder on the left and Fix + Explain on the right.
  const writable = panel.composerBarHtml({ workspace: true, workspaceName: "Solder", folder: "", attachments: [errChip], busy: false, readOnly: false });
  assert.match(writable, /class="cbar-folder"[^>]*>[\s\S]*>Solder</);
  assert.doesNotMatch(writable, /data-action="clearFolder"/);
  assert.match(writable, /data-term-act="fix" data-term-id="t1"[^>]*>Fix</);
  assert.match(writable, /data-term-act="explain" data-term-id="t1"[^>]*>Explain</);

  // Subfolder override shows clear button; read-only hides Fix while keeping Explain.
  const readOnlySub = panel.composerBarHtml({ workspace: true, workspaceName: "Solder", folder: "src/tools", attachments: [errChip], busy: false, readOnly: true });
  assert.match(readOnlySub, /data-action="clearFolder"/);
  assert.doesNotMatch(readOnlySub, /data-term-act="fix"/, "Fix button hidden in read-only mode");
  assert.match(readOnlySub, /data-term-act="explain"[^>]*>Explain</);

  // Busy hides terminal action buttons while keeping the working folder bar.
  const busyBar = panel.composerBarHtml({ workspace: true, workspaceName: "Solder", folder: "", attachments: [errChip], busy: true, readOnly: false });
  assert.match(busyBar, /class="cbar-folder"/);
  assert.doesNotMatch(busyBar, /data-term-act=/, "action buttons hidden while busy");

  // Passing terminal chip omits Fix/Explain; empty workspace + no failed chip returns empty string.
  const okChip = { ...errChip, id: "t2", label: "Terminal · npm test · ok · 4 lines", failed: false };
  assert.doesNotMatch(panel.composerBarHtml({ workspace: true, workspaceName: "Solder", folder: "", attachments: [okChip], busy: false, readOnly: false }), /data-term-act=/);
  assert.equal(panel.composerBarHtml({ workspace: false, folder: "", attachments: [], busy: false, readOnly: false }), "");
});

test("itemHtml renders an expandable compaction divider with escaped Markdown summary, and a plain note otherwise", () => {
  const compact = panel.itemHtml({ kind: "note", key: "n4", text: "Older messages were summarised here to save tokens.", summary: "Kept `src/app.js` and <script>x</script>." });
  assert.match(compact, /^<details class="note-fold"/);
  assert.match(compact, /<summary class="note"[^>]*><span class="note-label">Older messages were summarised here to save tokens\.<\/span>/);
  assert.match(compact, /<code class="path">src\/app\.js<\/code>/);
  assert.doesNotMatch(compact, /<script>/);
  const receipt = panel.itemHtml({ kind: "user", index: 0, chips: [], text: "Question", brainRecall: { pages: [{ id: "abc", title: "Build Rules", scope: "global", reason: "Keyword match", excerpt: "Use node --test." }] } });
  assert.match(receipt, /<details class="brain-recall"><summary>Recalled 1 Brain page<\/summary>/);
  assert.match(receipt, /data-open-brain="abc"[^>]*>Build Rules<\/button>/);
  // Reloaded/forked chats have no transient excerpt field; itemHtml must render title & metadata without crashing.
  const reloadedReceipt = panel.itemHtml({ kind: "user", index: 0, chips: [], text: "Question", brainRecall: { pages: [{ id: "abc", title: "Build Rules", scope: "global", reason: "Keyword match" }] } });
  assert.match(reloadedReceipt, /data-open-brain="abc"[^>]*>Build Rules<\/button>/);
  assert.doesNotMatch(reloadedReceipt, /brain-recall-excerpt/);
  const plain = panel.itemHtml({ kind: "note", key: "fork", text: "A copy of \"chat\"." });
  assert.match(plain, /^<div class="note"/);
});

function panelSession() {
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {Map<string, any>} */
  const elements = new Map();
  const makeEl = () => {
    const classes = new Set();
    const bag = {
      textContent: "", innerHTML: "", value: "", disabled: false, title: "", children: [], style: { setProperty() {} }, dataset: {},
      classList: {
        toggle(/** @type {string} */ c, /** @type {boolean} */ force) { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c); },
        add(/** @type {string} */ c) { classes.add(c); },
        remove(/** @type {string} */ c) { classes.delete(c); },
        contains(/** @type {string} */ c) { return classes.has(c); },
      },
      setAttribute() {}, removeAttribute() {}, focus() {}, addEventListener() {},
      querySelectorAll: () => [], querySelector: () => null, closest: () => null, contains: () => false,
    };
    return new Proxy(bag, {
      get(target, key) {
        if (key in target) return target[/** @type {string} */ (key)];
        if (key === Symbol.iterator) return function* () {};
        return (/** @type {any} */ target)[/** @type {string} */ (key)] = () => makeEl();
      },
    });
  };
  const doc = Object.assign(makeEl(), { activeElement: /** @type {any} */ (null) });
  doc.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, makeEl());
    return elements.get(id);
  };
  doc.body = makeEl();
  doc.createTreeWalker = () => ({ nextNode: () => false });
  /** @type {{onMessage?:(e:any)=>void}} */
  const listeners = {};
  let nextTimer = 1;
  /** @type {Set<number>} */
  const revealTimers = new Set();
  /** @type {any[]} */
  const posted = [];
  let clickSend = () => {};
  let clickDocument = (/** @type {any} */ _e) => {};
  doc.addEventListener = (/** @type {string} */ name, /** @type {any} */ fn) => { if (name === "click") clickDocument = fn; };
  let savedDraft = /** @type {any} */ ({});
  doc.getElementById("send").addEventListener = (/** @type {string} */ type, /** @type {()=>void} */ fn) => { if (type === "click") clickSend = fn; };
  const sandbox = /** @type {any} */ ({
    acquireVsCodeApi: () => ({ getState: () => savedDraft, setState(/** @type {any} */ value) { savedDraft = value; },
      postMessage(/** @type {any} */ message) { posted.push(message); } }),
    document: doc,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0,
    setTimeout: (/** @type {any} */ _fn, /** @type {number} */ ms) => { const id = nextTimer++; if (ms === 30) revealTimers.add(id); return id; },
    clearTimeout: (/** @type {number} */ id) => { revealTimers.delete(id); },
    console,
    performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ name, /** @type {(e: any) => void} */ fn) => { if (name === "message") listeners.onMessage = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  assert.ok(listeners.onMessage, "registered message listener");
  // A simulated webview reload installs a new handler. Dispatch to the current one.
  const onMessage = (/** @type {any} */ e) => {
    assert.ok(listeners.onMessage);
    listeners.onMessage(e);
  };
  const baseState = (/** @type {any} */ extra = {}) => ({
    type: "state",
    chat: { id: "c1", title: "Test", items: [], tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000 },
    chats: [], projectList: [], starters: [], attachments: [], steers: [],
    models: [{ id: "model-a", name: "Long Model Name", assist: true }, { id: "model-a-tools", name: "Long Model Name", assist: false }],
    model: "model-a", defaultModel: "model-a-tools", assist: true, effort: "low", locks: {},
    busy: true, status: "", live: "", approvals: [], error: null, ...extra,
  });
  return { elements, makeEl, posted, doc, sandbox, source, revealTimers, baseState, onMessage,
    clickDocument: (/** @type {any} */ e) => clickDocument(e), clickSend: () => clickSend(), get savedDraft() { return savedDraft; } };
}

test("Docs settings keep the model test and usage independent of document indexing", () => {
  const { onMessage, baseState, elements, makeEl, clickDocument, posted } = panelSession();
  const render = (/** @type {number} */ folders, free = false, locked = false, hybrid = false) => {
    const docs = folders ? [{ path: "docs", about: "" }] : [];
    onMessage({ data: baseState({ busy: false, settings: {
      tab: "docs", endpoint: "http://localhost/", docs, docsSearch: hybrid ? "hybrid" : "keyword",
      docsStatus: { available: true, folders, indexed: folders, embedUsage: { today: 444, budget: 444, free },
        meaning: hybrid ? { passages: 2, embedded: 2 } : null },
      embeddingModel: "embed-a", canTestEmbedding: true, locked: { embedBudget: locked }, embedBudget: 444, embedRate: 1000,
      models: [], model: "", kinds: [], skills: [], skillsFolders: [], skillsHome: "", instructionFiles: "", rules: "", modelFilter: "", toolModels: "", assistSessionBlock: "",
    } }) });
    return elements.get("transcript").innerHTML;
  };
  for (const n of [0, 1]) {
    const html = render(n);
    assert.match(html, /444 of 444 embedding tokens/);
    assert.doesNotMatch(html, /data-sact="(?:start|stop)Embedding"/);
    for (const sact of ["testEmbedding", "raiseEmbedBudget"]) {
      assert.ok(html.includes('data-sact="' + sact + '"'));
      const target = /** @type {any} */ (Object.assign(makeEl(), { dataset: { sact }, hasAttribute: () => false }));
      target.closest = (/** @type {string} */ selector) => selector.split(",").includes("[data-sact]") ? target : null;
      clickDocument({ target });
      assert.equal(posted.at(-1).type, "settingsScreen");
      assert.equal(posted.at(-1).action, sact);
    }
  }
  assert.doesNotMatch(render(0, true), /raiseEmbedBudget|444 of 444/);
  assert.doesNotMatch(render(0, false, true), /raiseEmbedBudget/);
  assert.match(render(1, false, false, true), /data-sact="stopEmbedding"/);
});

test("model button keeps Assist in a separate non-truncating tag, and urgent approvals/errors flush word fade-in immediately", () => {
  const session = panelSession();
  const { elements, makeEl, posted, doc, sandbox, source, revealTimers, baseState, onMessage, clickDocument, clickSend } = session;
  const baseUser = { kind: "user", key: "u1", text: "Inspect", chips: [] };
  onMessage({ data: baseState({ chat: { id: "c1", title: "Test", itemsKey: "u1-start", items: [baseUser] } }) });
  assert.equal(elements.get("model-name").textContent, "Long Model Name");
  assert.equal(elements.get("model-tag").textContent, "Assist");
  assert.equal(elements.get("model-tag").classList.contains("hidden"), false);

  // Start streaming fade-in (reveal.timer becomes active).
  onMessage({ data: { type: "live", text: "Working on your request right now." } });
  assert.ok(revealTimers.size > 0, "fade-in timer is running");

  // Non-urgent state update with the SAME user key and no trailing step stays deferred while reveal.timer is active.
  onMessage({ data: baseState({
    assist: false, model: "model-a-tools", busy: true, live: "",
    chat: { id: "c1", title: "Test", itemsKey: "u1-answer-only", items: [baseUser, { kind: "answer", key: "a1", text: "Working on your request right now." }] },
  }) });
  assert.equal(elements.get("model-tag").textContent, "Assist", "non-urgent same-user state without trailing step stays deferred behind fade-in");
  assert.ok(revealTimers.size > 0, "fade-in timer remains active without trailing step");

  // Same user key ("u1") + busy non-finishing + live empty + trailing step isolates the live-step reveal flush.
  onMessage({ data: baseState({
    busy: true, live: "",
    chat: { id: "c1", title: "Test", itemsKey: "assist-steps", items: [
      baseUser,
      { kind: "answer", key: "a1", text: "Inspecting project files." },
      { kind: "step", id: "s1", label: "find_files *.js", running: true, pending: true },
      { kind: "step", id: "s2", label: "read_file a.js", summary: "Read a.js · 2 lines", pending: false },
    ] },
  }) });
  assert.equal(revealTimers.size, 0, "fade-in timer flushed immediately when live tool steps arrive with same user key");

  // Restart streaming fade-in and verify urgent approval card flushes it immediately.
  onMessage({ data: { type: "live", text: "Checking one more detail now." } });
  assert.ok(revealTimers.size > 0, "fade-in timer restarted");
  onMessage({ data: baseState({ assist: false, model: "model-a-tools", approvals: [{ id: "a1", label: "Edit app.js", reason: "Change", diff: false }] }) });
  assert.equal(revealTimers.size, 0, "fade-in timer flushed on approval");
  assert.equal(elements.get("model-tag").textContent, "", "urgent state applied immediately");
  assert.equal(elements.get("model-tag").classList.contains("hidden"), true);

  // Exercise the actual document selector as well as the IPC handlers. Forget must be reachable.
  onMessage({ data: baseState({ testGrants: 1, approvals: [{ id: "t1", label: "Workspace tests", command: "node <test>",
    reason: "Ask", cwd: "one & two", chatId: "c1" }] }) });
  const box = elements.get("approvals").innerHTML;
  assert.match(box, /data-forget-tests="c1"/);
  assert.match(box, /data-repeat-test>/);
  assert.match(box, /data-test-note/);
  assert.doesNotMatch(box, /data-repeat-test checked|<test>/);
  assert.match(box, /node &lt;test&gt;/);
  assert.match(box, /one &amp; two/);
  for (const [data, value, selector] of [["forgetTests", "c1", "[data-forget-tests]"], ["decide", "allow", "[data-decide]"]]) {
    const target = /** @type {any} */ (makeEl());
    target.dataset = { [data]: value };
    target.closest = (/** @type {string} */ s) => s.split(",").includes(selector) ? target
      : s === ".approval" ? { dataset: { id: "t1", chat: "c1", kind: "tests" }, querySelector: (/** @type {string} */ q) => q.includes("repeat") ? { checked: true } : { value: "" } } : null;
    clickDocument({ target });
    assert.equal(posted.at(-1).type, data);
    assert.equal(posted.at(-1).chatId, "c1");
    if (data === "decide") {
      assert.equal(posted.at(-1).id, "t1");
      assert.equal(posted.at(-1).remember, true);
      assert.equal(posted.at(-1).note, "");
    }
  }
  // Drive the rendered run_tests card through the click handler for Run tests (remember on/off) and Decline with trimmed note.
  for (const tc of [
    { decision: "allow", remember: true, rawNote: "  check slow cases  ", wantNote: "check slow cases" },
    { decision: "allow", remember: false, rawNote: "run smoke only", wantNote: "run smoke only" },
    { decision: "decline", remember: false, rawNote: "  skip until build passes  ", wantNote: "skip until build passes" },
    { decision: "decline", remember: true, rawNote: "   ", wantNote: "" },
  ]) {
    const target = /** @type {any} */ (makeEl());
    target.dataset = { decide: tc.decision };
    const card = {
      dataset: { id: "t1", chat: "c1", kind: "tests" },
      querySelector: (/** @type {string} */ s) => s.includes("repeat") ? { checked: tc.remember }
        : s.includes("input[type='text']") ? { value: tc.rawNote } : null,
    };
    target.closest = (/** @type {string} */ s) => s.split(",").includes("[data-decide]") ? target : s === ".approval" ? card : null;
    clickDocument({ target });
    assert.deepEqual({ ...posted.at(-1) }, { type: "decide", id: "t1", chatId: "c1", decision: tc.decision, remember: tc.remember, note: tc.wantNote });
  }

  // A general command card: working folder, optional model explanation (plain text, omitted when absent),
  // scrollable command block, Remember checkbox, optional Decline reason, Copy button, and HTML escaping.
  onMessage({ data: baseState({ runGrants: 2, approvals: [
    { id: "r1", name: "run", label: "Run · npm test", command: "& 'C:\\Program Files\\nodejs\\npm.cmd' test <x>", reason: "Ask", cwd: "pkg & tools", chatId: "c1", repeatable: true },
    { id: "r2", name: "run", label: "Run Get-Date", command: "Get-Date", explanation: "Show your PC's **local** date & <script>alert(1)</script>.", reason: "Ask", cwd: "pkg", chatId: "c1", repeatable: true },
    { id: "r3", name: "run", label: "Run blank", command: "echo hi", explanation: "   \n\t ", reason: "Ask", cwd: "pkg", chatId: "c1", repeatable: true }] }) });
  const runBox = elements.get("approvals").innerHTML;
  assert.match(runBox, /2 commands allowed in this chat/);
  assert.match(runBox, /data-forget-runs="c1"/);
  assert.doesNotMatch(runBox, /data-forget-tests|data-repeat-test|<x>|<script>/);
  assert.equal(runBox.match(/data-repeat-run>/g)?.length, 3, "every run card offers Remember");
  assert.match(runBox, /data-repeat-run>Remember this command in this chat/);
  assert.equal(runBox.match(/data-run-note/g)?.length, 3, "every run card offers an optional decline reason input");
  assert.match(runBox, /<pre class="run-cmd"><code dir="ltr" data-test-command>.*npm\.cmd' test &lt;x&gt;/);
  assert.match(runBox, /pkg &amp; tools/);
  assert.match(runBox, /aria-describedby="ap-what-r1 ap-why-r1 ap-test-r1">Run</);
  assert.match(runBox, /aria-describedby="ap-what-r2 ap-why-r2 ap-says-r2 ap-test-r2">Run</);
  assert.equal(runBox.match(/class="model-says"/g)?.length, 1, "only non-empty explanation renders The model says");
  assert.match(runBox, /<div class="model-says" id="ap-says-r2"><strong>The model says:<\/strong> Show your PC's \*\*local\*\* date &amp; &lt;script&gt;alert\(1\)&lt;\/script&gt;\.<\/div>/);
  assert.doesNotMatch(runBox, /ap-says-r1|ap-says-r3/);
  assert.equal(runBox.match(/data-kind="run"/g)?.length, 3);
  assert.equal(runBox.match(/data-copy-test/g)?.length, 3);
  /** @param {any} dataset @param {string} selector @param {any} card */
  const click = (dataset, selector, card) => {
    const target = /** @type {any} */ (makeEl());
    target.dataset = dataset;
    target.closest = (/** @type {string} */ s) => s.split(",").includes(selector) ? target : s === ".approval" ? card : null;
    clickDocument({ target });
    return posted.at(-1);
  };
  assert.deepEqual({ ...click({ forgetRuns: "c1" }, "[data-forget-runs]", null) }, { type: "forgetRuns", chatId: "c1" });
  const declinedWithNote = click({ decide: "decline" }, "[data-decide]", {
    dataset: { id: "r2", chat: "c1", kind: "run" },
    querySelector: (/** @type {string} */ s) => s.includes("input[type='text']") ? { value: "use pytest -k auth" } : null,
  });
  assert.deepEqual({ ...declinedWithNote }, { type: "decide", id: "r2", chatId: "c1", decision: "decline", remember: false, note: "use pytest -k auth" });
  const unticked = click({ decide: "allow" }, "[data-decide]", { dataset: { id: "r1", chat: "c1", kind: "run" },
    querySelector: (/** @type {string} */ s) => s.includes("[data-repeat-run]") ? { checked: false } : null });
  assert.equal(unticked.remember, false);
  const allowedWithNote = click({ decide: "allow" }, "[data-decide]", {
    dataset: { id: "r2", chat: "c1", kind: "run" },
    querySelector: (/** @type {string} */ s) => s.includes("[data-repeat-run]") ? { checked: true }
      : s.includes("input[type='text']") ? { value: "My fruit is lychee." } : null,
  });
  assert.deepEqual({ ...allowedWithNote }, { type: "decide", id: "r2", chatId: "c1", decision: "allow", remember: true, note: "My fruit is lychee." });
  // Deliberate declines (including with attached note) never trigger the mid-turn "A step failed" flash.
  for (const summary of ["Command declined", "Run npm test · Command declined", "Run npm test · Command declined · with your note", "Tests declined", "Workspace tests · Tests declined", "Workspace tests · Tests declined · with your note"]) {
    assert.equal(sandbox.window.__solder.isRealStepFailure({ kind: "step", failed: true, pending: false, summary }), false, summary);
  }
  assert.equal(sandbox.window.__solder.isRealStepFailure({ kind: "step", failed: true, pending: false, summary: "Run npm test · Command · exit 1" }), true);
  // When a card is replaced, a second keypress on an old control must never approve a new command.
  const cards = elements.get("approvals"), composer = elements.get("input");
  const { contains, querySelector } = cards, focus = composer.focus;
  sandbox.CSS = { escape: String };
  let focused = "";
  cards.contains = () => true;
  cards.querySelector = (/** @type {string} */ selector) =>
    selector === ".allow" ? { focus: () => { focused = "run"; } } : null;
  composer.focus = () => { focused = "composer"; };
  for (const action of ["forgetRuns", "copyTest", "decline"]) {
    doc.activeElement = { tagName: "BUTTON", dataset: action === "decline" ? { decide: action } : { [action]: "" },
      closest: () => action === "forgetRuns" ? null : { dataset: { id: "old", kind: "run", chat: "c1" } } };
    focused = "";
    onMessage({ data: baseState({ approvals: [{ id: action, name: "run", chatId: "c1", command: "npm test", cwd: "new",
      label: "Run npm test", reason: "Ask" }] }) });
    assert.equal(focused, "composer", action);
  }
  // Refreshing an execution permission strip can rebuild the adjacent file approval too.
  doc.activeElement = { tagName: "BUTTON", dataset: { preview: "edit" },
    closest: () => ({ dataset: { id: "edit", chat: "c1" } }) };
  cards.querySelector = (/** @type {string} */ selector) =>
    selector.endsWith("[data-preview]") && selector.includes('data-id="edit"')
      ? { focus: () => { focused = "diff"; } } : null;
  onMessage({ data: baseState({ runGrants: 1, approvals: [{ id: "edit", name: "edit_file", chatId: "c1",
    label: "Edit", reason: "Ask", diff: true }] }) });
  assert.equal(focused, "diff");
  cards.querySelector = (/** @type {string} */ selector) =>
    selector.endsWith(".allow") ? { focus: () => { focused = "allow"; } } : null;
  onMessage({ data: baseState({ runGrants: 2, approvals: [{ id: "new-edit", name: "edit_file", chatId: "c1",
    label: "Another edit", reason: "Ask" }] }) });
  assert.equal(focused, "composer");
  doc.activeElement = null;
  Object.assign(cards, { contains, querySelector });
  composer.focus = focus;
  // Another chat on screen: none of this chat's cards or strips go with it.
  onMessage({ data: baseState({ chat: { ...baseState().chat, id: "c2" }, approvals: [], runGrants: 0, testGrants: 0 }) });
  assert.equal(elements.get("approvals").innerHTML, "");

  // Urgent state with an error also flushes an active fade-in immediately.
  onMessage({ data: { type: "live", text: "Partial reply before error." } });
  assert.ok(revealTimers.size > 0, "fade-in timer active again");
  onMessage({ data: baseState({ busy: false, error: { message: "Stopped.", resumable: true } }) });
  assert.equal(revealTimers.size, 0, "fade-in timer flushed on error");
  assert.equal(elements.get("model-tag").textContent, "Assist");

  // Terminal attachment chip renders in #chips while working folder and Fix/Explain render in #composer-bar above it.
  onMessage({ data: baseState({ workspace: true, workspaceName: "Solder", busy: false, readOnly: false, attachments: [{ id: "t1", label: "Terminal · npm test · exit 1 · 12 lines", terminal: true, failed: true, peek: "Command: npm test", tokens: 90, byPath: false }] }) });
  const chipsHtml = elements.get("chips").innerHTML;
  const barHtml = elements.get("composer-bar").innerHTML;
  assert.match(chipsHtml, /class="chip on attached terminal terminal-err"/);
  assert.match(chipsHtml, /Terminal · npm test · exit 1 · 12 lines/);
  assert.doesNotMatch(chipsHtml, /data-action="folder"/, "folder moved out of #chips into #composer-bar");
  assert.match(barHtml, /data-action="folder"/);
  assert.match(barHtml, /data-term-act="fix"/);
  assert.match(barHtml, /data-term-act="explain"/);
  assert.equal(elements.get("composer-shell").classList.contains("has-bar"), true);

  assert.ok(!posted.some(m => m.type === "send"));
  for (const text of ["  my message  ", "/direct align", "/coordinate align", "/plan labels", "/review fork"]) {
    onMessage({ data: baseState({ busy: false, composer: "displayed" }) });
    onMessage({ data: { type: "editor", file: "active.js", selection: "2", version: "lines" } });
    elements.get("input").value = text;
    clickSend();
    const queued = posted.at(-1);
    assert.equal(queued.composer, "displayed");
    assert.equal(queued.editorVersion, "lines");
    assert.equal(queued.chatId, "c1");
    assert.ok(queued.draftId);
    elements.get("input").value = "type ahead";
    const rejection = { chatId: queued.chatId, draftId: queued.draftId, accepted: false };
    onMessage({ data: baseState({ busy: false, composer: "fresh", draftReceipts: [rejection] }) });
    onMessage({ data: { type: "draftResult", ...rejection } });
    assert.equal(elements.get("input").value, text + "\n\ntype ahead");
    assert.equal(posted.at(-1), queued, "a new click is required");
  }
  const presence = posted.find(m => m.type === "draftPresence");
  assert.deepEqual([...presence.ids], ["c1"]);
  assert.deepEqual(Object.keys(presence).sort(), ["ids", "type"]);
  onMessage({ data: baseState({ busy: false, chat: { ...baseState().chat, id: "temporary" } }) });
  assert.equal(elements.get("input").value, "");
  onMessage({ data: baseState({ busy: false }) });
  assert.equal(elements.get("input").value, "/review fork\n\ntype ahead");
  for (const early of [true, false]) for (const reload of [true, false]) for (const accepted of [false, true]) {
    const sourceId = "source-" + [early, reload, accepted].join("-");
    const target = "destination-" + sourceId;
    onMessage({ data: baseState({ busy: false, chat: { ...baseState().chat, id: sourceId } }) });
    elements.get("input").value = "  submitted  ";
    clickSend();
    const sent = posted.at(-1);
    const count = posted.filter(m => m.type === "send").length;
    elements.get("input").value = "new typing";
    const receipt = { type: "draftResult", chatId: sourceId, draftId: sent.draftId, accepted };
    const move = { type: "moveDraft", chatId: sourceId, target, receipt: sourceId };
    const next = baseState({ busy: false, chat: { ...baseState().chat, id: target },
      submitting: [JSON.stringify([sourceId, sent.draftId])] });
    onMessage({ data: early ? move : receipt });
    onMessage({ data: next });
    if (reload) {
      vm.runInNewContext(source, sandbox, { filename: "panel.js" });
      onMessage({ data: next });
    }
    onMessage({ data: early ? receipt : move });
    assert.equal(elements.get("input").value, accepted ? "new typing" : "  submitted  \n\nnew typing");
    onMessage({ data: move });
    onMessage({ data: receipt });
    assert.equal(elements.get("input").value, accepted ? "new typing" : "  submitted  \n\nnew typing");
    assert.ok(!session.savedDraft.drafts[sourceId]);
    assert.equal(posted.filter(m => m.type === "send").length, count);
  }
  onMessage({ data: baseState({ busy: false }) });
  elements.get("input").value = "";
  posted.length = 0;

  onMessage({ data: baseState({ busy: false, visualIds: ["selection"] }) });
  elements.get("input").value = " /coordinate --review labels ";
  clickSend();
  const command = posted.at(-1);
  assert.equal(command.name, "coordinate");
  assert.ok(command.draftId);
  assert.deepEqual([...command.visualIds], ["selection"]);
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  const result = { chatId: "c1", draftId: command.draftId, accepted: true };
  onMessage({ data: baseState({ busy: false, draftReceipts: [result] }) });
  assert.equal(elements.get("input").value, "", "accepted command stays settled across reload");
  onMessage({ data: { type: "draftResult", ...result, accepted: false } });
  assert.equal(elements.get("input").value, "");
  elements.get("input").value = "/coordinate align";
  clickSend();
  const redirected = { type: "draftResult", chatId: "c1", target: "replacement", draftId: posted.at(-1).draftId, accepted: false };
  elements.get("input").value = "typing";
  onMessage({ data: baseState({ busy: false, chat: { ...baseState().chat, id: "replacement" } }) });
  onMessage({ data: redirected });
  onMessage({ data: redirected });
  assert.equal(elements.get("input").value, "/coordinate align\n\ntyping");
  assert.ok(!session.savedDraft.drafts.c1);
  for (const accepted of [false, true]) {
    elements.get("input").value = "  inspect  ";
    clickSend();
    const pending = posted.at(-1);
    const count = posted.filter(m => m.type === "send").length;
    elements.get("input").value = "new typing";
    const outcome = { chatId: pending.chatId, draftId: pending.draftId, accepted };
    const replay = baseState({ busy: false, chat: { ...baseState().chat, id: pending.chatId }, draftReceipts: [outcome] });
    onMessage({ data: replay });
    onMessage({ data: { type: "draftResult", ...outcome } });
    assert.equal(elements.get("input").value, accepted ? "new typing" : "  inspect  \n\nnew typing");
    assert.equal(posted.filter(m => m.type === "send").length, count, "replay never resends");
    clickSend();
    assert.equal(posted.filter(m => m.type === "send").length, count + 1);
    const next = posted.at(-1);
    onMessage({ data: replay });
    assert.equal(elements.get("input").value, "", "late replay cannot settle a different Send");
    onMessage({ data: { type: "draftResult", chatId: next.chatId, draftId: next.draftId, accepted: true } });
  }
  // Read-only mode's strip says commands are off too, and Enable tools says they then still wait for approval.
  onMessage({ data: baseState({ busy: false, readOnly: true }) });
  const strip = elements.get("read-only").innerHTML;
  assert.match(strip, /<b>Read-only mode<\/b>: Solder can look, not change files or run commands\./);
  assert.match(strip, /data-action="allowChanges" title="Lets Solder change files\. Tool chats can then ask to run commands, each after your approval\.">Enable tools</);
  onMessage({ data: baseState({ busy: false, readOnly: true, readOnlyLocked: true }) });
  assert.match(elements.get("read-only").innerHTML, /set by your organization: Solder can look, not change files or run commands\./);
  assert.doesNotMatch(elements.get("read-only").innerHTML, /allowChanges/);
});

test("Batch 3 UX: code Save button, Markdown table Copy for Excel + tableToTsv, chatRowHtml dots/snippets, and failedStepLabel", () => {
  const T = "```";
  const jsBlock = markdown(T + "js\nconst x = 1;\n" + T);
  assert.match(jsBlock, /<div class="code-acts"><button class="save" data-lang="js"[^>]*>Save<\/button><button class="copy">Copy<\/button><\/div>/);
  const psBlock = markdown(T + "powershell\nGet-Date\n" + T);
  assert.match(psBlock, /class="code-acts"[\s\S]*class="paste"[\s\S]*class="save" data-lang="powershell"[\s\S]*class="copy"/);

  const tbl = markdown("| Name | Value |\n| --- | --- |\n| Alpha | 10 |\n| Beta | 20 |");
  assert.match(tbl, /<div class="table-wrap"><button class="table-copy"[^>]*>Copy for Excel<\/button><table>/);
  const fakeTable = {
    querySelectorAll: () => [
      { querySelectorAll: () => [{ textContent: "Name" }, { textContent: "Value" }] },
      { querySelectorAll: () => [{ textContent: "Alpha\tOne" }, { textContent: "10\n20" }] },
    ],
  };
  assert.equal(panel.tableToTsv(fakeTable), "Name\tValue\nAlpha One\t10 20");

  const row = panel.chatRowHtml({ id: "c1", title: "Deploy <fix>", updated: 1000, dot: "waiting", pinned: false, archived: false }, "c2", 1000, "matched <b>here</b>");
  assert.match(row, /class="chat-dot waiting"/);
  assert.match(row, /Deploy &lt;fix&gt;/);
  assert.match(row, /class="chat-snippet">matched &lt;b&gt;here&lt;\/b&gt;/);

  assert.equal(panel.failedStepLabel({ name: "edit_file" }), "An edit didn't go through");
  assert.equal(panel.failedStepLabel({ name: "remove_item" }), "Couldn't remove the file");
  assert.equal(panel.failedStepLabel({ name: "other" }), "A step failed");

  // Drag-and-drop attributes on chat rows and Projects screen drop zones
  const draggableRow = panel.chatRowHtml({ id: "c3", title: "Work", updated: 1000, project: "c:\\proj", pinned: false, archived: false }, "c2", 1000, "", true);
  assert.match(draggableRow, /draggable="true"/);
  assert.match(draggableRow, /data-project="c:\\proj"/);
  const projHtml = panel.projectsHtml({
    projects: [
      { path: "C:\\Work\\App", key: "c:\\work\\app", name: "App", missing: false, here: true, chats: [{ id: "c1", title: "Alpha", updated: 1000, project: "c:\\work\\app" }] },
      { path: "C:\\Gone", key: "c:\\gone", name: "Gone", missing: true, here: false, chats: [] },
    ],
    other: [], found: [], page: null, skillForm: false, notice: "", noticeKind: "", current: "c1",
  });
  assert.match(projHtml, /data-drop-project="C:\\Work\\App" data-drop-key="c:\\work\\app"/);
  assert.match(projHtml, /data-drop-disabled="true"/);
  assert.match(projHtml, /data-drop-project="" data-drop-key=""/);
  assert.match(projHtml, /class="pchat on" data-open="c1" data-project="c:\\work\\app"[^>]*draggable="true"/);

  // Empty non-missing project offers "Start a chat" on both the Projects list and the project page; missing & Other do not.
  const emptyList = panel.projectsHtml({
    projects: [
      { path: "C:\\Work\\Fresh", key: "c:\\work\\fresh", name: "Fresh", missing: false, here: true, chats: [] },
      { path: "C:\\Gone", key: "c:\\gone", name: "Gone", missing: true, here: false, chats: [] },
    ],
    other: [], found: [], page: null, skillForm: false, notice: "", noticeKind: "", current: "",
  });
  assert.match(emptyList, /No chats yet\. <button class="link" data-pchat="C:\\Work\\Fresh">Start a chat<\/button>/);
  assert.equal((emptyList.match(/Start a chat/g) || []).length, 1, "only non-missing project gets Start a chat");
  const emptyPage = panel.projectsHtml({
    projects: [], other: [], found: [], skillForm: false, notice: "", noticeKind: "", current: "",
    page: { path: "C:\\Work\\Fresh", name: "Fresh", here: true, ruleName: "AGENTS.md", skillsLocked: false, chats: [], rules: [], skills: [] },
  });
  assert.match(emptyPage, /No chats yet\. <button class="link" data-pchat="C:\\Work\\Fresh">Start a chat<\/button>/);
});

test("project new-chat UX: chat menu offers + and empty-state New chat, welcome shows project pill, and rename notice updates in place without swallowing clicks", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {Map<string, any>} */
  const elements = new Map();
  let transcriptWrites = 0;
  const makeEl = (/** @type {string} */ id = "") => {
    const classes = new Set();
    /** @type {Record<string, Function[]>} */
    const listeners = {};
    let html = "";
    const bag = {
      id, textContent: "", value: "", disabled: false, title: "", className: "", children: [], style: { setProperty() {} }, dataset: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 500,
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v);
        bag.children = html ? [{ html }] : [];
        if (id === "transcript") transcriptWrites++;
      },
      appendChild(/** @type {any} */ node) { bag.children.push(node); if (id === "transcript") html += node?.html || ""; },
      replaceChild(/** @type {any} */ fresh, /** @type {any} */ old) {
        const i = bag.children.indexOf(old);
        if (i >= 0) bag.children[i] = fresh;
        if (id === "transcript") html = bag.children.map((/** @type {any} */ c) => c?.html || "").join("");
      },
      classList: {
        toggle(/** @type {string} */ c, /** @type {boolean} */ force) { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c); },
        add(/** @type {string} */ c) { classes.add(c); },
        remove(/** @type {string} */ c) { classes.delete(c); },
        contains(/** @type {string} */ c) { return classes.has(c); },
      },
      setAttribute() {}, removeAttribute() {}, focus() {},
      addEventListener(/** @type {string} */ name, /** @type {Function} */ fn) { (listeners[name] ??= []).push(fn); },
      emit(/** @type {string} */ name, /** @type {any} */ event) { for (const fn of listeners[name] || []) fn(event); },
      querySelectorAll: () => [],
      querySelector(/** @type {string} */ sel) {
        if (id === "transcript" && sel === ".projects") return html.includes('class="setup settings projects') ? {} : null;
        if (id === "chat-menu" && sel === "#chat-search-input") return elements.get("chat-search-input") || null;
        if (id === "chat-menu" && sel === "#chat-menu-list") return elements.get("chat-menu-list") || null;
        return null;
      },
      closest: () => null, contains: () => false,
    };
    return new Proxy(bag, {
      get(target, key) {
        if (key in target) return target[/** @type {string} */ (key)];
        if (key === Symbol.iterator) return function* () {};
        return (/** @type {any} */ target)[/** @type {string} */ (key)] = () => makeEl();
      },
    });
  };
  const doc = makeEl("document");
  doc.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  doc.body = makeEl("body");
  doc.createElement = (/** @type {string} */ tag) => {
    const el = makeEl(tag);
    el.content = { get firstElementChild() { return { html: el.innerHTML }; } };
    return el;
  };
  doc.createTreeWalker = () => ({ nextNode: () => false });
  elements.set("chat-menu-list", makeEl("chat-menu-list"));
  elements.set("chat-search-input", makeEl("chat-search-input"));
  elements.set("projects-notice", makeEl("projects-notice"));
  elements.set("pf-name", makeEl("pf-name"));
  doc.getElementById("chat-menu").classList.add("hidden");
  /** @type {((e: any) => void) | null} */
  let onMessage = null;
  const sandbox = /** @type {any} */ ({
    document: doc,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
    console, performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ name, /** @type {(e: any) => void} */ fn) => { if (name === "message") onMessage = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  assert.ok(onMessage);

  const freshProj = { path: "C:\\Work\\Fresh", key: "c:\\work\\fresh", name: "Fresh", missing: false };
  const baseState = (/** @type {any} */ extra = {}) => ({
    type: "state",
    chat: { id: "c1", title: "New chat", items: [], tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000 },
    chats: [], project: null, projectList: [freshProj], projects: null, starters: [], attachments: [], steers: [],
    models: [{ id: "model-a", name: "Model A", assist: false }],
    model: "model-a", defaultModel: "model-a", assist: false, effort: "low", locks: {},
    busy: false, workspace: true, status: "", live: "", approvals: [], error: null, ...extra,
  });

  // 1. Fresh chat inside a project renders the welcome project pill + project lead text + updated + tooltip.
  onMessage({ data: baseState({ project: freshProj }) });
  const welcomeHtml = elements.get("transcript").innerHTML;
  assert.match(welcomeHtml, /class="welcome-project" data-ppage="C:\\Work\\Fresh"/);
  assert.match(welcomeHtml, /New chat in Fresh\. Its rules and skills apply here\./);
  assert.match(elements.get("btn-new").title, /outside this project/);

  // 2. Chats dropdown with an empty project renders BOTH the header + button and the expanded empty New chat button.
  elements.get("chat-menu").classList.remove("hidden");
  onMessage({ data: baseState({ project: freshProj }) });
  const menuHtml = elements.get("chat-menu-list").innerHTML;
  assert.match(menuHtml, /class="pfold-new"[^>]*data-pchat="C:\\Work\\Fresh"/);
  assert.match(menuHtml, /class="pfold-empty-new"[^>]*data-pchat="C:\\Work\\Fresh"[^>]*>[\s\S]*New chat in Fresh/);

  // 3. Project page rename notice updates #projects-notice and #pf-name in place without replacing transcript.innerHTML.
  const projPage = (/** @type {string} */ name, /** @type {string} */ notice, /** @type {string} */ noticeKind) => ({
    projects: [{ ...freshProj, name, here: true, chats: [] }],
    other: [], found: [], skillForm: false, notice, noticeKind, current: "c1",
    page: { path: freshProj.path, name, here: true, ruleName: "AGENTS.md", skillsLocked: false, chats: [], rules: [], skills: [] },
  });
  transcriptWrites = 0;
  onMessage({ data: baseState({ projects: projPage("Fresh", "", "") }) });
  assert.equal(transcriptWrites, 1, "initial project page render writes transcript once");
  onMessage({ data: baseState({ projects: projPage("Renamed", "Saved.", "ok") }) });
  assert.equal(transcriptWrites, 1, "rename save updates notice & name in place without tearing down the button mid-click");
  assert.equal(elements.get("projects-notice").textContent, "Saved.");
  assert.equal(elements.get("projects-notice").className, "settings-notice ok");
  assert.equal(elements.get("pf-name").value, "Renamed");
});

test("long-chat performance: visibleWindow slices to active epoch, composer updates skip transcript redraw, and step outputs load lazily", () => {
  // 1. visibleWindow behavior across short, long, compacted, and expanded chats.
  const makeItems = (/** @type {number} */ n, compactAt = -1) => Array.from({ length: n }, (_, i) =>
    i === compactAt
      ? { kind: "note", key: `n${i}`, text: "Older messages were summarised here to save tokens.", summary: "Recap." }
      : { kind: i % 2 === 0 ? "user" : "answer", key: `k${i}`, text: `msg ${i}`, chips: [] });

  const shortWin = panel.visibleWindow(makeItems(20), 0);
  assert.equal(shortWin.hidden, 0);
  assert.equal(shortWin.slice.length, 20);

  // Uncompacted 100-item chat defaults to last 40 items (60 hidden).
  const longItems = makeItems(100);
  const longWin = panel.visibleWindow(longItems, 0);
  assert.equal(longWin.hidden, 60);
  assert.equal(longWin.slice.length, 40);
  assert.equal(longWin.slice[0].key, "k60");

  // Compacted 120-item chat with compaction at index 105 starts at the compaction divider (105 hidden, 15 shown).
  const compactItems = makeItems(120, 105);
  const compactWin = panel.visibleWindow(compactItems, 0);
  assert.equal(compactWin.hidden, 105);
  assert.equal(compactWin.slice[0].kind, "note");
  assert.equal(compactWin.slice.length, 15);
  // Stepping back by 40 reveals 40 earlier items; Infinity reveals all.
  const moreWin = panel.visibleWindow(compactItems, 40);
  assert.equal(moreWin.hidden, 65);
  assert.equal(moreWin.slice.length, 55);
  assert.equal(panel.visibleWindow(compactItems, Infinity).hidden, 0);
  // Never hides just 1-2 items behind a button.
  assert.equal(panel.visibleWindow(makeItems(42), 0).hidden, 0);

  // 2. Live panel runtime: omitted `items` skips transcript DOM writes, and lazy stepOutput updates expanded steps.
  const compose = /** @type {any} */ ({});
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {Map<string, any>} */
  const elements = new Map();
  let transcriptWrites = 0;
  /** @type {any[]} */
  const posted = [];
  const makeEl = (id = "") => {
    const classes = new Set();
    let html = "";
    const bag = {
      id, textContent: "", value: "", disabled: false, title: "", children: [], style: { setProperty() {} }, dataset: {},
      scrollHeight: 200, scrollTop: 0, clientHeight: 200,
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v);
        bag.children = html ? [{ html }] : [];
        if (id === "transcript") transcriptWrites++;
      },
      appendChild(/** @type {any} */ node) { bag.children.push(node); if (id === "transcript") { html += node?.html || ""; transcriptWrites++; } },
      replaceChild(/** @type {any} */ fresh, /** @type {any} */ old) {
        const i = bag.children.indexOf(old);
        if (i >= 0) bag.children[i] = fresh;
        if (id === "transcript") { html = bag.children.map((/** @type {any} */ c) => c?.html || "").join(""); transcriptWrites++; }
      },
      get lastElementChild() {
        const last = bag.children[bag.children.length - 1];
        if (!last) return null;
        return {
          ...last,
          remove() {
            const i = bag.children.lastIndexOf(last);
            if (i >= 0) bag.children.splice(i, 1);
            if (id === "transcript") { html = bag.children.map((/** @type {any} */ c) => c?.html || "").join(""); transcriptWrites++; }
          },
        };
      },
      classList: {
        toggle(/** @type {string} */ c, /** @type {boolean} */ force) { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c); },
        add(/** @type {string} */ c) { classes.add(c); },
        remove(/** @type {string} */ c) { classes.delete(c); },
        contains(/** @type {string} */ c) { return classes.has(c); },
      },
      setAttribute() {}, removeAttribute() {}, focus() {},
      addEventListener(/** @type {string} */ name, /** @type {Function} */ fn) {
        if (id === "send" && name === "click") compose.submit = fn;
        if (id === "input" && name === "input") compose.change = fn;
      },
      querySelectorAll: () => [], querySelector: () => null, closest: () => null, contains: () => false,
    };
    return new Proxy(bag, {
      get(target, key) {
        if (key in target) return target[/** @type {string} */ (key)];
        if (key === Symbol.iterator) return function* () {};
        return (/** @type {any} */ target)[/** @type {string} */ (key)] = () => makeEl();
      },
    });
  };
  const doc = makeEl("doc");
  /** @type {((e: any) => void) | null} */
  let onClick = null;
  doc.addEventListener = (/** @type {string} */ name, /** @type {(e: any) => void} */ fn) => { if (name === "click") onClick = fn; };
  doc.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  doc.body = makeEl("body");
  doc.createElement = (/** @type {string} */ tag) => {
    const el = makeEl(tag);
    el.content = { get firstElementChild() { return { html: el.innerHTML }; } };
    return el;
  };
  doc.createTreeWalker = () => ({ nextNode: () => false });
  /** @type {((e: any) => void) | null} */
  let onMessage = null;
  const sandbox = /** @type {any} */ ({
    document: doc,
    acquireVsCodeApi: () => ({ postMessage: (/** @type {any} */ m) => posted.push(m), getState: () => null,
      setState(/** @type {any} */ value) { compose.saved = value; } }),
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
    console, performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ name, /** @type {(e: any) => void} */ fn) => { if (name === "message") onMessage = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  assert.ok(onMessage && onClick);

  const stepItem = { kind: "step", id: "s1", name: "read_file", label: "read_file app.js", summary: "Read app.js · 20 lines", pending: false, hasOutput: true };
  const initialState = {
    type: "state",
    chat: { id: "c9", title: "Big chat", items: [stepItem], itemsKey: "k1", tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000 },
    chats: [], project: null, projectList: [], projects: null, starters: [], attachments: [], steers: [],
    models: [{ id: "model-a", name: "Model A", assist: false }],
    model: "model-a", defaultModel: "model-a", assist: false, effort: "low", locks: {},
    busy: false, workspace: true, status: "", live: "", approvals: [], error: null,
  };
  transcriptWrites = 0;
  onMessage({ data: initialState });
  assert.ok(transcriptWrites >= 1);
  assert.match(elements.get("transcript").innerHTML, /data-step="s1"/, "step with hasOutput renders expandable toggle");
  assert.doesNotMatch(elements.get("transcript").innerHTML, /class="out"/, "collapsed step has no output DOM");

  // Composer-only update (effort changed, `items` omitted over IPC): transcript is NOT redrawn at all!
  const writesBefore = transcriptWrites;
  onMessage({ data: { ...initialState, effort: "medium", chat: { ...initialState.chat, items: undefined } } });
  assert.equal(transcriptWrites, writesBefore, "composer-only update with omitted items skips transcript redraw");

  const saved = { ...stepItem, id: "repeat", at: 8, change: true };
  onMessage({ data: { ...initialState, chat: { ...initialState.chat, itemsKey: "k2", items: [saved] } } });
  const shown = elements.get("transcript").innerHTML;
  assert.match(shown, /data-review="repeat" data-index="8"/);
  assert.match(shown, /data-undo="repeat" data-index="8"/);
  for (const type of ["review", "undo", "reviewTask", "undoTask"]) {
    const task = type.endsWith("Task");
    const button = { matches: () => false, closest: () => null,
      dataset: task ? { [type]: "0" } : { [type]: "repeat", index: "8" } };
    onClick({ target: { closest: (/** @type {string} */ sel) => sel.includes("data-undo") ? button : null } });
    assert.deepEqual({ ...posted.at(-1) }, { type, at: task ? 0 : 8, id: task ? undefined : "repeat",
      chatId: "c9", itemsKey: "k2" });
  }
  // Losing the next full state must not give an old button the new transcript's address.
  onMessage({ data: { ...initialState, chat: { ...initialState.chat, itemsKey: "k3", items: undefined } } });
  assert.doesNotMatch(elements.get("transcript").innerHTML, /data-undo="repeat"/);
  assert.equal(posted.at(-1).type, "refreshTranscript");
  onMessage({ data: { ...initialState, chat: { ...initialState.chat, itemsKey: "k3", items: [saved] } } });
  assert.match(elements.get("transcript").innerHTML, /data-undo="repeat"/);
  onMessage({ data: initialState });

  // Clicking the step requests lazy stepOutput, shows Loading…, and renders full output once delivered.
  const fakeBtn = { dataset: { step: "s1" }, matches: () => false, closest: () => null };
  onClick({ target: { closest: (/** @type {string} */ sel) => sel.includes("data-step") ? fakeBtn : null } });
  assert.ok(posted.some((m) => m.type === "stepOutput" && m.id === "s1"), "expanding step requests stepOutput");
  assert.match(elements.get("transcript").innerHTML, /Loading…/);
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s1", output: "1\tconst x = 42;" } });
  assert.match(elements.get("transcript").innerHTML, /const x = 42;/, "delivered stepOutput renders inside expanded step");

  // Provisional step output is invalidated when the step settles to a different final result (e.g. budget Not run or Stop),
  // both while expanded and across collapse/reopen, while unchanged committed outputs still hit cache.
  const provStep = { kind: "step", id: "s2", name: "read_file", label: "read_file f5.txt", summary: "Read f5.txt · 941 lines", pending: false, failed: false, hasOutput: true, outRev: "p:0:6000:Read f5.txt" };
  const finalNotRun = { kind: "step", id: "s2", name: "read_file", label: "read_file f5.txt", at: 6, summary: "Not run: read_file f5.txt", pending: false, failed: true, runOutcome: "skipped", hasOutput: true, outRev: "c:6:161:1:Not run: read_file f5.txt" };
  const s2Btn = { dataset: { step: "s2" }, matches: () => false, closest: () => null };
  const clickS2 = () => onClick({ target: { closest: (/** @type {string} */ sel) => sel.includes("data-step") ? s2Btn : null } });
  const reqCount = () => posted.filter((m) => m.type === "stepOutput" && m.id === "s2").length;
  onMessage({ data: { ...initialState, busy: true, chat: { ...initialState.chat, itemsKey: "kp1", items: [provStep] } } });
  clickS2();
  assert.equal(reqCount(), 1);
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s2", outRev: provStep.outRev, output: "FILE_5_PROVISIONAL" } });
  assert.match(elements.get("transcript").innerHTML, /FILE_5_PROVISIONAL/);
  // Close, settle to Not run (161-char limit), then reopen -> must refetch and show final text, never stale provisional text.
  clickS2();
  onMessage({ data: { ...initialState, busy: false, chat: { ...initialState.chat, itemsKey: "kp2", items: [finalNotRun] } } });
  // Late stale response for old provisional outRev must be ignored.
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s2", outRev: provStep.outRev, output: "FILE_5_STALE_LATE" } });
  clickS2();
  assert.equal(reqCount(), 2, "reopening after finalization refetches invalidated provisional output");
  assert.doesNotMatch(elements.get("transcript").innerHTML, /FILE_5_PROVISIONAL|FILE_5_STALE_LATE/);
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s2", outRev: finalNotRun.outRev, output: "Not run yet, only because this reply's results reached the size limit." } });
  assert.match(elements.get("transcript").innerHTML, /size limit/);
  // Unchanged committed step hits cache across collapse/reopen.
  clickS2();
  clickS2();
  assert.equal(reqCount(), 2, "unchanged committed output reuses cache");
  // Open step whose result changes (e.g. Stop / settleEdits) refreshes immediately without needing collapse/reopen.
  const stoppedRev = { ...finalNotRun, summary: "read_file f5.txt · stopped", runOutcome: "stopped", outRev: "c:6:85:1:read_file f5.txt · stopped" };
  onMessage({ data: { ...initialState, busy: false, chat: { ...initialState.chat, itemsKey: "kp3", items: [stoppedRev] } } });
  assert.equal(reqCount(), 3, "expanded step refreshes immediately when outRev changes");
  assert.match(elements.get("transcript").innerHTML, /Loading…/);
  // Consecutive revision transition while cache is empty (e.g. groupCue appended before reply): mismatched response is dropped,
  // duplicate state for unchanged rev is deduped, and arriving final rev refreshes the open row out of Loading….
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s2", outRev: "c:6:175:1:read_file f5.txt · stopped", output: "Stopped + note" } });
  assert.match(elements.get("transcript").innerHTML, /Loading…/, "mismatched newer outRev waits for matching state");
  onMessage({ data: { ...initialState, busy: false, chat: { ...initialState.chat, itemsKey: "kp3b", items: [stoppedRev] } } });
  assert.equal(reqCount(), 3, "unchanged outRev does not re-request while loading");
  const finalWithNote = { ...stoppedRev, outRev: "c:6:175:1:read_file f5.txt · stopped" };
  onMessage({ data: { ...initialState, busy: false, chat: { ...initialState.chat, itemsKey: "kp4", items: [finalWithNote] } } });
  assert.equal(reqCount(), 4, "open step refreshes on new revision even when cache is empty");
  onMessage({ data: { type: "stepOutput", chatId: "c9", id: "s2", outRev: finalWithNote.outRev, output: "Stopped + note" } });
  assert.match(elements.get("transcript").innerHTML, /Stopped \+ note/);
  // Closing the row before a further revision change sends no stepOutput request.
  clickS2();
  onMessage({ data: { ...initialState, busy: false, chat: { ...initialState.chat, itemsKey: "kp5", items: [{ ...finalWithNote, outRev: "c:6:200:1:read_file f5.txt · stopped" }] } } });
  assert.equal(reqCount(), 4, "closed step does not fetch on revision change");
  onMessage({ data: initialState });

  // Run the actual composer and state handler. Rejected Send must survive a chat
  // switch, typeahead, a webview state save and a late duplicate acknowledgement.
  const other = { ...initialState, chat: { ...initialState.chat, id: "c10" } };
  const box = elements.get("input");
  for (const text of ["  /plan check this  ", "/review main", "unseen chip"]) {
    const original = { ...initialState, visualIds: text.trim().startsWith("/") ? ["preview"] : [] };
    onMessage({ data: original });
    box.value = text;
    compose.submit();
    const request = posted.at(-1);
    assert.equal(request.chatId, "c9");
    assert.ok(request.draftId);
    assert.equal(request.type, text.trim().startsWith("/") ? "command" : "send");
    assert.deepEqual(Array.from(request.visualIds), original.visualIds);
    assert.equal(compose.saved.draft, text);
    assert.equal(box.value, "");
    box.value = "later typing";
    compose.change();
    const both = text + "\n\nlater typing";
    assert.equal(compose.saved.draft, both);
    onMessage({ data: other });
    box.value = "other chat";
    compose.change();
    const result = { type: "draftResult", chatId: request.chatId, draftId: request.draftId, accepted: false };
    onMessage({ data: result });
    assert.equal(box.value, "other chat");
    assert.equal(compose.saved.drafts.c9, both);
    onMessage({ data: original });
    assert.equal(box.value, both);
    compose.submit();
    const accepted = posted.at(-1);
    box.value = "new input";
    compose.change();
    onMessage({ data: result });
    onMessage({ data: { ...result, accepted: true, draftId: accepted.draftId } });
    assert.equal(box.value, "new input");
    assert.equal(compose.saved.draft, "new input");
    assert.equal(compose.saved.drafts.c10, "other chat");
  }
  onMessage({ data: { type: "restore", chatId: "c10", text: "earlier" } });
  assert.equal(box.value, "new input");
  assert.equal(compose.saved.drafts.c10, "earlier\n\nother chat");
  const edit = { type: "editText", chatId: "c10", receipt: "edit1", text: "previous question" };
  onMessage({ data: edit });
  onMessage({ data: edit });
  assert.equal(posted.at(-1).type, "draftReceived");
  assert.equal(posted.at(-1).receipt, edit.receipt);
  assert.equal(box.value, "new input");
  onMessage({ data: other });
  assert.equal(box.value, "previous question\n\nearlier\n\nother chat");
  box.value = "typed during save";
  compose.change();
  onMessage({ data: { ...edit, receipt: "edit2", text: "edited" } });
  assert.equal(box.value, "edited\n\ntyped during save");
  assert.equal(compose.saved.draft, box.value);
});

test("live preview UX: HTML/SVG code blocks get Preview, localhost links route to Integrated Browser, composerBarHtml shows Preview errors & Open localhost", () => {
  // HTML, SVG, and Markdown fenced blocks get Preview button; JS blocks do not
  const htmlBlock = panel.markdown("```html\n<h1>Hi</h1>\n```");
  assert.match(htmlBlock, /<pre class="previewable"><div class="code-acts"><button class="preview-code" data-lang="html"/);
  const svgBlock = panel.markdown("```svg\n<svg></svg>\n```");
  assert.match(svgBlock, /<pre class="previewable"><div class="code-acts"><button class="preview-code" data-lang="svg"/);
  const mdBlock = panel.markdown("```markdown\n# Title\n```");
  assert.match(mdBlock, /<pre class="previewable"><div class="code-acts"><button class="preview-code" data-lang="markdown"/);
  const jsBlock = panel.markdown("```js\nconsole.log(1)\n```");
  assert.doesNotMatch(jsBlock, /preview-code/);

  // Localhost links (markdown link, bare URL, backticked URL) become data-local-url links; external links stay plain href
  const md = panel.markdown("Open [app](http://localhost:5173/demo) or http://127.0.0.1:8000/test. Also `http://localhost:3000` and [docs](https://example.com).");
  assert.match(md, /class="local-link" data-local-url="http:\/\/localhost:5173\/demo"/);
  assert.match(md, /class="local-link" data-local-url="http:\/\/127\.0\.0\.1:8000\/test"/);
  assert.match(md, /class="local-link" data-local-url="http:\/\/localhost:3000"[^>]*><code>http:\/\/localhost:3000<\/code>/);
  assert.match(md, /<a href="https:\/\/example\.com"/);

  // Composer bar shows Open localhost button + Preview error Fix/Explain buttons
  const errChip = { id: "p1", label: "Preview · index.html · 1 error", preview: true, failed: true, peek: "TypeError: x is null", tokens: 40, byPath: false };
  const chipHtml = panel.attachmentChipHtml(errChip, { assist: false });
  assert.match(chipHtml, /class="chip on attached preview terminal-err"/);

  const bar = panel.composerBarHtml({
    workspace: true, workspaceName: "Solder", folder: "",
    attachments: [errChip],
    localhostUrl: { url: "http://localhost:5173/", label: "localhost:5173" },
    busy: false, readOnly: false,
  });
  assert.match(bar, /class="cbar-act open" data-local-url="http:\/\/localhost:5173\/"[^>]*>Open localhost:5173</);
  assert.match(bar, /data-preview-act="fix" data-preview-id="p1"[^>]*>Fix</);
  assert.match(bar, /data-preview-act="explain" data-preview-id="p1"[^>]*>Explain</);

  // Read-only hides Fix on Preview error chip while keeping Explain and Open localhost
  const barRo = panel.composerBarHtml({
    workspace: true, workspaceName: "Solder", folder: "",
    attachments: [errChip],
    localhostUrl: { url: "http://localhost:5173/", label: "localhost:5173" },
    busy: false, readOnly: true,
  });
  assert.doesNotMatch(barRo, /data-preview-act="fix"/);
  assert.match(barRo, /data-preview-act="explain"/);
  assert.match(barRo, /data-local-url="http:\/\/localhost:5173\/"/);
});

test("Phase 1 webview perf: stepped visibleWindow prevents per-step DOM churn and splitCompletedBlocks isolates streaming tail", () => {
  const makeItems = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({
    kind: i % 2 === 0 ? "user" : "answer", key: `k${i}`, text: `msg ${i}`, chips: [],
  }));
  // Window start aligns to WINDOW_STRIDE (20): adding 1..19 items preserves the exact same first key!
  const w100 = panel.visibleWindow(makeItems(100), 0);
  const w101 = panel.visibleWindow(makeItems(101), 0);
  const w119 = panel.visibleWindow(makeItems(119), 0);
  const w120 = panel.visibleWindow(makeItems(120), 0);
  assert.equal(w100.slice[0].key, "k60");
  assert.equal(w101.slice[0].key, "k60", "appending 1 item keeps exact window start");
  assert.equal(w119.slice[0].key, "k60", "appending 19 items still keeps exact window start");
  assert.equal(w120.slice[0].key, "k80", "20th item steps window cleanly by 20");

  // splitCompletedBlocks commits finished paragraphs and keeps open fenced code block in tail.
  const s1 = "First paragraph.\n\nSecond paragraph.\n\nDrafting line";
  const idx1 = panel.splitCompletedBlocks(s1);
  assert.equal(s1.slice(0, idx1), "First paragraph.\n\nSecond paragraph.\n\n");
  assert.equal(s1.slice(idx1), "Drafting line");
  const sFence = "Intro.\n\n```js\nconst x = 1;\n\nconst y = 2;";
  const idxFence = panel.splitCompletedBlocks(sFence);
  assert.equal(sFence.slice(0, idxFence), "Intro.\n\n");
  assert.match(sFence.slice(idxFence), /^```js/);
  const sClosed = "Intro.\n\n```js\nconst x = 1;\n```\n\nAfter";
  const idxClosed = panel.splitCompletedBlocks(sClosed);
  assert.equal(sClosed.slice(0, idxClosed), "Intro.\n\n```js\nconst x = 1;\n```\n\n");
  assert.equal(sClosed.slice(idxClosed), "After");
});

test("panel responsiveness: formatClock starts at 1s, pending send is honest and non-persistent, timer is per-turn, and finishing clears status", () => {
  assert.equal(panel.formatClock(0), "");
  assert.equal(panel.formatClock(999), "");
  assert.equal(panel.formatClock(1000), "0:01");
  assert.equal(panel.formatClock(65_000), "1:05");

  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {Map<string, any>} */
  const elements = new Map();
  /** @type {any[]} */
  const posted = [];
  let savedState = null;
  let submitFn = null;
  let onMessage = null;
  const makeEl = (id = "") => {
    const classes = new Set();
    let html = "";
    const bag = {
      id, textContent: "", value: "", disabled: false, title: "", children: [], style: { setProperty() {} }, dataset: {},
      scrollHeight: 200, scrollTop: 0, clientHeight: 200,
      get innerHTML() { return html; },
      set innerHTML(v) { html = String(v); bag.children = html ? [{ html }] : []; },
      appendChild(/** @type {any} */ node) { bag.children.push(node); if (id === "transcript") html += node?.html || ""; },
      replaceChild(/** @type {any} */ fresh, /** @type {any} */ old) {
        const i = bag.children.indexOf(old);
        if (i >= 0) bag.children[i] = fresh;
        if (id === "transcript") html = bag.children.map((/** @type {any} */ c) => c?.html || "").join("");
      },
      get lastElementChild() {
        const last = bag.children[bag.children.length - 1];
        if (!last) return null;
        return {
          ...last,
          remove() {
            const i = bag.children.lastIndexOf(last);
            if (i >= 0) bag.children.splice(i, 1);
            if (id === "transcript") html = bag.children.map((/** @type {any} */ c) => c?.html || "").join("");
          },
        };
      },
      classList: {
        toggle(/** @type {string} */ c, /** @type {boolean} */ force) { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c); },
        add(/** @type {string} */ c) { classes.add(c); },
        remove(/** @type {string} */ c) { classes.delete(c); },
        contains(/** @type {string} */ c) { return classes.has(c); },
      },
      setAttribute() {}, removeAttribute() {}, focus() {},
      addEventListener(/** @type {string} */ name, /** @type {Function} */ fn) { if (id === "send" && name === "click") submitFn = fn; },
      querySelectorAll: () => [], querySelector: () => null, closest: () => null, contains: () => false,
    };
    return new Proxy(bag, {
      get(target, key) {
        if (key in target) return target[/** @type {string} */ (key)];
        if (key === Symbol.iterator) return function* () {};
        return (/** @type {any} */ target)[/** @type {string} */ (key)] = () => makeEl();
      },
    });
  };
  const doc = makeEl("doc");
  doc.getElementById = (/** @type {string} */ id) => { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); };
  doc.body = makeEl("body");
  doc.createElement = (/** @type {string} */ tag) => {
    const el = makeEl(tag);
    el.content = { get firstElementChild() { return { html: el.innerHTML }; } };
    return el;
  };
  doc.createTreeWalker = () => ({ nextNode: () => false });
  const sandbox = /** @type {any} */ ({
    document: doc,
    acquireVsCodeApi: () => ({ postMessage: (/** @type {any} */ m) => posted.push(m), getState: () => null, setState: (/** @type {any} */ s) => { savedState = s; } }),
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
    console, performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ name, /** @type {any} */ fn) => { if (name === "message") onMessage = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  assert.ok(onMessage && submitFn);

  const baseState = {
    type: "state",
    chat: { id: "c1", title: "Chat 1", items: [], itemsKey: "k0", tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000 },
    chats: [], project: null, projectList: [], projects: null, starters: [], attachments: [], steers: [],
    models: [{ id: "model-a", name: "Model A", assist: false }],
    model: "model-a", defaultModel: "model-a", assist: false, effort: "low", locks: {},
    busy: false, finishing: false, turnStartedAt: 0, statusStartedAt: 0,
    workspace: true, status: "", live: "", approvals: [], error: null,
  };
  onMessage({ data: baseState });

  // 1. Honest local Sending… renders immediately and is never persisted in webview state.
  const box = elements.get("input");
  box.value = "First message";
  submitFn();
  assert.match(elements.get("transcript").innerHTML, /class="user sending"/);
  assert.match(elements.get("transcript").innerHTML, /Sending…/);
  assert.equal(savedState?.pendingSends, undefined);

  // 2. Rejected send removes local Sending… and restores draft.
  const req = posted.findLast((m) => m.type === "send");
  onMessage({ data: { type: "draftResult", chatId: "c1", draftId: req.draftId, accepted: false } });
  assert.doesNotMatch(elements.get("transcript").innerHTML, /class="user sending"/);
  assert.equal(box.value, "First message");

  // 3. Re-submit -> committed user item reconciles pending bubble cleanly; host turnStartedAt shows real elapsed time immediately.
  submitFn();
  const committedAt = Date.now() - 2500;
  onMessage({ data: {
    ...baseState,
    busy: true,
    status: "Thinking…",
    turnStartedAt: committedAt,
    statusStartedAt: committedAt,
    chat: { ...baseState.chat, itemsKey: "k1", items: [{ kind: "user", key: "u0", text: "First message", chips: [] }] },
  } });
  assert.doesNotMatch(elements.get("transcript").innerHTML, /class="user sending"/);
  assert.match(elements.get("transcript").innerHTML, /class="clock">0:0[23]</);

  // 4. Switching to an idle chat clears timer; switching back restores the real elapsed time.
  onMessage({ data: { ...baseState, chat: { ...baseState.chat, id: "c2", title: "Chat 2", items: [], itemsKey: "k0" } } });
  assert.doesNotMatch(elements.get("transcript").innerHTML, /id="status"/);
  onMessage({ data: {
    ...baseState,
    busy: true,
    status: "Thinking…",
    turnStartedAt: committedAt,
    statusStartedAt: committedAt,
    chat: { ...baseState.chat, itemsKey: "k1", items: [{ kind: "user", key: "u0", text: "First message", chips: [] }] },
  } });
  assert.match(elements.get("transcript").innerHTML, /class="clock">0:0[23]</);

  // 5. Streaming live -> finishing state clears #live and status immediately (single answer, ignores late live delta).
  onMessage({ data: { type: "live", chatId: "c1", text: "Done." } });
  onMessage({ data: {
    ...baseState,
    busy: true,
    finishing: true,
    status: "",
    live: "",
    turnStartedAt: committedAt,
    statusStartedAt: committedAt,
    chat: { ...baseState.chat, itemsKey: "k2", items: [
      { kind: "user", key: "u0", text: "First message", chips: [] },
      { kind: "answer", key: "a1", text: "Done.", chips: [] },
    ] },
  } });
  onMessage({ data: { type: "live", chatId: "c1", append: " late", at: 5 } });
  const finHtml = elements.get("transcript").innerHTML;
  assert.doesNotMatch(finHtml, /id="status"|id="after-live"|id="live"/);
  assert.equal((finHtml.match(/class="answer"/g) || []).length, 1, "finishing renders exactly one authoritative answer");
});

test("run lifecycle step rendering: waiting suppresses Working spinner, running shows live clock, outcomes and escaping stay clean", () => {
  const { onMessage, baseState, elements, doc, sandbox } = panelSession();
  const s = sandbox.window.__solder;
  const transcript = elements.get("transcript");
  /** @type {any[]} */
  const nodes = [];
  transcript.children = nodes;
  doc.createElement = () => {
    const holder = { innerHTML: "", content: { get firstElementChild() { return { html: holder.innerHTML }; } } };
    return holder;
  };
  transcript.appendChild = (/** @type {any} */ node) => { nodes.push(node); return node; };
  transcript.replaceChild = (/** @type {any} */ fresh, /** @type {any} */ old) => { const idx = nodes.indexOf(old); if (idx >= 0) nodes[idx] = fresh; return old; };
  const rendered = () => nodes.map((n) => n.html).join("") || transcript.innerHTML;

  // Duration formatting (sub-second runDuration + no 1:60 rollover).
  assert.equal(s.runDuration(40), "<0.1s");
  assert.equal(s.runDuration(340), "0.3s");
  assert.equal(s.runDuration(59_600), "1:00");
  assert.equal(s.runDuration(119_600), "2:00");
  assert.equal(s.elapsed(200, false), "");
  assert.equal(s.elapsed(200, true), "0s");
  assert.equal(s.elapsed(65_000, true), "1:05");

  // Waiting for approval: step shows explanation + "Waiting for approval" without a timer, and #status spinner is suppressed.
  onMessage({ data: baseState({
    busy: true, status: "",
    approvals: [{ id: "ap1", name: "run", label: "Run Get-Date", command: "Get-Date", explanation: "Show local date.", reason: "Ask", cwd: "pkg", chatId: "c1", repeatable: true }],
    chat: { id: "c1", title: "Test", itemsKey: "r-wait", tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000, items: [
      { kind: "step", id: "c1", name: "run", label: "Run Get-Date", explanation: "Show **local** date & <script>x</script>.", commandPreview: "Get-Date", pending: true, running: false, hasOutput: true, runState: "approval", runStatus: "Waiting for approval" },
    ] },
  }) });
  const waitHtml = rendered();
  assert.match(waitHtml, /class="step waiting run-approval run-step"/);
  assert.match(waitHtml, /Show \*\*local\*\* date &amp; &lt;script&gt;x&lt;\/script&gt;\./);
  assert.doesNotMatch(waitHtml, /<script>/);
  assert.match(waitHtml, /Waiting for approval/);
  assert.doesNotMatch(waitHtml, /class="time"|id="status"/, "no run timer or misleading Working spinner while waiting for approval");

  // Running: live data-since clock starts at 0s, explanation & compact command shown, no unsolicited raw output.
  const since = Date.now() - 2200;
  onMessage({ data: baseState({
    busy: true, status: "", approvals: [],
    chat: { id: "c1", title: "Test", itemsKey: "r-run", tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000, items: [
      { kind: "step", id: "c1", name: "run", label: "Run Get-Date", explanation: "Show local date.", commandPreview: "Get-Date", pending: true, running: true, since, hasOutput: true, runState: "running", runStatus: "Running · remembered" },
    ] },
  }) });
  const runHtml = rendered();
  assert.match(runHtml, /class="step running run-step"/);
  assert.match(runHtml, /Running · remembered/);
  assert.match(runHtml, /data-since=".*" data-zero="1">2s<\/span>/);
  assert.match(runHtml, /class="step-cmd" dir="ltr">Get-Date<\/span>/);
  assert.doesNotMatch(runHtml, /<pre class="out"/);

  // Settled outcomes: ok, failed, stopped (neutral), declined (neutral, no time), detached, and blank-explanation fallback.
  const okStep = s.step({ kind: "step", id: "s1", name: "run", label: "Run Get-Date", explanation: "Show local date.", commandPreview: "Get-Date", pending: false, failed: false, hasOutput: true, ms: 340, runOutcome: "ok", runStatus: "Done" });
  assert.match(okStep, /class="step ok run-step"/);
  assert.match(okStep, />Done<\/span><span class="time" title="Command run time">0\.3s<\/span>/);
  const failStep = s.step({ kind: "step", id: "s2", name: "run", label: "Run exit 2", explanation: "Verify math.", commandPreview: "exit 2", pending: false, failed: true, hasOutput: true, ms: 1200, runOutcome: "failed", runStatus: "Failed · exit 2" });
  assert.match(failStep, /class="step failed run-step"/);
  assert.match(failStep, /Failed · exit 2/);
  assert.match(failStep, />1\.2s<\/span>/);
  const stopStep = s.step({ kind: "step", id: "s3", name: "run", label: "Run sleep", explanation: "Wait for server.", commandPreview: "sleep", pending: false, failed: true, hasOutput: true, ms: 4100, runOutcome: "stopped", runStatus: "Stopped · background process may still be running" });
  assert.match(stopStep, /class="step neutral run-step"/);
  assert.match(stopStep, /Stopped · background process may still be running/);
  assert.equal(s.isRealStepFailure({ kind: "step", failed: true, pending: false, runOutcome: "stopped", summary: "Run sleep · The command was stopped by the user." }), false);
  const decStep = s.step({ kind: "step", id: "s4", name: "run", label: "Run echo hi", pending: false, failed: true, hasOutput: true, ms: null, runOutcome: "declined", runStatus: "Declined" });
  assert.match(decStep, /class="step neutral run-step"/);
  assert.match(decStep, />Run echo hi<\/span>/);
  assert.doesNotMatch(decStep, /class="step-cmd"|class="time"/, "blank explanation uses fallback label without duplicating command or showing a run time");

  const skipped = s.step({ kind: "step", name: "edit_file", id: "s5", failed: true, runOutcome: "skipped", summary: "Not run: edit_file app.js" });
  assert.match(skipped, /class="step neutral"/);
  assert.doesNotMatch(skipped, /Failed:/);

  // Collapsed turn fold labels distinguish genuine failures from stopped, declined, and skipped/not-run steps.
  const summary = (/** @type {any} */ item) => s.foldHtml({ changes: 0, failed: 0, worked: 0, items: [], ...item }).replace(/<[^>]+>/g, "");
  assert.equal(summary({ id: "t1", steps: 3, failed: 1, declined: 1, worked: 5000 }), "3 steps · 1 failed · 1 declined · Worked for 5s");
  assert.equal(summary({ id: "t2", steps: 1, stopped: 1 }), "1 step · stopped");
  assert.equal(summary({ id: "t3", steps: 3, changes: 1, declined: 1, notRun: 1 }), "3 steps · 1 change · 1 declined · 1 not run");
  assert.equal(summary({ id: "t4", steps: 1, failed: 1 }), "1 step · 1 failed");
});

test("UI fixes (items 18, 19, 20): Scratch controls update in place, finished banner dismisses, onboarding limits/labels and attachment-only Send", () => {
  const { elements, onMessage, baseState, posted, clickDocument } = panelSession();
  const transcript = elements.get("transcript");
  // Stub querySelector(".settings") so live Settings updates hit the incremental path unless shape changes.
  transcript.querySelector = (/** @type {string} */ sel) => sel === ".settings" && transcript.innerHTML.includes('class="setup settings') ? {} : null;

  const baseSettings = (/** @type {any} */ more = {}) => ({
    tab: "advanced", tabSeq: 1, endpoint: "https://example.invalid/v1", hasKey: true, models: [], model: "model-a",
    docs: [], orgDocs: [], kinds: [], skills: [], skillsFolders: [], orgSkills: [], skillsHome: "skills",
    scratchDefault: "C:\\default\\scratch", scratchFolder: "", instructionFiles: "AGENTS.md", rules: "", orgRules: "",
    modelFilter: "", toolModels: "", embeddingModel: "", embeddingsCache: "", effort: "low", promptCaching: "auto",
    compactAt: 100000, maxRounds: 0, assistMaxRounds: 60, assistCarryTokens: 200000, assistSessionBlock: "",
    storageLimit: 5, embedBudget: 250000, embedRate: 250000, docsSearch: "keyword", notifyWhenAway: "on",
    autoPreview: "on", version: "0.12.4", access: "read", locked: {}, ...more,
  });

  // Item 18: Scratch folder uses actions-row + link-button and toggles Reset to default live without leaving Advanced.
  onMessage({ data: baseState({ settings: baseSettings({ scratchFolder: "" }) }) });
  assert.match(transcript.innerHTML, /<div class="actions-row"><button class="link-button" data-sact="pickScratchFolder">Browse…<\/button><\/div>/);
  assert.doesNotMatch(transcript.innerHTML, /clearScratchFolder/);
  onMessage({ data: baseState({ settings: baseSettings({ scratchFolder: "C:\\Work\\scratch" }) }) });
  assert.match(transcript.innerHTML, /<button class="link-button" data-sact="clearScratchFolder">Reset to default<\/button>/);
  onMessage({ data: baseState({ settings: baseSettings({ scratchFolder: "" }) }) });
  assert.doesNotMatch(transcript.innerHTML, /clearScratchFolder/);

  // Item 20a: Guided setup shows configured limits (unlimited default + custom) and "Settings → Skills".
  const setupModels = [{ id: "m-tool", name: "Tool M", assist: false }, { id: "m-assist", name: "Assist M", assist: true }];
  onMessage({ data: baseState({ setup: { step: "model", steps: ["endpoint", "key", "model", "done"], models: setupModels, model: "m-tool", docs: [], rules: "", maxRounds: 0, assistMaxRounds: 60 } }) });
  assert.match(transcript.innerHTML, /Unlimited steps by default/);
  assert.doesNotMatch(transcript.innerHTML, /30 steps a message/);
  onMessage({ data: baseState({ setup: { step: "model", steps: ["endpoint", "key", "model", "done"], models: setupModels, model: "m-tool", docs: [], rules: "", maxRounds: 25, assistMaxRounds: 45 } }) });
  assert.match(transcript.innerHTML, /25 steps a message/);
  assert.match(transcript.innerHTML, /45 steps a message/);
  onMessage({ data: baseState({ setup: { step: "done", steps: ["endpoint", "key", "model", "done"], endpoint: "https://example.invalid/v1", hasKey: true, models: setupModels, model: "m-tool", docs: [], rules: "", skills: 0, readOnly: true } }) });
  assert.match(transcript.innerHTML, /Settings → Skills\./);
  assert.doesNotMatch(transcript.innerHTML, /Your skills/);

  // Item 20b: Attachment-only Send state removes .idle when an attachment exists and restores .idle when removed,
  // and attachment chip token labels singularize "~1 token" vs "~2 tokens".
  elements.get("input").value = "";
  onMessage({ data: baseState({ attachments: [] }) });
  assert.equal(elements.get("send").classList.contains("idle"), true, "empty draft with no attachments is idle");
  onMessage({ data: baseState({ attachments: [
    { id: "a1", label: "one.txt", tokens: 1 },
    { id: "a2", label: "two.txt", tokens: 2 },
  ] }) });
  assert.equal(elements.get("send").classList.contains("idle"), false, "attachment-only draft enables Send");
  const chipsHtml = elements.get("chips").innerHTML;
  assert.match(chipsHtml, /~1 token</, "1-token attachment uses singular label");
  assert.doesNotMatch(chipsHtml, /~1 tokens/, "1-token attachment never renders plural tokens");
  assert.match(chipsHtml, /about 1 token with your message/, "1-token tooltip uses singular");
  assert.match(chipsHtml, /~2 tokens</, "2-token attachment uses plural label");
  onMessage({ data: baseState({ attachments: [] }) });
  assert.equal(elements.get("send").classList.contains("idle"), true, "removing last attachment restores idle");

  // Item 19: Finished background-chat banner renders Dismiss and posts dismissAway without switching chats.
  onMessage({ data: baseState({ elsewhere: { id: "bg-1", title: "Background Job", done: true, problem: "", count: 1 } }) });
  assert.match(elements.get("banner").innerHTML, /data-open="bg-1">Open it<\/button><button class="quiet" data-dismiss-away="bg-1">Dismiss<\/button>/);
  posted.length = 0;
  clickDocument({ target: { closest: (/** @type {string} */ sel) => sel.includes("data-dismiss-away") ? { dataset: { dismissAway: "bg-1" }, hasAttribute: () => false, matches: () => false } : null } });
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ type: "dismissAway", id: "bg-1" }]);
});

test("Brain inline editor survives Settings redraw and failed background overview refresh with draft intact", () => {
  const { baseState } = panelSession();
  const source = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");
  /** @type {Map<string, any>} */
  const els = new Map();
  const mk = () => {
    const classes = new Set();
    /** @type {any} */
    const bag = {
      textContent: "", innerHTML: "", value: "", disabled: false, title: "", children: [], style: { setProperty() {} }, dataset: {},
      className: "",
      get firstChild() { return bag.innerHTML ? {} : null; },
      classList: {
        toggle(/** @type {string} */ c, /** @type {boolean} */ force) { if (force === undefined ? !classes.has(c) : force) classes.add(c); else classes.delete(c); },
        add(/** @type {string} */ c) { classes.add(c); },
        remove(/** @type {string} */ c) { classes.delete(c); },
        contains(/** @type {string} */ c) { return classes.has(c); },
      },
      setAttribute() {}, removeAttribute() {}, focus() {}, addEventListener() {},
      querySelectorAll: () => [], querySelector: () => null, closest: () => null, contains: () => false,
    };
    return new Proxy(bag, {
      get(target, key) {
        if (key in target) return target[/** @type {string} */ (key)];
        if (key === Symbol.iterator) return function* () {};
        return (/** @type {any} */ target)[/** @type {string} */ (key)] = () => mk();
      },
    });
  };
  const d = Object.assign(mk(), { activeElement: null });
  d.getElementById = (/** @type {string} */ id) => { if (!els.has(id)) els.set(id, mk()); return els.get(id); };
  d.body = mk();
  d.createTreeWalker = () => ({ nextNode: () => false });
  const tr = d.getElementById("transcript");
  /** @type {((e: any) => void)[]} */
  const trClicks = [];
  /** @type {((e: any) => void)[]} */
  const trKeydowns = [];
  tr.addEventListener = (/** @type {string} */ type, /** @type {any} */ fn) => {
    if (type === "click") trClicks.push(fn);
    else if (type === "keydown") trKeydowns.push(fn);
  };
  /** @type {(e: any) => void} */
  let msgHandler = () => {};
  /** @type {any[]} */
  const postedMsgs = [];
  const sb = /** @type {any} */ ({
    acquireVsCodeApi: () => ({ getState: () => ({}), setState() {}, postMessage(/** @type {any} */ m) { postedMsgs.push(m); } }),
    document: d, NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0, setTimeout: () => 1, clearTimeout() {}, console, performance: { now: () => 0 },
  });
  sb.window = sb;
  sb.window.addEventListener = (/** @type {string} */ n, /** @type {any} */ fn) => { if (n === "message") msgHandler = fn; };
  sb.window.matchMedia = () => ({ matches: false });
  sb.window.innerHeight = 800;
  vm.runInNewContext(source, sb, { filename: "panel.js" });

  const memSettings = (/** @type {any} */ more = {}) => ({
    tab: "memory", tabSeq: 1, endpoint: "https://example.invalid/v1", hasKey: true, models: [], model: "model-a",
    docs: [], orgDocs: [], kinds: [], skills: [], skillsFolders: [], orgSkills: [], skillsHome: "skills",
    scratchDefault: "C:\\default\\scratch", scratchFolder: "", instructionFiles: "AGENTS.md", rules: "", orgRules: "",
    modelFilter: "", toolModels: "", embeddingModel: "", embeddingsCache: "", effort: "low", promptCaching: "auto",
    compactAt: 100000, maxRounds: 0, assistMaxRounds: 60, assistCarryTokens: 200000, assistSessionBlock: "",
    storageLimit: 5, embedBudget: 250000, embedRate: 250000, docsSearch: "keyword", notifyWhenAway: "on",
    autoPreview: "on", version: "0.12.4", access: "write", locked: {},
    automaticMemory: true, brainFolder: "", brainRecall: true, brainAutoReview: true, brainEmbed: false, ...more,
  });
  const brainHdr = { mode: "ready", label: "On", pendingCount: 0, context: "brain|c1|", revision: 1 };

  // 1. Open Settings -> Memory and load overview
  msgHandler({ data: baseState({ brain: brainHdr, settings: memSettings() }) });
  msgHandler({ data: { type: "brainUI", action: "overview", ok: true, enabled: true, consented: true, readOnly: false, folder: "C:\\brain", isDefaultFolder: true, hasProject: false, pages: [], pendingCount: 0, legacy: { show: false } } });

  // 2. Click "+ New" and type draft title + body
  const newBtn = { dataset: { brain: "new" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? newBtn : null };
  for (const fn of trClicks) fn({ target: newBtn });
  assert.match(d.getElementById("memory-page").innerHTML, /id="brain-ed-title"/);
  d.getElementById("brain-ed-title").value = "Unsaved Architecture Draft";
  d.getElementById("brain-ed-body").value = "Important unsaved body content.";

  // 3. Toggle a Settings control (brainRecall: false) -> Settings rebuilds transcript and empties #memory-page
  d.getElementById("memory-page").innerHTML = "";
  msgHandler({ data: baseState({ brain: brainHdr, settings: memSettings({ brainRecall: false }) }) });
  const afterRedraw = d.getElementById("memory-page").innerHTML;
  assert.match(afterRedraw, /Unsaved Architecture Draft/, "editor stays visible with typed title after Settings redraw");
  assert.match(afterRedraw, /Important unsaved body content\./, "editor keeps typed body after Settings redraw");

  // 4. Failed background overview refresh while editing updates #brain-notice in-place without clobbering editor
  const beforeFailHtml = d.getElementById("memory-page").innerHTML;
  msgHandler({ data: { type: "brainUI", action: "overview", ok: false, error: "Temporary share hiccup" } });
  assert.equal(d.getElementById("memory-page").innerHTML, beforeFailHtml, "editor DOM was not rebuilt/clobbered");
  assert.equal(d.getElementById("brain-notice").textContent, "Temporary share hiccup", "error surfaced non-destructively in #brain-notice");

  // 5. Switching brainFolder to a synthetic UNC path shows Loading state immediately, keeps Choose folder/Reset clickable,
  // drops stale reqId responses, does not spam duplicate overview requests on redraw, and confirms once loaded.
  const uncPath = "\\\\files.invalid\\share\\brain";
  const nextHdr = { mode: "ready", label: "On", pendingCount: 0, context: `${uncPath}|c1|`, revision: 2 };
  const beforeSwitch = postedMsgs.filter((m) => m.type === "brainUI" && m.action === "overview").length;
  msgHandler({ data: baseState({ brain: nextHdr, settings: memSettings({ brainFolder: uncPath, brainFolderDefault: "C:\\default\\brain" }) }) });
  assert.equal(postedMsgs.filter((m) => m.type === "brainUI" && m.action === "overview").length, beforeSwitch + 1, "folder switch sends exactly 1 overview request");
  // Redrawing Settings with the same context & revision (e.g. saved badge update) must NOT spam another overview request!
  msgHandler({ data: baseState({ brain: nextHdr, settings: memSettings({ brainFolder: uncPath, brainFolderDefault: "C:\\default\\brain", saved: "brainFolder" }) }) });
  assert.equal(postedMsgs.filter((m) => m.type === "brainUI" && m.action === "overview").length, beforeSwitch + 1, "Settings redraw with unchanged context/revision does not re-scan SMB");
  assert.match(d.getElementById("transcript").innerHTML, /data-sact="pickBrainFolder"/, "Choose folder remains rendered while loading");
  assert.match(d.getElementById("transcript").innerHTML, /data-sact="resetBrainFolder"/, "Reset to default remains rendered while loading");
  assert.match(d.getElementById("memory-page").innerHTML, /Loading Brain from/, "shows immediate Loading state for new folder");

  // Stale overview response with mismatched reqId is ignored (never restores old folder pages)
  msgHandler({ data: { type: "brainUI", reqId: 1, action: "overview", ok: true, enabled: true, consented: true, readOnly: false, folder: "C:\\old-brain", isDefaultFolder: true, hasProject: false, pages: [{ id: "old", title: "Old", scope: "global", category: "K", updated_at: "2026-01-01" }], pendingCount: 0, legacy: { show: false } } });
  assert.match(d.getElementById("memory-page").innerHTML, /Loading Brain from/, "stale reqId overview ignored");

  // Current overview response confirms folder and page count clearly
  msgHandler({ data: { type: "brainUI", action: "overview", ok: true, enabled: true, consented: true, readOnly: false, folder: uncPath, isDefaultFolder: false, hasProject: false, pages: [{ id: "p1", title: "Shared Page", scope: "global", category: "K", updated_at: "2026-01-01" }], pendingCount: 0, legacy: { show: false } } });
  assert.match(d.getElementById("memory-page").innerHTML, /Using Brain folder \\\\files\.invalid\\share\\brain \(1 page\)/);
  assert.match(d.getElementById("memory-page").innerHTML, /not moved or deleted/i);

  // 6. P1 #5: Delayed read response arriving after clicking + New and typing a draft must NOT clobber the draft!
  const readBtn = { dataset: { brain: "read", id: "p1" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? readBtn : null };
  for (const fn of trClicks) fn({ target: readBtn });
  const readMsg = postedMsgs.filter((m) => m.type === "brainUI" && m.action === "read").at(-1);
  assert.ok(readMsg?.reqId, "read posted with reqId");
  for (const fn of trClicks) fn({ target: newBtn });
  d.getElementById("brain-ed-title").value = "My Fresh Draft";
  d.getElementById("brain-ed-body").value = "Do not overwrite me.";
  msgHandler({ data: { type: "brainUI", reqId: readMsg.reqId, action: "read", ok: true, page: { id: "p1", revision: "00000001-a", title: "Shared Page", scope: "global", category: "K", body: "Old body" } } });
  assert.match(d.getElementById("memory-page").innerHTML, /id="brain-ed-title"/, "editor stayed open after late read response");
  assert.equal(d.getElementById("brain-ed-title").value, "My Fresh Draft", "draft title preserved");

  // 7. P1 #3: When Automatic memory is Off, opening Memory posts 0 overview scans and keeps folder controls rendered & clickable.
  const beforeOff = postedMsgs.filter((m) => m.type === "brainUI" && m.action === "overview").length;
  const offHdr = { mode: "off", label: "Off", pendingCount: 0, context: `${uncPath}|c2|`, revision: 3 };
  msgHandler({ data: baseState({ brain: offHdr, settings: memSettings({ automaticMemory: "off", brainFolder: uncPath, brainFolderDefault: "C:\\default\\brain" }) }) });
  assert.equal(postedMsgs.filter((m) => m.type === "brainUI" && m.action === "overview").length, beforeOff, "Off Memory posts 0 overview scans");
  assert.match(d.getElementById("transcript").innerHTML, /data-sact="pickBrainFolder"/, "Choose folder stays rendered while Off");
  assert.match(d.getElementById("transcript").innerHTML, /data-sact="resetBrainFolder"/, "Reset to default stays rendered while Off");
  assert.match(d.getElementById("memory-page").innerHTML, /Turn on Automatic memory above/i);

  // 8. 0.13.2 QW3: Read-Only empty state omits "+ New" copy, !endpoint links to Connection settings,
  //    historical/archived/conflict revision view shows Restore button instead of Edit/Archive,
  //    Enter in #brain-search triggers immediate list search, and long actions show busy feedback.
  const roHdr = { mode: "readonly", label: "Read-only", pendingCount: 0, context: "C:\\ro-brain|c3|", revision: 4 };
  msgHandler({ data: baseState({ brain: roHdr, settings: memSettings({ automaticMemory: "on", endpoint: "", brainFolder: "C:\\ro-brain" }) }) });
  msgHandler({ data: { type: "brainUI", action: "overview", ok: true, enabled: true, consented: false, hasEndpoint: false, origin: "(not set)", readOnly: true, folder: "C:\\ro-brain", isDefaultFolder: false, hasProject: false, pages: [], pendingCount: 0, legacy: { show: false } } });
  const roHtml = d.getElementById("memory-page").innerHTML;
  assert.doesNotMatch(roHtml, /Create one with \+ New/, "Read-only mode must not reference hidden + New button");
  assert.match(roHtml, /Enable tools to create, edit, or import Brain pages\./, "Read-only hint shown");
  assert.match(roHtml, /data-stab="connection"/, "Missing endpoint banner links to Connection settings");
  assert.doesNotMatch(roHtml, /Confirm gateway/, "No dead Confirm gateway (not set) button when endpoint is empty");

  // Historical revision inspection renders status badge + Restore this revision instead of Edit/Archive
  const rwHdr = { mode: "ready", label: "On", pendingCount: 0, context: "C:\\rw-brain|c4|", revision: 5 };
  msgHandler({ data: baseState({ brain: rwHdr, settings: memSettings({ automaticMemory: "on", endpoint: "https://example.invalid/v1", brainFolder: "C:\\rw-brain" }) }) });
  msgHandler({ data: { type: "brainUI", action: "overview", ok: true, enabled: true, consented: true, hasEndpoint: true, origin: "https://example.invalid", readOnly: false, folder: "C:\\rw-brain", isDefaultFolder: false, hasProject: false, pages: [], pendingCount: 0, legacy: { show: false } } });
  msgHandler({ data: { type: "brainUI", action: "read", ok: true, page: { id: "p1", revision: "00000001-a", current_revision: "00000002-b", action: "Created", isConflict: false, title: "Old Rev", category: "K", scope: "global", body: "Old body", updated_at: "2026-01-01" } } });
  const histHtml = d.getElementById("memory-page").innerHTML;
  assert.match(histHtml, /Historical revision/, "historical revision shows badge");
  assert.match(histHtml, /Restore this revision/, "historical revision shows Restore button");
  assert.doesNotMatch(histHtml, /data-brain="edit"/, "historical revision omits broken Edit button");
  assert.doesNotMatch(histHtml, /data-brain="archive"/, "historical revision omits broken Archive button");

  // Enter on #brain-search triggers immediate list search (replaces dead memory-query handler)
  const beforeSearch = postedMsgs.filter((m) => m.type === "brainUI" && m.action === "list").length;
  let prevented = false;
  for (const fn of trKeydowns) {
    fn({ key: "Enter", target: { id: "brain-search", tagName: "INPUT", value: "needle", blur() {}, closest: () => null }, preventDefault() { prevented = true; } });
  }
  assert.equal(prevented, true);
  assert.equal(postedMsgs.filter((m) => m.type === "brainUI" && m.action === "list").length, beforeSearch + 1, "Enter in #brain-search posts brainUI list");
  assert.equal(postedMsgs.filter((m) => m.type === "brainUI" && m.action === "list").at(-1)?.query, "needle");

  // Busy status & disabled button on long Brain action (rebuildCatalogs) until reply arrives
  const subMaintBtn = { dataset: { brain: "subtab", val: "maintenance" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? subMaintBtn : null };
  for (const fn of trClicks) fn({ target: subMaintBtn });
  const rebuildBtn = { dataset: { brain: "rebuildCatalogs" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? rebuildBtn : null };
  for (const fn of trClicks) fn({ target: rebuildBtn });
  assert.match(d.getElementById("memory-page").innerHTML, /Rebuilding catalogs…/, "shows busy status on rebuildCatalogs");
  assert.match(d.getElementById("memory-page").innerHTML, /data-brain="rebuildCatalogs"[^>]*disabled/, "disables active button while busy");
  msgHandler({ data: { type: "brainUI", action: "rebuildCatalogs", ok: true, notice: "Rebuilt Brain index.md and log.md." } });
  assert.match(d.getElementById("memory-page").innerHTML, /Rebuilt Brain index\.md and log\.md\./, "replaces busy status with reply notice");
  assert.doesNotMatch(d.getElementById("memory-page").innerHTML, /data-brain="rebuildCatalogs"[^>]*disabled/, "re-enables button after reply");

  // 9. 0.13.2 QW3 (P1): Clicking Embed now while typing an unsaved New draft preserves title & body across busy & completion redraws
  const subPagesBtn = { dataset: { brain: "subtab", val: "pages" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? subPagesBtn : null };
  for (const fn of trClicks) fn({ target: subPagesBtn });
  const embHdr = { mode: "ready", label: "On", pendingCount: 0, context: "C:\\emb-brain|c5|", revision: 6 };
  msgHandler({ data: baseState({ brain: embHdr, settings: memSettings({ automaticMemory: "on", brainEmbed: "on", endpoint: "https://example.invalid/v1", brainFolder: "C:\\emb-brain" }) }) });
  msgHandler({ data: { type: "brainUI", action: "overview", ok: true, enabled: true, consented: true, hasEndpoint: true, origin: "https://example.invalid", readOnly: false, folder: "C:\\emb-brain", isDefaultFolder: false, hasProject: false, pages: [], pendingCount: 0, legacy: { show: false } } });
  for (const fn of trClicks) fn({ target: newBtn });
  d.getElementById("brain-ed-title").value = "Draft Kept During Embed";
  d.getElementById("brain-ed-body").value = "Body Kept During Embed";
  const embedBtn = { dataset: { brain: "embedNow" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? embedBtn : null };
  for (const fn of trClicks) fn({ target: embedBtn });
  const duringEmbedHtml = d.getElementById("memory-page").innerHTML;
  assert.match(duringEmbedHtml, /Embedding…/, "shows Embedding… busy status");
  assert.match(duringEmbedHtml, /Draft Kept During Embed/, "typed title preserved on busy redraw");
  assert.match(duringEmbedHtml, /Body Kept During Embed/, "typed body preserved on busy redraw");
  msgHandler({ data: { type: "brainUI", action: "embedNow", ok: true, notice: "Embedded 2 new section(s)." } });
  const afterEmbedHtml = d.getElementById("memory-page").innerHTML;
  assert.match(afterEmbedHtml, /Embedded 2 new section\(s\)\./, "completion notice rendered");
  assert.match(afterEmbedHtml, /Draft Kept During Embed/, "typed title preserved on completion redraw");
  assert.match(afterEmbedHtml, /Body Kept During Embed/, "typed body preserved on completion redraw");

  // 10. 0.13.2 QW3 (P2): Edit saved page -> type -> Embed now -> Cancel restores original saved page values (brainDraft separate from brainActivePage)
  const cancelBtn = { dataset: { brain: "cancelEdit" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? cancelBtn : null };
  for (const fn of trClicks) fn({ target: cancelBtn });
  msgHandler({ data: { type: "brainUI", action: "read", ok: true, page: { id: "saved1", revision: "00000001-a", current_revision: "00000001-a", action: "Created", title: "Saved Title", category: "Notes", scope: "global", summary: "Saved sum", body: "Saved Body", updated_at: "2026-01-01" } } });
  const editBtn = { dataset: { brain: "edit" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? editBtn : null };
  for (const fn of trClicks) fn({ target: editBtn });
  d.getElementById("brain-ed-title").value = "Discarded Title";
  d.getElementById("brain-ed-body").value = "Discarded Body";
  for (const fn of trClicks) fn({ target: embedBtn });
  d.getElementById("brain-ed-body").value = "Discarded Body 2";
  msgHandler({ data: { type: "brainUI", action: "embedNow", ok: true, notice: "Embedded 1 new section(s)." } });
  for (const fn of trClicks) fn({ target: cancelBtn });
  const cancelledViewerHtml = d.getElementById("memory-page").innerHTML;
  assert.match(cancelledViewerHtml, /Saved Title/, "Cancel restores original saved title in viewer");
  assert.match(cancelledViewerHtml, /Saved Body/, "Cancel restores original saved body in viewer");
  assert.doesNotMatch(cancelledViewerHtml, /Discarded Title/, "Discarded draft title not shown after Cancel");
  assert.doesNotMatch(cancelledViewerHtml, /Discarded Body/, "Discarded draft body not shown after Cancel");

  // 11. 0.13.2 QW3 (P2): Start maintenance -> switch to Pages -> New -> type -> maintenance completion & revision refresh preserve draft
  for (const fn of trClicks) fn({ target: subMaintBtn });
  const startMaintBtn = { dataset: { brain: "startMaintenance" }, closest: (/** @type {string} */ s) => s === "[data-brain]" ? startMaintBtn : null };
  for (const fn of trClicks) fn({ target: startMaintBtn });
  for (const fn of trClicks) fn({ target: subPagesBtn });
  for (const fn of trClicks) fn({ target: newBtn });
  d.getElementById("brain-ed-title").value = "Overlapping Maint Draft";
  d.getElementById("brain-ed-body").value = "Typed while maintenance runs";
  // Revision refresh from maintenance finishing + startMaintenance completion reply arrive while typing
  msgHandler({ data: baseState({ brain: { ...embHdr, revision: 7 }, settings: memSettings({ automaticMemory: "on", brainEmbed: "on", endpoint: "https://example.invalid/v1", brainFolder: "C:\\emb-brain" }) }) });
  msgHandler({ data: { type: "brainUI", action: "startMaintenance", ok: true, notice: "Maintenance finished: 1 updated, 0 unchanged/skipped." } });
  const afterMaintHtml = d.getElementById("memory-page").innerHTML;
  assert.match(afterMaintHtml, /Overlapping Maint Draft/, "typed title preserved across overlapping startMaintenance completion & revision refresh");
  assert.match(afterMaintHtml, /Typed while maintenance runs/, "typed body preserved across overlapping startMaintenance completion & revision refresh");
});

test("UI animation polish: keyed .step DOM patching preserves running spinners, fresh>4 keeps d: checkmarks, and CSS micro-interaction invariants hold", () => {
  const s = loadPanel();
  const css = fs.readFileSync(path.join(__dirname, "..", "media", "panel.css"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "..", "media", "panel.js"), "utf8");

  // 1. step() emits data-step-id for keyed patching, .held class (not hollow waiting), and .out-wrap for smooth expansion.
  const runHtml = s.step({ kind: "step", id: "s1", name: "read_file", label: "read_file a.js", pending: true, running: true, since: Date.now() - 2000 });
  assert.match(runHtml, /data-step-id="s1"/);
  const heldHtml = s.step({ kind: "step", id: "s2", name: "read_file", label: "read_file b.js", pending: true, running: false, held: true });
  assert.match(heldHtml, /class="step held"/, "held step uses .held instead of reverting to hollow waiting");
  assert.doesNotMatch(heldHtml, /class="step waiting"/);

  // 2. Keyed patchSteps reuses unchanged running .step element reference when a sibling finishes or live timer ticks.
  /** @param {string} html */
  const parseStepEl = (html) => {
    const id = /data-step-id="([^"]+)"/.exec(html)?.[1] || "";
    const timeMatch = /<span class="time" data-since="([^"]*)">([^<]*)<\/span>/.exec(html);
    const timeNode = timeMatch ? { textContent: timeMatch[2] } : null;
    /** @type {any} */
    const el = {
      dataset: { stepId: id },
      outerHTML: html,
      nextElementSibling: null,
      querySelector: (/** @type {string} */ sel) => sel === ".time[data-since]" ? timeNode : null,
      remove() {
        const idx = el._parent?.children.indexOf(el) ?? -1;
        if (idx >= 0) el._parent.children.splice(idx, 1);
      },
    };
    return el;
  };
  /** @param {any[]} kids */
  const makeStepsContainer = (kids) => {
    /** @type {any} */
    const box = {
      children: [...kids],
      classList: { contains: (/** @type {string} */ c) => c === "steps" },
      get firstElementChild() { return box.children[0] || null; },
      syncLinks() {
        for (let i = 0; i < box.children.length; i++) {
          box.children[i]._parent = box;
          box.children[i].nextElementSibling = box.children[i + 1] || null;
        }
      },
      insertBefore(/** @type {any} */ node, /** @type {any} */ ref) {
        const oldIdx = box.children.indexOf(node);
        if (oldIdx >= 0) box.children.splice(oldIdx, 1);
        const at = ref ? box.children.indexOf(ref) : -1;
        if (at >= 0) box.children.splice(at, 0, node);
        else box.children.push(node);
        box.syncLinks();
      },
      replaceChild(/** @type {any} */ next, /** @type {any} */ prev) {
        const idx = box.children.indexOf(prev);
        if (idx >= 0) box.children[idx] = next;
        box.syncLinks();
      },
      querySelectorAll: () => box.children,
    };
    box.syncLinks();
    return box;
  };

  // Extract patchSteps + seedStepSigs via panel helpers check: verify live spinner element survives sibling completion & timer update.
  const fnSrc = /function stepSig\([\s\S]*?^  function patch\(/m.exec(js)?.[0];
  assert.ok(fnSrc, "keyed patchSteps implementation exists in media/panel.js");
  const { seedStepSigs, patchSteps } = new Function(`${fnSrc.replace(/\n  function patch\($/, "")}\nconst stepSigCache = new WeakMap();\nreturn { seedStepSigs, patchSteps };`)();
  const s1RunT1 = parseStepEl(`<div class="step running" data-step-id="s1"><span class="time" data-since="100">1s</span></div>`);
  const s2RunT1 = parseStepEl(`<div class="step running" data-step-id="s2"><span class="time" data-since="100">1s</span></div>`);
  const mounted = makeStepsContainer([s1RunT1, s2RunT1]);
  seedStepSigs(mounted);

  const s1RunT2 = parseStepEl(`<div class="step running" data-step-id="s1"><span class="time" data-since="100">2s</span></div>`);
  const s2Done = parseStepEl(`<div class="step ok" data-step-id="s2"><span>Done</span></div>`);
  patchSteps(mounted, makeStepsContainer([s1RunT2, s2Done]));
  assert.equal(mounted.children[0], s1RunT1, "still-running s1 keeps exact same DOM node (spinner never resets to 0deg)");
  assert.equal(mounted.children[0].querySelector(".time[data-since]").textContent, "2s", "live timer updates in place");
  assert.equal(mounted.children[1], s2Done, "finished sibling s2 updates cleanly to ok");

  // 3. fresh > 4 during active turn suppresses bulk i: items while preserving d: checkmark animations.
  const entSrc = /const ENTER_MS = 1000;[\s\S]*?^  function replay\(/m.exec(js)?.[0];
  assert.ok(entSrc);
  const { entrances, bornInTranscript } = new Function(`${entSrc.replace(/\n  function replay\($/, "")}\nreturn { entrances, bornInTranscript };`)();
  const fakeEls = Array.from({ length: 6 }, (_, i) => {
    const added = new Set();
    return { dataset: { enter: `i:s${i}` }, classList: { add: (/** @type {string} */ c) => added.add(c), remove: (/** @type {string} */ c) => added.delete(c) }, style: { setProperty() {}, removeProperty() {} }, added };
  });
  const doneAdded = new Set();
  fakeEls.push({ dataset: { enter: "d:s5" }, classList: { add: (/** @type {string} */ c) => doneAdded.add(c), remove: (/** @type {string} */ c) => doneAdded.delete(c) }, style: { setProperty() {}, removeProperty() {} }, added: doneAdded });
  entrances({ querySelectorAll: () => fakeEls }, bornInTranscript, false);
  assert.equal(fakeEls[0].added.has("enter"), false, "bulk fresh>4 i: rows stay quiet");
  assert.equal(doneAdded.has("enter"), true, "d: checkmark pop/draw still animates even when fresh > 4");

  // 4. CSS polish checks: no blur in fadeIn, FADE_MS <= 450, consolidated single prefers-reduced-motion block, .status.fail.enter, .ask-card entrance, scrollable pre.out.
  assert.doesNotMatch(css, /@keyframes fadeIn[\s\S]*?filter:\s*blur/, "streaming fadeIn has no blur filter");
  assert.match(js, /const FADE_MS = 380;/);
  assert.equal((css.match(/@media \(prefers-reduced-motion: reduce\)/g) || []).length, 1, "single consolidated prefers-reduced-motion block");
  assert.match(css, /\.status\.fail\.enter\s*\{[^}]*failShake/);
  assert.match(css, /\.ask-card\s*\{[^}]*animation:\s*rise/);
  assert.match(css, /\.ask-card\.advancing\s*\{[^}]*animation:\s*fromRight/);
  assert.doesNotMatch(css, /#transcript > :is\([^)]*\.steps/, "active .steps excluded from content-visibility: auto");
  assert.doesNotMatch(css, /\.out-wrap\.enter\s*>\s*pre\.out\s*\{[^}]*overflow:\s*hidden/, "P2-4: expanded pre.out never gets overflow: hidden");
  assert.match(css, /\.step \.out-wrap\s*>\s*pre\.out\s*\{[^}]*overflow:\s*auto/, "P2-4: expanded pre.out keeps overflow: auto");

  // 5. P3-2: held step exposes distinct accessible label rather than "Waiting:".
  const heldSrHtml = s.step({ kind: "step", id: "h1", name: "read_file", label: "read_file big.txt", pending: true, running: false, held: true });
  assert.match(heldSrHtml, /class="step held"/);
  assert.match(heldSrHtml, /Finished, waiting for earlier steps: /);

  // 6. P3-1: multi-question #ask-dock preserves sequence state across transient empty approvals frame without leaking drafts.
  assert.match(js, /const midSequenceGap =/);
  assert.match(js, /renderedAskTotal > 1 && renderedAskIndex > 0 && renderedAskIndex < renderedAskTotal/);
});
