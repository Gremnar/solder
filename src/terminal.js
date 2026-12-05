// @ts-check
"use strict";
/**
 * Terminal output cleaning, bounded streaming capture, truncation and chip labels for Solder's
 * Terminal Bridge (no `vscode` import: tested directly under Node).
 *
 * Solder still never runs commands or presses Enter. When the user runs a command in VS Code's
 * integrated terminal (especially right after Paste in terminal, or when a command exits non-zero),
 * VS Code's Terminal Shell Integration streams its output here so Solder can surface it as a
 * removable chip above the composer.
 */

/** In-memory capture ceiling while streaming `execution.read()` chunks (head + rolling tail). */
const MAX_CAPTURE_CHARS = 256_000;
/** Default budget for an attached terminal output chip so giant build logs never flood uncached context. */
const DEFAULT_MAX_CHARS = 12_000;
const DEFAULT_HEAD_LINES = 40;
const DEFAULT_TAIL_LINES = 120;
const DEFAULT_MIDDLE_LINES = 36;
/** Wider budget when prompt caching is active (paid uncached once, cached across red -> green iterations). */
const CACHED_MAX_CHARS = 24_000;
const CACHED_HEAD_LINES = 80;
const CACHED_TAIL_LINES = 200;
const CACHED_MIDDLE_LINES = 60;

/** High-signal test/compiler/runtime/PowerShell failure patterns for middle-of-log extraction (linear-time, no nested quantifiers). */
const ERROR_LINE = /^\s*(?:FAIL\b|FAILED\b|✖|✗|×\s|not ok\s+\d+|AssertionError\b|Expected:|Received:|E\s+assert\b|---\s+FAIL:|Error:|ERR!|fatal:|At (?:[A-Za-z]:)?[^:\n]+:\d+ char:\d+|CategoryInfo\s*:|FullyQualifiedErrorId\s*:)|\b(?:error\s+[A-Z]{1,4}\d{3,5}|SyntaxError|TypeError|ReferenceError|RangeError|ModuleNotFoundError|ImportError|Build FAILED|Traceback \(most recent call last\)|Unhandled\b|Exception:|FATAL\b|panic:)/;
const ZERO_ERRORS = /\b(?:0\s+(?:errors?|failures?|failed)|fail\s+0)\b/i;

/** Whether a cleaned terminal line looks like a test failure, compiler error, or exception header. @param {string} line */
function isErrorLine(line) {
  const s = String(line || "");
  if (!s.trim() || ZERO_ERRORS.test(s)) return false;
  return ERROR_LINE.test(s);
}

/** First high-signal error line in cleaned terminal output, capped for chip tooltips ("" when none). @param {string} text */
function extractErrorSummary(text) {
  for (const line of String(text || "").split("\n")) {
    if (!isErrorLine(line)) continue;
    const clean = line.replace(/\s+/g, " ").trim();
    if (clean) return clean.length > 140 ? clean.slice(0, 139) + "…" : clean;
  }
  return "";
}

/** Truncation limits scaled to prompt caching state. @param {string | null | undefined} cacheDiscount */
function terminalLimits(cacheDiscount) {
  return cacheDiscount === "on"
    ? { maxChars: CACHED_MAX_CHARS, headLines: CACHED_HEAD_LINES, tailLines: CACHED_TAIL_LINES, middleLines: CACHED_MIDDLE_LINES }
    : { maxChars: DEFAULT_MAX_CHARS, headLines: DEFAULT_HEAD_LINES, tailLines: DEFAULT_TAIL_LINES, middleLines: DEFAULT_MIDDLE_LINES };
}

/**
 * Extract up to `maxLines` lines of high-signal failure snippets (each hit with -1..+2 context lines, merged, up to
 * 4 blocks) from omitted middle lines so long test/build runs don't lose the real error in the middle.
 * @param {string[]} middle @param {number} maxLines
 */
function extractFailureSnippets(middle, maxLines = DEFAULT_MIDDLE_LINES) {
  if (!middle.length || maxLines <= 0) return { blocks: [], extractedLines: 0 };
  /** @type {[number, number][]} */
  const ranges = [];
  for (let i = 0; i < middle.length; i++) {
    if (!isErrorLine(middle[i])) continue;
    const from = Math.max(0, i - 1);
    const to = Math.min(middle.length - 1, i + 2);
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev[1] + 1) prev[1] = Math.max(prev[1], to);
    else ranges.push([from, to]);
  }
  if (!ranges.length) return { blocks: [], extractedLines: 0 };
  /** @type {{from: number, to: number, lines: string[]}[]} */
  const blocks = [];
  let used = 0;
  for (const [from, to] of ranges) {
    if (blocks.length >= 4 || used >= maxLines) break;
    const room = maxLines - used;
    const end = Math.min(to, from + room - 1);
    const slice = middle.slice(from, end + 1);
    blocks.push({ from, to: end, lines: slice });
    used += slice.length;
  }
  return { blocks, extractedLines: used };
}

