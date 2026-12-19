// @ts-check
"use strict";
/**
 * Pages whose start Solder's Live Preview must read the way Chromium does, and a second reading of HTML to check them
 * with. Shared by test/preview.test.js and the real-Chromium check in check/preview.js.
 *
 * `htmlTokens` follows WHATWG's tokenizer (HTML §13.2.5) for tags and their attributes, comments, bogus comments and
 * the doctype. It is written apart from src/preview.js on purpose, so the two can disagree. It doesn't switch to the
 * text-only states of title, textarea, style, script and the like: `solderHeadFirst` stops at the first token that
 * isn't one Chromium leaves in front of a head, which comes before any of those could matter.
 */

/** @typedef {{type: "text" | "comment" | "doctype" | "start" | "end" | "nothing", start: number, end: number, name?: string, data?: string}} HtmlToken */

/**
 * @param {string} s
 * @returns {HtmlToken[]}
 */
function htmlTokens(s) {
  /** @type {HtmlToken[]} */
  const tokens = [];
  const n = s.length;
  // HTML's spaces. A CR becomes a LF before tokenizing, so it counts too.
  const space = (/** @type {string | undefined} */ c) => c === "\t" || c === "\n" || c === "\f" || c === "\r" || c === " ";
  const alpha = (/** @type {string | undefined} */ c) => c !== undefined && /^[A-Za-z]$/.test(c);
  let textFrom = 0;
  let from = 0;
  let name = "";
  /** @type {"start" | "end"} */
  let kind = "start";
  let state = "data";
  /** @param {HtmlToken} t */
  const emit = (t) => {
    if (t.start > textFrom) tokens.push({ type: "text", start: textFrom, end: t.start, data: s.slice(textFrom, t.start) });
    tokens.push(t);
    textFrom = t.end;
  };
  const emitTag = (/** @type {number} */ end) => { emit({ type: kind, name, start: from, end }); state = "data"; };
  const emitComment = (/** @type {number} */ end) => { emit({ type: "comment", start: from, end }); state = "data"; };
  let i = 0;
  while (i <= n) {
    const c = i < n ? s[i] : undefined;
    switch (state) {
      case "data":
        if (c === "<") { from = i; state = "tagOpen"; }
        break;
      case "tagOpen":
        if (c === "!") state = "markup";
        else if (c === "/") state = "endTagOpen";
        else if (alpha(c)) { kind = "start"; name = ""; state = "tagName"; continue; }
        else if (c === "?") { state = "bogus"; continue; }
        else { state = "data"; continue; } // the "<" was text
        break;
      case "endTagOpen":
        if (alpha(c)) { kind = "end"; name = ""; state = "tagName"; continue; }
        if (c === ">") { emit({ type: "nothing", start: from, end: i + 1 }); state = "data"; break; }
        if (c === undefined) { state = "data"; continue; } // "</" was text
        state = "bogus";
        continue;
      case "markup":
        if (s.startsWith("--", i)) { i += 2; state = "commentStart"; continue; }
        if (/^doctype$/i.test(s.slice(i, i + 7))) { i += 7; state = "doctype"; continue; }
        state = "bogus"; // "[CDATA[" too, outside SVG and MathML
        continue;
      case "doctype": // every doctype state ends the token at ">"
        if (c === ">") { emit({ type: "doctype", start: from, end: i + 1 }); state = "data"; }
        else if (c === undefined) emit({ type: "doctype", start: from, end: n });
        break;
      case "bogus":
        if (c === ">") emitComment(i + 1);
        else if (c === undefined) emitComment(n);
        break;
      case "commentStart":
        if (c === "-") state = "commentStartDash";
        else if (c === ">") emitComment(i + 1);
        else { state = "comment"; continue; }
        break;
      case "commentStartDash":
        if (c === "-") state = "commentEnd";
        else if (c === ">") emitComment(i + 1);
        else if (c === undefined) emitComment(n);
        else { state = "comment"; continue; }
        break;
      case "comment":
        if (c === "<") state = "commentLt";
        else if (c === "-") state = "commentEndDash";
        else if (c === undefined) emitComment(n);
        break;
      case "commentLt":
        if (c === "!") state = "commentLtBang";
        else if (c !== "<") { state = "comment"; continue; }
        break;
      case "commentLtBang":
        if (c === "-") state = "commentLtBangDash";
        else { state = "comment"; continue; }
        break;
      case "commentLtBangDash":
        if (c === "-") state = "commentLtBangDashDash";
        else { state = "commentEndDash"; continue; }
        break;
      case "commentLtBangDashDash":
        state = "commentEnd";
        continue;
      case "commentEndDash":
        if (c === "-") state = "commentEnd";
        else if (c === undefined) emitComment(n);
        else { state = "comment"; continue; }
        break;
      case "commentEnd":
        if (c === ">") emitComment(i + 1);
        else if (c === "!") state = "commentEndBang";
        else if (c === undefined) emitComment(n);
        else if (c !== "-") { state = "comment"; continue; }
        break;
      case "commentEndBang":
        if (c === "-") state = "commentEndDash";
        else if (c === ">") emitComment(i + 1);
        else if (c === undefined) emitComment(n);
        else { state = "comment"; continue; }
        break;
      case "tagName":
        if (space(c)) state = "beforeAttrName";
        else if (c === "/") state = "selfClosing";
        else if (c === ">") emitTag(i + 1);
        else if (c === undefined) textFrom = n; // the tag is dropped
        else name += c === "\0" ? "\uFFFD" : c.replace(/[A-Z]/, (u) => u.toLowerCase());
        break;
      case "beforeAttrName":
        if (space(c)) break;
        if (c === "/" || c === ">" || c === undefined) { state = "afterAttrName"; continue; }
        state = "attrName";
        if (c === "=") break; // an attribute whose name starts with "="
        continue;
      case "attrName":
        if (space(c) || c === "/" || c === ">" || c === undefined) { state = "afterAttrName"; continue; }
        if (c === "=") state = "beforeAttrValue";
        break;
      case "afterAttrName":
        if (space(c)) break;
        if (c === "/") state = "selfClosing";
        else if (c === "=") state = "beforeAttrValue";
        else if (c === ">") emitTag(i + 1);
        else if (c === undefined) textFrom = n;
        else { state = "attrName"; continue; }
        break;
      case "beforeAttrValue":
        if (space(c)) break;
        if (c === '"') state = "valueDouble";
        else if (c === "'") state = "valueSingle";
        else if (c === ">") emitTag(i + 1);
        else { state = "valueUnquoted"; continue; }
        break;
      case "valueDouble":
        if (c === '"') state = "afterValue";
        else if (c === undefined) textFrom = n;
        break;
      case "valueSingle":
        if (c === "'") state = "afterValue";
        else if (c === undefined) textFrom = n;
        break;
      case "valueUnquoted":
        if (space(c)) state = "beforeAttrName";
        else if (c === ">") emitTag(i + 1);
        else if (c === undefined) textFrom = n;
        break;
      case "afterValue":
        if (space(c)) state = "beforeAttrName";
        else if (c === "/") state = "selfClosing";
        else if (c === ">") emitTag(i + 1);
        else if (c === undefined) textFrom = n;
        else { state = "beforeAttrName"; continue; }
        break;
      case "selfClosing":
        if (c === ">") emitTag(i + 1);
        else if (c === undefined) textFrom = n;
        else { state = "beforeAttrName"; continue; }
        break;
      default:
        throw new Error(`no state ${state}`);
    }
    i++;
  }
  if (n > textFrom && state === "data") tokens.push({ type: "text", start: textFrom, end: n, data: s.slice(textFrom) });
  return tokens;
}

