// @ts-nocheck
"use strict";
// Real Chromium webview, real parent edit and Undo. Only the provider, consent and user actions are scripted.
const vscode = require("vscode");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const dir = process.env.SOLDER_CHECK_DIR;
const log = line => fs.appendFileSync(path.join(dir, "visual.log"), line + "\n");
const check = (ok, name) => log((ok ? "PASS " : "FAIL ") + name);
async function until(fn, ms = 14000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !fn()) await new Promise(resolve => setTimeout(resolve, 80));
  if (!fn()) throw new Error("Timed out waiting for " + fn);
}

// First pixel of Chromium's 8-bit RGBA PNG. All PNG filters predict zero here.
function pixel(bytes) {
  if (bytes[24] !== 8 || bytes[25] !== 6) throw new Error("Unexpected pixel format");
  const data = [];
  for (let at = 8; at < bytes.length; at += bytes.readUInt32BE(at) + 12) {
    if (bytes.toString("ascii", at+4, at+8) === "IDAT") data.push(bytes.subarray(at+8, at+8+bytes.readUInt32BE(at)));
  }
  return zlib.inflateSync(Buffer.concat(data)).subarray(1,4).toString("hex");
}

exports.run = async () => {
  log("=== visual");
  let panel;
  try {
    const ext = vscode.extensions.getExtension("gremnar.solder");
    await ext.activate();
    check((await vscode.commands.getCommands(true)).includes("solder.preview.inspect"), "inspect command registered");
    const root = ext.extensionPath;
    const { SolderPanel } = require(path.join(root, "src/panel.js"));
    const { routeKey } = require(path.join(root, "src/visual.js"));
    const cfg = vscode.workspace.getConfiguration("solder");
    await cfg.update("readOnly", false, vscode.ConfigurationTarget.Global);
    await cfg.update("promptCaching", "on", vscode.ConfigurationTarget.Global);
    panel = new SolderPanel({
      secrets: { get: async () => "", store: async () => {}, delete: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
      subscriptions: [], extension: ext, extensionUri: ext.extensionUri,
      globalStorageUri: vscode.Uri.file(path.join(dir, "gs-visual")),
    });
    panel.refreshModels = async () => {};
    panel.chat.model = "model-a";
    panel.chat.titleSource = "user";
    const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const full = path.join(ws, "visual.html");
    const article = path.join(ws, "article.html");
    fs.writeFileSync(article, "<!doctype html><body><p>Sample passage</p><script>" +
      "getSelection().selectAllChildren(document.querySelector('p'))</script></body>");
    panel.attachPaste("existing draft");
    let loaded = false;
    const clean = panel.preview.onClean;
    panel.preview.onClean = info => { loaded = true; clean(info); };
    await panel.openPreviewFile(article);
    await until(() => loaded || panel.preview.currentErrors());
    panel.preview.onClean = clean;
    await panel.addPreviewSelection();
    check(panel.attachments.length === 2 && panel.attachments[0].text === "existing draft"
      && panel.attachments[1].text.endsWith("article.html\nSample passage") && !panel.chat.messages.length,
      "Live Preview selection appends a contextual draft chip without sending");
    panel.attachments = [];
    const original = "<!doctype html><style>body{margin:0}main{height:100px;background:#d02030}</style><main></main><p>caption</p>";
    fs.writeFileSync(full, original);
    const requests = [];
    const endpoint = "https://example.invalid/v1/chat/completions";
    panel.models = [{ name: "A", id: "model-a", vision: true, route: routeKey(endpoint, "model-a") }];
    panel.client = () => ({ endpoint, reply: async ({ model, messages }) => {
      requests.push(messages);
      const images = messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === "image_url") : []);
      const colors = images.map(p => pixel(Buffer.from(p.image_url.url.split(",")[1], "base64")));
      check(model === "model-a" && colors.join() === (requests.length === 1 ? "d02030" : "d02030,209050"),
        "scripted provider sees expected pixels on request " + requests.length + " (" + colors + ")");
      if (requests.length === 1 && colors[0] === "d02030") return { content: "", calls: [
        { id: "edit", name: "edit_file", arguments: JSON.stringify({ path: "visual.html", old_text: "#d02030", new_text: "#209050" }) },
        { id: "read", name: "read_file", arguments: JSON.stringify({ path: "visual.html" }) },
      ] };
      return { content: "Done", calls: [] };
    } });
    panel.openVisualPreview(full);
    const view = panel.preview.visual;
    if (!view) throw new Error("Static Preview did not open");
    await until(() => view.frame?.bytes);
    const frame = view.frame;
    check(pixel(frame.bytes) === "d02030", "HTML and CSS render a red rectangle");
    check(!view.panel.webview.options.localResourceRoots.length && !view.panel.webview.html.includes("caption"),
      "static HTML isolated with empty resource roots and no page markup");
    // Execute keyboard selection and click through the real webview handlers, in this test only.
    view.panel.webview.html = view.panel.webview.html.replace("</script>", `
      const ready = setInterval(() => {
        if (document.getElementById("controls").hidden) return;
        clearInterval(ready);
        document.getElementById("view").dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowRight"}));
        document.getElementById("draft").click();
      }, 50);
    </script>`);
    await until(() => panel.attachments.length > 0);
    check(panel.attachments[0].text.includes("(8, 0) 128×96") && !requests.length,
      "keyboard selection uses canvas coordinates and waits for Send");
    panel.attachments = [];
    view.consent = async () => false;
    await view.stage(frame, { type: "inspect" });
    check(!panel.attachments.length && !requests.length, "decline stores no image and sends nothing");
    view.consent = async () => true;
    await view.stage(frame, { type: "inspect", rect: [2,4,60,30], text: "caption" });
    const marked = panel.attachments.map(a => a.id);
    check(marked.length === 2 && panel.attachments[1].text.includes("caption") && !requests.length, "selection and image wait for Send");
    await panel.send({ text: "unrelated" });
    check(!requests.length && panel.attachments.length === 2, "unrelated actions cannot send the inspection");
    await panel.onMessage({ type: "send", text: "Check the color and revise it to green.", chatId: panel.chat.id, visualIds: marked });
    await until(() => !panel.isChatBusy());
    if (panel.error) log("FAIL " + panel.error.message);
    check(requests.length === 2 && JSON.stringify(requests[0]) === JSON.stringify(requests[1].slice(0,requests[0].length)),
      "two requests with append-only prefix");
    check(requests[1]?.slice(-3).map(m => m.role).join() === "tool,tool,user" && view.frame.token !== frame.token,
      "one fresh frame after all tool results");
    check(panel.change("edit")?.backup && !JSON.stringify(panel.chat).includes("data:image/"), "parent Review backup and image references only");
    await panel.undo("edit");
    await until(() => view.frame?.bytes && pixel(view.frame.bytes) === "d02030");
    check(fs.readFileSync(full, "utf8") === original && requests.length === 2, "parent Undo restores red without another request");
    const svg = path.join(ws, "visual.svg");
    fs.writeFileSync(svg, '<svg width="1024" height="768"><rect width="1024" height="768" fill="#0088ee"/></svg>');
    panel.openVisualPreview(svg);
    const next = panel.preview.visual;
    await until(() => next.frame?.bytes);
    check(pixel(next.frame.bytes) === "0088ee", "blue SVG fills the canvas");
    fs.writeFileSync(svg, "<svg><script>throw Error('unsafe')</script></svg>");
    check(!await next.reload() && !next.frame, "unsupported script refuses the frame instead of reusing old pixels");
    check(requests.length === 2, "no auto-send across reloads");
  } catch (error) { log("!!! " + error.stack); }
  finally {
    panel?.preview.dispose();
    log("=== end");
  }
};
