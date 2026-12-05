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

test("a link that isn't http(s) is a path link (no href of its own, so no javascript: or other scheme runs)", () => {
  const html = markdown("[run](javascript:alert(1)) and [file](src/app.js:12)");
  assert.doesNotMatch(html, /href="javascript/);
  assert.match(html, /<a href="#" class="path-link" data-path="javascript:alert\(1">/);
  assert.match(html, /<a href="#" class="path-link" data-path="src\/app.js:12"><code class="path">file<\/code><\/a>/);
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
  assert.match(shell, /<pre class="shell"><button class="paste"[^>]*>Paste in terminal<\/button><button class="copy">Copy<\/button>/);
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

test("attachmentChipHtml renders one-click Fix and Explain buttons on failed terminal chips (respecting readOnly and busy)", () => {
  const errChip = { id: "t1", label: "Terminal · exit 1 · 12 lines", terminal: true, failed: true, peek: "TypeError: boom", tokens: 300, byPath: false };
  const writable = panel.attachmentChipHtml(errChip, { assist: false, busy: false, readOnly: false });
  assert.match(writable, /data-term-act="fix"[^>]*>Fix</);
  assert.match(writable, /data-term-act="explain"[^>]*>Explain</);

  const readOnlyHtml = panel.attachmentChipHtml(errChip, { assist: false, busy: false, readOnly: true });
  assert.doesNotMatch(readOnlyHtml, /data-term-act="fix"/, "Fix button hidden in read-only mode");
  assert.match(readOnlyHtml, /data-term-act="explain"[^>]*>Explain</);

  const busyHtml = panel.attachmentChipHtml(errChip, { assist: false, busy: true, readOnly: false });
  assert.doesNotMatch(busyHtml, /data-term-act=/, "action chips hidden while busy");

  const okChip = { ...errChip, id: "t2", label: "Terminal · ok · 4 lines", failed: false };
  const okHtml = panel.attachmentChipHtml(okChip, { assist: false, busy: false, readOnly: false });
  assert.doesNotMatch(okHtml, /data-term-act=/, "passing terminal chip omits Fix/Explain buttons");
});

test("itemHtml renders an expandable compaction divider with escaped Markdown summary, and a plain note otherwise", () => {
  const compact = panel.itemHtml({ kind: "note", key: "n4", text: "Older messages were summarised here to save tokens.", summary: "Kept `src/app.js` and <script>x</script>." });
  assert.match(compact, /^<details class="note-fold"/);
  assert.match(compact, /<summary class="note"[^>]*><span class="note-label">Older messages were summarised here to save tokens\.<\/span>/);
  assert.match(compact, /<code class="path">src\/app\.js<\/code>/);
  assert.doesNotMatch(compact, /<script>/);
  const plain = panel.itemHtml({ kind: "note", key: "fork", text: "A copy of \"chat\"." });
  assert.match(plain, /^<div class="note"/);
});

test("model button keeps Assist in a separate non-truncating tag, and urgent approvals/errors flush word fade-in immediately", () => {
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
  const doc = makeEl();
  doc.getElementById = (/** @type {string} */ id) => {
    if (!elements.has(id)) elements.set(id, makeEl());
    return elements.get(id);
  };
  doc.body = makeEl();
  doc.createTreeWalker = () => ({ nextNode: () => false });
  /** @type {((e: any) => void) | null} */
  let onMessage = null;
  let nextTimer = 1;
  /** @type {Set<number>} */
  const revealTimers = new Set();
  const sandbox = /** @type {any} */ ({
    document: doc,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    setInterval: () => 0,
    setTimeout: (/** @type {any} */ _fn, /** @type {number} */ ms) => { const id = nextTimer++; if (ms === 30) revealTimers.add(id); return id; },
    clearTimeout: (/** @type {number} */ id) => { revealTimers.delete(id); },
    console,
    performance: { now: () => 0 },
  });
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (/** @type {string} */ name, /** @type {(e: any) => void} */ fn) => { if (name === "message") onMessage = fn; };
  sandbox.window.matchMedia = () => ({ matches: false });
  sandbox.window.innerHeight = 800;
  vm.runInNewContext(source, sandbox, { filename: "panel.js" });
  assert.ok(onMessage, "registered message listener");
  const baseState = (/** @type {any} */ extra = {}) => ({
    type: "state",
    chat: { id: "c1", title: "Test", items: [], tokens: 0, freeTokens: 0, context: 0, assistContext: 0, compactAt: 100_000 },
    chats: [], projectList: [], starters: [], attachments: [], steers: [],
    models: [{ id: "model-a", name: "Long Model Name", assist: true }, { id: "model-a-tools", name: "Long Model Name", assist: false }],
    model: "model-a", defaultModel: "model-a-tools", assist: true, effort: "low", locks: {},
    busy: true, status: "", live: "", approvals: [], error: null, ...extra,
  });
  onMessage({ data: baseState() });
  assert.equal(elements.get("model-name").textContent, "Long Model Name");
  assert.equal(elements.get("model-tag").textContent, "Assist");
  assert.equal(elements.get("model-tag").classList.contains("hidden"), false);

  // Start streaming fade-in (reveal.timer becomes active).
  onMessage({ data: { type: "live", text: "Working on your request right now." } });
  assert.ok(revealTimers.size > 0, "fade-in timer is running");

  // Non-urgent state update defers while reveal.timer is active.
  onMessage({ data: baseState({ assist: false, model: "model-a-tools", live: "Working on your request right now." }) });
  assert.equal(elements.get("model-tag").textContent, "Assist", "non-urgent state deferred behind fade-in");

  // Urgent state with an approval card flushes the fade-in timer and applies immediately.
  onMessage({ data: baseState({ assist: false, model: "model-a-tools", approvals: [{ id: "a1", label: "Edit app.js", reason: "Change", diff: false }] }) });
  assert.equal(revealTimers.size, 0, "fade-in timer flushed on approval");
  assert.equal(elements.get("model-tag").textContent, "", "urgent state applied immediately");
  assert.equal(elements.get("model-tag").classList.contains("hidden"), true);

  // Urgent state with an error also flushes an active fade-in immediately.
  onMessage({ data: { type: "live", text: "Partial reply before error." } });
  assert.ok(revealTimers.size > 0, "fade-in timer active again");
  onMessage({ data: baseState({ busy: false, error: { message: "Stopped.", resumable: true } }) });
  assert.equal(revealTimers.size, 0, "fade-in timer flushed on error");
  assert.equal(elements.get("model-tag").textContent, "Assist");

  // Terminal attachment chip renders with terminal icon and error styling on non-zero exit.
  onMessage({ data: baseState({ busy: false, attachments: [{ id: "t1", label: "Terminal · exit 1 · 12 lines", terminal: true, failed: true, peek: "Command: npm test", tokens: 90, byPath: false }] }) });
  const chipsHtml = elements.get("chips").innerHTML;
  assert.match(chipsHtml, /class="chip on attached terminal terminal-err"/);
  assert.match(chipsHtml, /Terminal · exit 1 · 12 lines/);
});

test("Batch 3 UX: code Save button, Markdown table Copy for Excel + tableToTsv, chatRowHtml dots/snippets, and failedStepLabel", () => {
  const T = "```";
  const jsBlock = markdown(T + "js\nconst x = 1;\n" + T);
  assert.match(jsBlock, /<button class="copy">Copy<\/button><button class="save" data-lang="js"/);
  const psBlock = markdown(T + "powershell\nGet-Date\n" + T);
  assert.match(psBlock, /class="paste"[\s\S]*class="copy"[\s\S]*class="save" data-lang="powershell"/);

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