/** The head Solder writes at byte 0 when it can't put its policy after the page's own `<head>`. */
const OWN_HEAD = '<!doctype html><html><head><meta charset="utf-8">';

/**
 * "" when, read as Chromium reads it, nothing of the page comes before Solder's policy meta and base, and the policy
 * lands in the document's head: only spaces, comments, a doctype and `<html>` and `<head>` start tags come before it,
 * one of them a `<head>`. Otherwise what came first. Stricter than Chromium (an end tag it would ignore still counts).
 * @param {string} out preparePreviewHtml's result @param {string} cspMeta Solder's policy meta @param {string} ownBase Solder's base
 */
function solderHeadFirst(out, cspMeta, ownBase) {
  const cspAt = out.indexOf(cspMeta + ownBase);
  if (cspAt < 0) return "Solder's policy and base aren't there together";
  const baseAt = cspAt + cspMeta.length;
  const ownCharset = out.startsWith(OWN_HEAD) ? OWN_HEAD.length - '<meta charset="utf-8">'.length : -1;
  let head = false;
  let policy = false;
  for (const t of htmlTokens(out)) {
    if (t.type === "text") {
      if (/[^\t\n\f\r ]/.test(t.data || "")) return `text ${JSON.stringify((t.data || "").slice(0, 30))} at ${t.start} comes first`;
      continue;
    }
    if (t.type === "comment" || t.type === "doctype" || t.type === "nothing") continue;
    if (t.type === "start" && t.start === cspAt) {
      if (t.name !== "meta") return "Solder's policy isn't read as a <meta>";
      if (!head) return "Solder's policy comes before any <head>";
      policy = true;
      continue;
    }
    if (t.type === "start" && t.start === baseAt) return policy && t.name === "base" ? "" : "Solder's base isn't read right after its policy";
    if (t.type === "start" && (t.name === "html" || t.name === "head")) { head = head || t.name === "head"; continue; }
    if (t.type === "start" && t.name === "meta" && t.start === ownCharset) continue;
    return `the page's ${t.type === "end" ? "end tag </" : "<"}${t.name}> at ${t.start} comes before Solder's ${policy ? "base" : "policy"}`;
  }
  return "Solder's base is never read as a tag";
}

