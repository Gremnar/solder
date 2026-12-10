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

/** High-signal test/compiler/runtime/PowerShell failure patterns (tested on trimmed lines; no overlapping whitespace quantifiers). */
const ERROR_LINE = /^(?:FAIL\b|FAILED\b|✖|✗|×\s|not ok\s+\d+|AssertionError\b|Expected:|Received:|E\s+assert\b|---\s+FAIL:|Error:|ERR!|fatal:|At (?:[A-Za-z]:)?[^:\n]+:\d+ char:\d+|\+\s*(?:CategoryInfo|FullyQualifiedErrorId)\s*:|(?:CategoryInfo|FullyQualifiedErrorId)\s*:)|\b(?:error\s+[A-Z]{1,4}\d{3,5}|The term '[^']+' is not recognized|SyntaxError|TypeError|ReferenceError|RangeError|ModuleNotFoundError|ImportError|Build FAILED|Traceback \(most recent call last\)|Unhandled\b|Exception:|FATAL\b|panic:)/;
const ZERO_ERRORS = /\b(?:0\s+(?:errors?|failures?|failed)|fail\s+0)\b/i;

/** Whether a cleaned terminal line looks like a test failure, compiler error, or exception header. @param {string} line */
function isErrorLine(line) {
  const s = String(line || "").trim();
  if (!s || ZERO_ERRORS.test(s)) return false;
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
 * Forward-only linear scanner that removes OSC (`ESC ] ... (BEL | ESC \)`) and DCS/SOS/PM/APC (`ESC [PX^_] ... ESC \`)
 * escape strings without quadratic backtracking when unterminated escape openers appear in noisy terminal output.
 * @param {string} s
 */
function stripEscapeStrings(s) {
  if (!s.includes("\x1b")) return s;
  let out = "";
  let i = 0;
  let noMoreST = false;
  const n = s.length;
  while (i < n) {
    const esc = s.indexOf("\x1b", i);
    if (esc < 0) { out += s.slice(i); break; }
    out += s.slice(i, esc);
    const next = esc + 1 < n ? s[esc + 1] : "";
    if (next === "]") {
      // OSC: scan forward to BEL (\x07) or ST (ESC \)
      let j = esc + 2;
      let closed = -1;
      while (j < n) {
        const c = s[j];
        if (c === "\x07") { closed = j + 1; break; }
        if (c === "\x1b" && j + 1 < n && s[j + 1] === "\\") { closed = j + 2; break; }
        if (c === "\x1b") break; // malformed/unterminated OSC before another escape
        j++;
      }
      if (closed >= 0) { i = closed; continue; }
      out += "\x1b";
      i = esc + 1;
      continue;
    }
    if (next === "P" || next === "X" || next === "^" || next === "_") {
      if (!noMoreST) {
        const st = s.indexOf("\x1b\\", esc + 2);
        if (st >= 0) { i = st + 2; continue; }
        noMoreST = true;
      }
      out += "\x1b";
      i = esc + 1;
      continue;
    }
    out += "\x1b";
    i = esc + 1;
  }
  return out;
}

/**
 * Strip ANSI / VT100 / VS Code shell-integration escape sequences, resolve bare carriage-return
 * overwrites (progress bars), and drop remaining control characters except newline and tab.
 * @param {string} raw
 */
function stripAnsi(raw) {
  let text = stripEscapeStrings(String(raw ?? ""));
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

  let failureMid = "";
  if (totalLines > headLines + tailLines) {
    const head = lines.slice(0, headLines).join("\n");
    const middle = lines.slice(headLines, totalLines - tailLines);
    const tail = lines.slice(-tailLines).join("\n");
    const found = extractFailureSnippets(middle, middleLines);
    extractedLines = found.extractedLines;
    omittedLines = middle.length - extractedLines;
    if (found.blocks.length) {
      const midChunks = [];
      let cursor = 0;
      for (let idx = 0; idx < found.blocks.length; idx++) {
        const block = found.blocks[idx];
        const gap = block.from - cursor;
        if (idx > 0 && gap > 0) midChunks.push(`… (${gap.toLocaleString("en-US")} lines omitted) …`);
        midChunks.push(block.lines.join("\n"));
        cursor = block.to + 1;
      }
      failureMid = midChunks.join("\n");
      const firstGap = found.blocks[0].from;
      const chunks = [
        head,
        `… (${firstGap > 0 ? `${firstGap.toLocaleString("en-US")} lines omitted; ` : ""}showing ${extractedLines.toLocaleString("en-US")} failure line${extractedLines === 1 ? "" : "s"} from the middle) …`,
        failureMid,
      ];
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
    if (failureMid) {
      const headBudget = Math.max(200, Math.floor(maxChars * 0.25));
      const midBudget = Math.max(300, Math.floor(maxChars * 0.32));
      const tailBudget = Math.max(300, Math.floor(maxChars * 0.36));
      let headPart = text.slice(0, headBudget);
      const lastNl = headPart.lastIndexOf("\n");
      if (lastNl > headBudget * 0.6) headPart = headPart.slice(0, lastNl);
      const midLines = failureMid.split("\n");
      const errIdx = Math.max(0, midLines.findIndex((l) => isErrorLine(l)));
      let midPart = failureMid;
      let keptMidCount = extractedLines;
      if (midPart.length > midBudget) {
        const picked = [midLines[errIdx].slice(0, midBudget)];
        let used = picked[0].length;
        for (let r = 1; errIdx - r >= 0 || errIdx + r < midLines.length; r++) {
          for (const candidate of [errIdx + r, errIdx - r]) {
            if (candidate < 0 || candidate >= midLines.length) continue;
            const ln = midLines[candidate];
            if (used + ln.length + 1 > midBudget) continue;
            if (candidate < errIdx) picked.unshift(ln); else picked.push(ln);
            used += ln.length + 1;
          }
        }
        midPart = picked.join("\n");
        keptMidCount = picked.length;
      }
      let tailPart = text.slice(text.length - tailBudget);
      const firstNl = tailPart.indexOf("\n");
      if (firstNl >= 0 && firstNl < tailBudget * 0.4) tailPart = tailPart.slice(firstNl + 1);
      omittedChars = Math.max(1, text.length - headPart.length - midPart.length - tailPart.length);
      extractedLines = keptMidCount;
      text = `${headPart}\n… (${omittedChars.toLocaleString("en-US")} characters omitted; keeping ${keptMidCount} failure line${keptMidCount === 1 ? "" : "s"}) …\n${midPart}\n…\n${tailPart}`;
    } else {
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
      extractedLines = 0;
    }
    truncated = true;
  }

  return { text, lines: text.split("\n").length, totalLines, truncated, omittedLines, extractedLines, omittedChars };
}

/**
 * Strip a leading shell prompt prefix (PowerShell, cmd.exe, or POSIX) when VS Code's heuristic command extraction
 * or xterm buffer capture includes the prompt alongside the command.
 * @param {string} line @param {string} [cwd]
 */
function stripShellPrompt(line, cwd = "") {
  const text = String(line || "").trimStart();
  if (!text) return "";
  if (cwd) {
    const lower = text.toLowerCase();
    const cwdLow = String(cwd).toLowerCase();
    for (const prefix of [`ps ${cwdLow}>`, `${cwdLow}>`]) {
      if (lower.startsWith(prefix)) {
        const after = text.slice(prefix.length);
        if (!after || /^\s/.test(after)) return after.trimStart();
      }
    }
  }
  // PowerShell prompt: "PS C:\Work\proj> cmd" or "PS > cmd" or "PS Microsoft.PowerShell.Core\FileSystem::...> cmd"
  const ps = /^PS(?:\s+[^>\r\n]*)?>\s+/.exec(text);
  if (ps) return text.slice(ps[0].length);
  // Windows cmd.exe prompt: "C:\Work\proj> cmd" (require whitespace after > and exclude executable paths like C:\bin\foo.exe > out)
  const cmdPrompt = /^([A-Za-z]:\\[^>\r\n]*)>\s+/.exec(text);
  if (cmdPrompt && !/\.(?:exe|bat|cmd|ps1|com)\s*$/i.test(cmdPrompt[1])) return text.slice(cmdPrompt[0].length);
  // POSIX / Git Bash / zsh / WSL prompt: "user@host:~/proj$ cmd", "(venv) ~/proj$ cmd"
  const posix = /^(?:[\w.-]+@[\w.-]+:[^\r\n$#%]*|(?:\([^)]+\)\s+)?(?:~|\/[^\s$#%]*))\s*[$#%]\s+/.exec(text);
  if (posix) return text.slice(posix[0].length);
  return text;
}

/**
 * Clean a command line reported by VS Code Shell Integration.
 * High-confidence (`confidence >= 2`, from OSC 633;E) is kept verbatim. Lower-confidence heuristic values from
 * xterm's buffer have any leading prompt stripped, and if Windows PowerShell glued a command's error output onto the
 * command line (missing OSC 633;E/C), the command and error lines are cleanly separated.
 * @param {string} raw @param {{confidence?: number, cwd?: string}} [options]
 */
function cleanCommandLine(raw, { confidence = 2, cwd = "" } = {}) {
  const cleaned = stripAnsi(raw).trim();
  if (!cleaned) return { command: "", salvagedOutput: "" };
  if (confidence >= 2) return { command: cleaned, salvagedOutput: "" };
  const text = stripShellPrompt(cleaned, cwd).trim();
  if (!text) return { command: "", salvagedOutput: "" };
  // Detect PowerShell error output glued onto a single heuristic line (no newlines, missing 633;C).
  if (!text.includes("\n") && /(?:At (?:line|[A-Za-z]:[^:\n]+|[^:\n]+):\d+ char:\d+|\+\s*CategoryInfo\s*:|\+\s*FullyQualifiedErrorId\s*:)/.test(text)) {
    let command = "";
    let rest = text;
    const colon = text.indexOf(" : ");
    if (colon > 1) {
      const before = text.slice(0, colon);
      const half = before.length / 2;
      if (Number.isInteger(half) && before.slice(0, half) === before.slice(half)) {
        command = before.slice(0, half).trim();
        rest = text.slice(half);
      } else {
        const firstToken = /^(\S+)/.exec(before)?.[1] || "";
        if (firstToken && before.length > firstToken.length && before.endsWith(firstToken)) {
          command = before.slice(0, before.length - firstToken.length).trim();
          rest = text.slice(before.length - firstToken.length);
        }
      }
    }
    let formatted = rest
      .replace(/(?<!\n)(At (?:line|[A-Za-z]:[^:\n]+|[^:\n]+):\d+ char:\d+)/g, "\n$1")
      .replace(/(?<!\n)(\+\s*~+)/g, "\n$1")
      .replace(/\s*(\+\s*(?:CategoryInfo|FullyQualifiedErrorId)\s*:)/g, "\n    $1")
      .replace(/(At (?:line|[A-Za-z]:[^:\n]+|[^:\n]+):\d+ char:\d+)(\+\s+)/g, "$1\n$2");
    formatted = formatted.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim()).join("\n");
    return { command, salvagedOutput: formatted };
  }
  return { command: text, salvagedOutput: "" };
}

/**
 * Parse text returned by VS Code's `copyLastCommandAndLastCommandOutput` (or `copyLastCommandOutput`) into a clean
 * `{ command, output }` pair, stripping duplicated echoed prompt/command header lines.
 * When `outputOnly` is true (from `copyLastCommandOutput`), preserves prompt-shaped output lines unless they echo `command`.
 * @param {string} raw @param {{command?: string, cwd?: string, outputOnly?: boolean}} [options]
 */
function parseBufferCapture(raw, { command = "", cwd = "", outputOnly = false } = {}) {
  const cleaned = stripAnsi(raw);
  const lines = cleaned.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  const kept = lines.slice(start, end);
  if (!kept.length) return { command: String(command || "").trim(), output: "" };

  let cmd = String(command || "").trim();
  if (outputOnly) {
    let idx = 0;
    if (cmd) {
      const firstTrim = kept[0].trim();
      const firstNoPrompt = stripShellPrompt(firstTrim, cwd).trim();
      if (firstTrim === cmd || firstNoPrompt === cmd) idx = 1;
    }
    return { command: cmd, output: kept.slice(idx).join("\n").trim() };
  }
  let idx = 0;

  // Single-line buffer capture (e.g. non-rich PowerShell where output got glued into the command line).
  if (kept.length === 1) {
    const one = cleanCommandLine(kept[0], { confidence: 0, cwd });
    if (one.salvagedOutput) return { command: cmd || one.command, output: one.salvagedOutput };
    const stripped = stripShellPrompt(kept[0], cwd).trim();
    if (stripped !== kept[0].trim()) return { command: cmd || stripped, output: "" };
    if (cmd && kept[0].trim() === cmd) return { command: cmd, output: "" };
    return { command: cmd, output: kept[0] };
  }

  // Line 0 from `copyLastCommandAndLastCommandOutput` is often `n.command` (sometimes with prompt glued on),
  // followed by line 1 echoing the prompt + command (or a wrapped tail of the command).
  const firstTrim = kept[0].trim();
  const firstNoPrompt = stripShellPrompt(firstTrim, cwd).trim();
  const firstHadPrompt = firstNoPrompt !== firstTrim;
  const secondTrim = kept[1].trim();
  const secondNoPrompt = stripShellPrompt(secondTrim, cwd).trim();
  const secondHadPrompt = secondNoPrompt !== secondTrim;

  const wrappedPromptEcho = (/** @type {string} */ line, /** @type {string} */ candidate) =>
    !!candidate && (line.endsWith(`> ${candidate}`) || line.endsWith(`$ ${candidate}`) || line.endsWith(`# ${candidate}`));

  if (cmd && (firstTrim === cmd || firstNoPrompt === cmd)) {
    idx = 1;
  } else if (firstHadPrompt) {
    if (!cmd) cmd = firstNoPrompt;
    idx = 1;
  } else if (secondHadPrompt && (secondNoPrompt === firstTrim || (firstTrim.length >= 2 && secondNoPrompt.startsWith(firstTrim)))) {
    if (!cmd) cmd = secondNoPrompt;
    idx = 1;
  } else if (wrappedPromptEcho(secondTrim, firstTrim)) {
    if (!cmd) cmd = firstTrim;
    idx = 2;
  } else if (firstTrim.length > secondTrim.length && secondTrim.length >= 6 && firstTrim.endsWith(secondTrim)) {
    if (!cmd) cmd = firstTrim;
    idx = 2;
  }

  // Drop echoed prompt+command line (and wrapped echo fragment) immediately after line 0.
  while (idx < kept.length && idx <= 2) {
    const curTrim = kept[idx].trim();
    const curNoPrompt = stripShellPrompt(curTrim, cwd).trim();
    const curHadPrompt = curNoPrompt !== curTrim;
    if (curHadPrompt && (!cmd || curNoPrompt === cmd || (cmd && cmd.startsWith(curNoPrompt)))) {
      if (!cmd) cmd = curNoPrompt;
      idx++;
      continue;
    }
    if (wrappedPromptEcho(curTrim, cmd)) {
      idx++;
      continue;
    }
    // Wrapped echo fragment (e.g. PowerShell 80-col terminal wrapping the tail of the prompt+command onto line 1).
    if (cmd && idx === 1 && curTrim.length >= 3 && curTrim.length <= cmd.length && cmd.endsWith(curTrim)) {
      idx++;
      continue;
    }
    break;
  }

  // Also check if a glued single-line error sat on line 0 and nothing remained after it.
  const bodyLines = kept.slice(idx);
  if (!bodyLines.length) {
    const salvaged = cleanCommandLine(kept[0], { confidence: 0, cwd });
    if (salvaged.salvagedOutput) return { command: cmd || salvaged.command, output: salvaged.salvagedOutput };
  }
  return { command: cmd, output: bodyLines.join("\n").trim() };
}

/** Compact single-line command snippet for composer chips and tooltips ("" when empty). @param {string} command @param {number} [maxChars] */
function shortCommand(command, maxChars = 28) {
  const first = String(command || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
  const clean = first.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxChars ? clean.slice(0, maxChars - 1) + "…" : clean;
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
  const emptyNote = cmd || selection ? "(no output)" : "(command and output were not captured by VS Code shell integration)";
  if (!header.length) return body || emptyNote;
  return `${header.join("\n")}\n\n${body || emptyNote}`;
}

/**
 * Concise composer chip label for terminal output or selection, including the command that ran when known.
 * @param {{command?: string, exitCode?: number, lines: number, selection?: boolean}} info
 */
function terminalLabel({ command = "", exitCode, lines, selection = false }) {
  const count = `${lines.toLocaleString("en-US")} line${lines === 1 ? "" : "s"}`;
  if (selection) return `Terminal selection · ${count}`;
  const cmd = shortCommand(command);
  const head = cmd ? `Terminal · ${cmd}` : "Terminal";
  if (typeof exitCode === "number" && exitCode !== 0) return `${head} · exit ${exitCode} · ${count}`;
  if (exitCode === 0) return `${head} · ok · ${count}`;
  return `${head} · ${count}`;
}

module.exports = {
  MAX_CAPTURE_CHARS, DEFAULT_MAX_CHARS, DEFAULT_HEAD_LINES, DEFAULT_TAIL_LINES, DEFAULT_MIDDLE_LINES,
  CACHED_MAX_CHARS, CACHED_HEAD_LINES, CACHED_TAIL_LINES, CACHED_MIDDLE_LINES,
  stripAnsi, createCapture, boundedAppend, boundedText, isErrorLine, extractErrorSummary, extractFailureSnippets,
  terminalLimits, truncateOutput, stripShellPrompt, cleanCommandLine, parseBufferCapture, shortCommand,
  formatTerminalText, terminalLabel,
};
