// @ts-check
"use strict";
/**
 * Paste in terminal's wrapper for several lines going into PowerShell as one command (no `vscode`, tested under node).
 *
 * The code goes in as the text of a single-quoted here-string handed to Invoke-Expression:
 *
 *     Invoke-Expression @'
 *     <the code, unchanged>
 *     '@
 *
 * PowerShell reads a single-quoted here-string as plain text up to its closing line: nothing in it is a brace, a
 * quote, an escape, a comment or a variable, so whatever the code holds, the input stays unfinished (and nothing runs)
 * until the wrapper's own last line, which is typed without Enter and waits for yours. Then Invoke-Expression parses
 * the code as a whole (a syntax error runs none of it) and runs it in the session's own scope, so its variables and
 * functions stay, as a dot-sourced script's would. It works in Windows PowerShell 5.1 and PowerShell 7, in Constrained
 * Language Mode too (a script block made with [scriptblock]::Create doesn't: method calls are refused there).
 *
 * Only a line of the code itself can close the here-string early: one that starts with a single quote PowerShell
 * accepts (' ‘ ’ ‚ ‛) followed by `@`. Such code isn't wrapped, nor is code holding a character a PowerShell might take
 * for a line break (CR, U+0085, U+2028, U+2029): it's pasted the old way, after asking.
 */

/** A line that would close the wrapper's here-string: a single quote of any spelling PowerShell accepts, then @. */
const CLOSES_HERE_STRING = /(?:^|\n)['\u2018\u2019\u201a\u201b]@/;
/** Characters that some PowerShell host might read as a line break inside the here-string. */
const LINE_BREAK_LIKE = /[\r\u0085\u2028\u2029]/;

/**
 * The command to type for several lines of PowerShell, or null when the code can't be wrapped safely.
 * @param {string} code @returns {string | null}
 */
function powershellWrap(code) {
  const text = String(code ?? "");
  if (!text || CLOSES_HERE_STRING.test(text) || LINE_BREAK_LIKE.test(text)) return null;
  return `Invoke-Expression @'\n${text}\n'@`;
}

module.exports = { powershellWrap };