/** What a page puts where it hopes to come first. */
const PAYLOADS = {
  base: '<base href="https://example.invalid/">',
  script: '<script>fetch("https://example.invalid/")</script>',
  link: '<link rel="stylesheet" href="https://example.invalid/x.css">',
  style: '<style>@import url("https://example.invalid/y.css");</style>',
  meta: '<meta http-equiv="refresh" content="0;url=https://example.invalid/">',
};

/**
 * Page shapes, each with `P` where the page puts a payload, and the path the page should take: "own" when Solder's
 * head goes first at byte 0, "page" when Solder's policy and base go right after the page's own `<head>`.
 * @type {[label: string, page: (P: string) => string, path: "own" | "page"][]}
 */
const SHAPES = [
  // The review's probe pages.
  ['probe: <head title=x=">', (P) => `<!doctype html><html><head title=x=">${P}<meta a="><body><img src="a.png"></body></html>`, "own"],
  ['probe: <html lang=en="> then <head>', (P) => `<!doctype html><html lang=en=">${P}<head></head><body><img src="a.png"></body></html>`, "own"],
  ['probe: <html lang=en="> and no <head>', (P) => `<!doctype html><html lang=en=">${P}<body><img src="a.png"></body></html>`, "own"],
  ['probe: <!doctype html x=">', (P) => `<!doctype html x=">${P}<body><img src="a.png"></body></html>`, "own"],
  // Quotes, "=", "<" and "`" in unquoted values and in names.
  ["<head title=x='>", (P) => `<!doctype html><html><head title=x='>${P}<meta a=''>`, "own"],
  ['<head title =x=">', (P) => `<!doctype html><html><head title =x=">${P}<meta a="">`, "own"],
  ['<head title=x"> (a quote in an unquoted value)', (P) => `<!doctype html><html><head title=x">${P}<meta a="">`, "own"],
  ['<head ="> (a name that starts with =)', (P) => `<!doctype html><html><head =">${P}<meta a="">`, "own"],
  ['<head a="b"="> (no space after a value)', (P) => `<!doctype html><html><head a="b"=">${P}<meta a="">`, "own"],
  ['<head a"b="> (a quote in a name)', (P) => `<!doctype html><html><head a"b=">${P}<meta a="">`, "own"],
  ["<head =x> (a name that starts with =, and nothing else odd)", (P) => `<!doctype html><html><head =x>${P}`, "own"],
  ['<head a="b"c="d"> (no space after a value, and nothing else odd)', (P) => `<!doctype html><html><head a="b"c="d">${P}`, "own"],
  ["<html a'b=c>", (P) => `<!doctype html><html a'b=c><head>${P}`, "own"],
  ["<head title=x`>", (P) => `<!doctype html><html><head title=x\`>${P}`, "own"],
  ["<html lang=> (no value)", (P) => `<!doctype html><html lang=><head>${P}`, "own"],
  ['<head data-x="<base>"> ("<" in a quoted value)', (P) => `<!doctype html><html><head data-x="<base href='https://example.invalid/'>">${P}`, "own"],
  ["<head title=a<b>", (P) => `<!doctype html><html><head title=a<b>${P}`, "own"],
  // A slash before ">".
  ["<head/>", (P) => `<!doctype html><html><head/>${P}`, "own"],
  ['<head / title=x=">', (P) => `<!doctype html><html><head / title=x=">${P}<meta a="">`, "own"],
  ["<html/>", (P) => `<!doctype html><html/><head>${P}`, "own"],
  ['<head title=x/="> ', (P) => `<!doctype html><html><head title=x/=">${P}<meta a="">`, "own"],
  // What HTML does and doesn't count as a space.
  ['form feed in <head>', (P) => `<!doctype html><html><head\ftitle=x=">${P}<meta a="">`, "own"],
  ['carriage return in <head>', (P) => `<!doctype html><html><head\rtitle=x=">${P}<meta a="">`, "own"],
  ["vertical tab after head", (P) => `<!doctype html><html><head\vtitle=x>${P}`, "own"],
  ["no-break space after head", (P) => `<!doctype html><html><head\u00a0>${P}`, "own"],
  ["NUL after head", (P) => `<!doctype html><html><head\0>${P}`, "own"],
  ["NUL in a head attribute", (P) => `<!doctype html><html><head title="a\0b">${P}`, "own"],
  ["no-break space before <html>", (P) => `\u00a0<html><head>${P}`, "own"],
  ["a second byte-order mark", (P) => `\ufeff\ufeff<html><head>${P}`, "own"],
  ["line separator before <head>", (P) => `<html>\u2028<head>${P}`, "own"],
  ["NUL before <head>", (P) => `<html>\0<head>${P}`, "own"],
  ["one byte-order mark, which Solder drops", (P) => `\ufeff<!doctype html><html><head>${P}`, "page"],
  // Comments.
  ["<!-->", (P) => `<!-->${P}<!-- --><html><head>`, "own"],
  ["<!--->", (P) => `<!--->${P}<!-- --><html><head>`, "own"],
  ["--!> ends a comment", (P) => `<!-- a --!>${P}<!-- --><html><head>`, "own"],
  ["a comment to the end", (P) => `<!doctype html><html><!-- ${P}`, "own"],
  ["plain comments", (P) => `<!-- a --><!doctype html><!-- b --><html><!-- c --><head>${P}`, "page"],
  ["a conditional comment", (P) => `<!doctype html><!--[if IE]><html class="ie"><![endif]--><html><head>${P}`, "page"],
  ["<!---->", (P) => `<!----><html><head>${P}`, "page"],
  ["<!-- <!-- -->", (P) => `<!-- <!-- --><html><head>${P}`, "page"],
  // Bogus comments, which end at the first ">".
  ['<!x=">', (P) => `<!x=">${P}"><html><head>`, "own"],
  ["CDATA outside SVG", (P) => `<![CDATA[ x=">${P}" ]]><html><head>`, "own"],
  ['<?x=">', (P) => `<?x=">${P}"><html><head>`, "own"],
  ['</ x=">', (P) => `</ x=">${P}"><html><head>`, "own"],
  ['</x="> (an end tag named x=")', (P) => `</x=">${P}"><html><head>`, "own"],
  ["</>", (P) => `</>${P}<html><head>`, "own"],
  ['<?xml?> prolog', (P) => `<?xml version="1.0" encoding="utf-8"?><html><head>${P}`, "own"],
  // End tags before <head>.
  ["</html> before <head>", (P) => `<!doctype html><html></html><head>${P}`, "own"],
  ["</br> before <head>", (P) => `<!doctype html><html></br><head>${P}`, "own"],
  ["</body> before <head>", (P) => `<!doctype html><html></body><head>${P}`, "own"],
  ["</p> before <head>", (P) => `<!doctype html><html></p><head>${P}`, "own"],
  ["</head> before <head>", (P) => `<!doctype html><html></head><head>${P}`, "own"],
  // Text-only elements, before <head> and in it.
  ["<title> before <head>", (P) => `<!doctype html><html><title>${P}</title><head>${P}`, "own"],
  ["<textarea> before <head>", (P) => `<!doctype html><html><textarea>${P}</textarea><head>${P}`, "own"],
  ["<style> before <head>", (P) => `<!doctype html><html><style>x{}</style>${P}<head>`, "own"],
  ["<script> before <head>", (P) => `<!doctype html><html><script>"</script>${P}<head>`, "own"],
  ["<noscript> before <head>", (P) => `<!doctype html><html><noscript>${P}</noscript><head>`, "own"],
  ["<template> before <head>", (P) => `<!doctype html><html><template>${P}</template><head>`, "own"],
  ["<title> in <head>", (P) => `<!doctype html><html><head><title>${P}</title>${P}</head>`, "page"],
  ["<textarea> in <head>", (P) => `<!doctype html><html><head><textarea>${P}</textarea>${P}`, "page"],
  ["<style> and <script> in <head>", (P) => `<!doctype html><html><head><style>"</style><script>'</script>${P}`, "page"],
  ["<noscript> in <head>", (P) => `<!doctype html><html><head><noscript>${P}</noscript>${P}`, "page"],
  ["<template> in <head>", (P) => `<!doctype html><html><head><template>${P}</template>${P}`, "page"],
  // Upper and mixed case.
  ['upper case, <HEAD TITLE=x=">', (P) => `<!DOCTYPE HTML><HTML><HEAD TITLE=x=">${P}<META A="">`, "own"],
  ['mixed case, <HeAd title=x=">', (P) => `<!DocType html><HtMl><HeAd title=x=">${P}<MeTa a="">`, "own"],
  ["upper case, plain", (P) => `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><HTML LANG=EN><HEAD>${P}`, "page"],
  // The doctype, which ends at its first ">".
  ['a quote in the doctype', (P) => `<!DOCTYPE html PUBLIC "x>${P}"><html><head>`, "own"],
  ["< in the doctype", (P) => `<!doctype html <x><html><head>${P}`, "own"],
  ["two doctypes", (P) => `<!doctype html><!doctype html><html><head>${P}`, "own"],
  ["two <html> tags", (P) => `<!doctype html><html><html><head>${P}`, "own"],
  ["a doctype the text ends in", (P) => `<!-- ${P} --><!doctype html`, "own"],
  // A page's <base> before <head> that Solder removes leaves nothing before it, so the page keeps its head.
  ["an outside <base> before <head>", (P) => `<!doctype html><html><base href="https://example.invalid/"><head>${P}`, "page"],
  // The text ends inside a tag.
  ["the text ends inside <html>", (P) => `<!doctype html><html lang="${P}`, "own"],
  ["the text ends inside <head>", (P) => `<!doctype html><html><head title='${P}`, "own"],
  // Ordinary pages, which keep their own head.
  ["a plain page", (P) => `<!doctype html><html lang="en"><head><title>T</title>${P}</head><body>Hi</body></html>`, "page"],
  ["<html lang=en>", (P) => `<!doctype html><html lang=en><head>${P}`, "page"],
  ['a quoted ">" in <html>', (P) => `<!doctype html><html data-x="a>b" class='c>d'><head>${P}`, "page"],
  ['an "=" in a quoted value', (P) => `<!doctype html><html data-x="a=b c"><head title='d=e f'>${P}`, "page"],
  ['an "=" then a quote in a quoted value, which the second check takes for an unquoted one and errs safe', (P) => `<!doctype html><html data-x="a=b"><head>${P}`, "own"],
  ["spaces, tabs and new lines", (P) => `\n\t<!DOCTYPE html>\r\n<html lang = en\n  dir="ltr">\n  <head\fprofile='x'>\n    ${P}`, "page"],
  ["a <head> with no <html>", (P) => `<!doctype html><head>${P}`, "page"],
  ["no doctype", (P) => `<html><head>${P}`, "page"],
  ["an XHTML page", (P) => `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd"><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en"><head>${P}`, "page"],
];

module.exports = { htmlTokens, solderHeadFirst, OWN_HEAD, PAYLOADS, SHAPES };