/**
 * Strip ANSI / VT100 / VS Code shell-integration escape sequences, resolve bare carriage-return
 * overwrites (progress bars), and drop remaining control characters except newline and tab.
 * @param {string} raw
 */
function stripAnsi(raw) {
  let text = String(raw ?? "");
  // OSC sequences: ESC ] ... (BEL | ESC \) — covers VS Code's 633;* shell integration markers.
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  // DCS / SOS / PM / APC strings: ESC [PX^_] ... ESC \
  text = text.replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, "");
  // CSI sequences: ESC [ params intermediates final
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // 2-byte ESC sequences (charset, keypad, etc.)
  text = text.replace(/\x1b[@-Z\\-_]/g, "");
  // Normalize CRLF first, then collapse bare-CR progress overwrites per line.
  text = text.replace(/\r\n/g, "\n");
  if (text.includes("\r")) {
    text = text.split("\n").map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      // Keep the last non-empty overwrite (or empty if line was deliberately cleared)
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i].length > 0) return parts[i];
      }
      return "";
    }).join("\n");
  }
  // Apply simple backspace pairs before stripping remaining control chars.
  if (text.includes("\b")) {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\b") { if (out.length && out[out.length - 1] !== "\n") out = out.slice(0, -1); }
      else out += ch;
    }
    text = out;
  }
  // Drop remaining non-printable controls (keep \t and \n).
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

/**
 * Create a bounded streaming buffer so a runaway command (e.g. a 50 MB log) never blows up memory.
 * Keeps the first ~35% as `head` and a rolling ~65% window as `tail`.
 */
function createCapture(maxChars = MAX_CAPTURE_CHARS) {
  const headLimit = Math.max(1024, Math.floor(maxChars * 0.35));
  const tailLimit = Math.max(2048, maxChars - headLimit);
  return { head: "", tail: "", headLimit, tailLimit, overflow: false, totalChars: 0 };
}

/**
 * Append one chunk from `execution.read()` into a bounded capture buffer.
 * @param {{head: string, tail: string, headLimit: number, tailLimit: number, overflow: boolean, totalChars: number}} buf
 * @param {string} chunk
 */
function boundedAppend(buf, chunk) {
  const piece = String(chunk ?? "");
  if (!piece) return;
  buf.totalChars += piece.length;
  if (!buf.overflow && buf.head.length < buf.headLimit) {
    const room = buf.headLimit - buf.head.length;
    if (piece.length <= room) { buf.head += piece; return; }
    buf.head += piece.slice(0, room);
    const rest = piece.slice(room);
    buf.tail += rest;
  } else {
    buf.tail += piece;
  }
  if (buf.tail.length > buf.tailLimit) {
    buf.overflow = true;
    buf.tail = buf.tail.slice(buf.tail.length - buf.tailLimit);
  }
}

/**
 * Materialize the text captured so far in a bounded buffer.
 * @param {{head: string, tail: string, overflow: boolean, totalChars: number}} buf
 */
function boundedText(buf) {
  if (!buf.overflow) return buf.head + buf.tail;
  const omitted = Math.max(0, buf.totalChars - buf.head.length - buf.tail.length);
  return `${buf.head}\n… (${omitted.toLocaleString("en-US")} raw characters omitted during capture) …\n${buf.tail}`;
}

/**
 * Clean ANSI escapes and truncate large terminal outputs, preserving head (headers/first errors),
 * tail (final summary/stack trace), and any high-signal failure blocks found in the omitted middle.
 * @param {string} raw
 * @param {{maxChars?: number, headLines?: number, tailLines?: number, middleLines?: number}} [options]
 */
function truncateOutput(raw, { maxChars = DEFAULT_MAX_CHARS, headLines = DEFAULT_HEAD_LINES, tailLines = DEFAULT_TAIL_LINES, middleLines = DEFAULT_MIDDLE_LINES } = {}) {
  const cleaned = stripAnsi(raw);
  // Drop leading/trailing empty lines while preserving internal formatting.
  const rawLines = cleaned.split("\n");
  let start = 0;
  let end = rawLines.length;
  while (start < end && !rawLines[start].trim()) start++;
  while (end > start && !rawLines[end - 1].trim()) end--;
  const lines = rawLines.slice(start, end);
  const totalLines = lines.length;
  if (!totalLines) return { text: "", lines: 0, totalLines: 0, truncated: false, omittedLines: 0, extractedLines: 0, omittedChars: 0 };

  let text = lines.join("\n");
  let truncated = false;
  let omittedLines = 0;
  let extractedLines = 0;
  let omittedChars = 0;

  if (totalLines > headLines + tailLines) {
    const head = lines.slice(0, headLines).join("\n");
    const middle = lines.slice(headLines, totalLines - tailLines);
    const tail = lines.slice(-tailLines).join("\n");
    const found = extractFailureSnippets(middle, middleLines);
    extractedLines = found.extractedLines;
    omittedLines = middle.length - extractedLines;
    if (found.blocks.length) {
      const chunks = [head];
      let cursor = 0;
      for (let idx = 0; idx < found.blocks.length; idx++) {
        const block = found.blocks[idx];
        const gap = block.from - cursor;
        if (idx === 0) {
          chunks.push(`… (${gap > 0 ? `${gap.toLocaleString("en-US")} lines omitted; ` : ""}showing ${extractedLines.toLocaleString("en-US")} failure line${extractedLines === 1 ? "" : "s"} from the middle) …`);
        } else if (gap > 0) {
          chunks.push(`… (${gap.toLocaleString("en-US")} lines omitted) …`);
        }
        chunks.push(block.lines.join("\n"));
        cursor = block.to + 1;
      }
      const after = middle.length - cursor;
      if (after > 0) chunks.push(`… (${after.toLocaleString("en-US")} lines of terminal output omitted) …`);
      chunks.push(tail);
      text = chunks.join("\n");
    } else {
      text = `${head}\n… (${omittedLines.toLocaleString("en-US")} lines of terminal output omitted) …\n${tail}`;
    }
    truncated = true;
  }

  if (text.length > maxChars) {
    const headBudget = Math.max(400, Math.floor(maxChars * 0.35));
    const tailBudget = Math.max(600, Math.floor(maxChars * 0.58));
    let headPart = text.slice(0, headBudget);
    const lastNl = headPart.lastIndexOf("\n");
    if (lastNl > headBudget * 0.6) headPart = headPart.slice(0, lastNl);
    let tailPart = text.slice(text.length - tailBudget);
    const firstNl = tailPart.indexOf("\n");
    if (firstNl >= 0 && firstNl < tailBudget * 0.4) tailPart = tailPart.slice(firstNl + 1);
    omittedChars = Math.max(1, text.length - headPart.length - tailPart.length);
    text = `${headPart}\n… (${omittedChars.toLocaleString("en-US")} characters of terminal output omitted) …\n${tailPart}`;
    truncated = true;
  }

  return { text, lines: text.split("\n").length, totalLines, truncated, omittedLines, extractedLines, omittedChars };
}

/**
 * Format a captured terminal command (or selection) into clean text for chip preview & model context.
 * @param {{command?: string, exitCode?: number, output: string, cwd?: string, selection?: boolean}} info
 */
function formatTerminalText({ command = "", exitCode, output, cwd = "", selection = false }) {
  const header = [];
  const cmd = String(command || "").replace(/\s+/g, " ").trim();
  if (cmd) header.push(`Command: ${cmd.length > 500 ? cmd.slice(0, 497) + "…" : cmd}`);
  if (cwd) header.push(`Folder: ${cwd}`);
  if (typeof exitCode === "number") header.push(`Exit code: ${exitCode}`);
  const body = String(output || "").trim();
  if (!header.length) return body || "(no output)";
  if (selection) return `${header.join("\n")}\n\n${body || "(no output)"}`;
  return `${header.join("\n")}\n\n${body || "(no output)"}`;
}

/**
 * Concise composer chip label for terminal output or selection.
 * @param {{exitCode?: number, lines: number, selection?: boolean}} info
 */
function terminalLabel({ exitCode, lines, selection = false }) {
  const count = `${lines.toLocaleString("en-US")} line${lines === 1 ? "" : "s"}`;
  if (selection) return `Terminal selection · ${count}`;
  if (typeof exitCode === "number" && exitCode !== 0) return `Terminal · exit ${exitCode} · ${count}`;
  if (exitCode === 0) return `Terminal · ok · ${count}`;
  return `Terminal · ${count}`;
}

module.exports = {
  MAX_CAPTURE_CHARS, DEFAULT_MAX_CHARS, DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES, DEFAULT_MIDDLE_LINES,
  CACHED_MAX_CHARS, CACHED_HEAD_LINES, CACHED_TAIL_LINES, CACHED_MIDDLE_LINES,
  stripAnsi, createCapture, boundedAppend, boundedText, isErrorLine, extractErrorSummary, extractFailureSnippets,
  terminalLimits, truncateOutput, formatTerminalText, terminalLabel,
};
