// @ts-check
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { powershellWrap } = require("../src/paste.js");

const RUN = "Write-Output RUNS-EARLY";
const wrap = (/** @type {string} */ code) => `Invoke-Expression @'\n${code}\n'@`;

/**
 * Snippets that got past 0.9.x's brace counting (wrapped in `. { … }`, PowerShell finished the input early and ran
 * code before Enter, without the confirmation), plus the ones the audit found. Each must now be wrapped whole.
 * @type {[string, string][]}
 */
const BYPASSES = [
  ["comment right after }", `if ($true) {}#{\n}\n${RUN}`],
  ["comment right after a string", `$a = "a"#{\n}\n${RUN}`],
  ["comment right after a single-quoted string", `$a = 'a'#{\n}\n${RUN}`],
  ["comment right after a variable", `$a = 1\n$a#{\n}\n${RUN}`],
  ["comment right after a number", `$a = 1#{\n}\n${RUN}`],
  ["argument-mode a=#}", `Write-Output a=#}\n${RUN}`],
  ["argument-mode a[#}", `Write-Output a[#}\n${RUN}`],
  ["argument-mode a]#}", `Write-Output a]#}\n${RUN}`],
  ["U+FEFF before #", `Write-Output a\ufeff#}\n${RUN}`],
  ["braced variable name", `\${a{b} = 1\n}\n${RUN}`],
  ["stop-parsing token", `cmd.exe /c echo --% {\n}\n${RUN}`],
  ["@\" inside a word", `Write-Output foo@"\n" }\n"@ #"\n${RUN}`],
  ["backtick-newline before \"@", `$x = @"\nabc\`\n"@\n{\n"@\n} # "\n${RUN}\n}`],
  ["comment right after a hashtable", `$h = @{}#{\n}\n${RUN}`],
  ["stray ) then two lines", `Write-Output (1))\nGet-Date\n${RUN}`],
  ["stray ) inside an if block", `if ($true) {\n  Write-Output (1))\n}\nGet-Date\n${RUN}`],
  ["curly double quotes", `$a = \u201c{\u201d\n}\n${RUN}`],
  ["curly single quotes", `$a = \u2018{\u2019\n}\n${RUN}`],
  ["subexpression with a nested here-string", `$t = @"\n$(@"\n"@)\n{\n"@\n} #"\n${RUN}\n}`],
];

/** Ordinary snippets, each of which must be wrapped. @type {string[]} */
const ORDINARY = [
  "$n = 1\nif ($n -eq 2) {\n  'two'\n}\nelse {\n  'other'\n}",
  "Get-ChildItem | Where-Object { $_.Length -gt 1kb } | ForEach-Object {\n  $_.Name\n}",
  "try {\n  throw 'x'\n}\ncatch {\n  Write-Warning $_\n}",
  "$body = @\"\nHello $($env:USERNAME), today is $(Get-Date -Format d)\n\"@\nWrite-Host $body",
  "$s = @\"\n  text\n\"@.Trim()\nWrite-Host $s",
  "# Don\u2019t run this twice\nWrite-Host \"Don\u2019t forget\"\nGet-Date",
  "Write-Output '}'\nWrite-Output \"{ not code\"\n}",
  "Get-Date\n  '@ indented, so not a closing line\nGet-Date",
];

test("several lines of PowerShell go in whole, inside a single-quoted here-string for Invoke-Expression", () => {
  for (const code of [...ORDINARY, ...BYPASSES.map(([, code]) => code)]) assert.equal(powershellWrap(code), wrap(code), code);
  // Braces, quotes, comments and escapes are no longer counted: nothing in the code can end the wrapper but a closing line.
  assert.equal(powershellWrap("}\n}\n}"), wrap("}\n}\n}"));
  assert.equal(powershellWrap("Write-Output 'open\nGet-Date"), wrap("Write-Output 'open\nGet-Date"));
});

test("code with a line that would close the here-string, in any quote PowerShell accepts, is not wrapped", () => {
  for (const quote of ["'", "\u2018", "\u2019", "\u201a", "\u201b"]) {
    assert.equal(powershellWrap(`Get-Date\n${quote}@\n${RUN}`), null, `closing line with U+${quote.charCodeAt(0).toString(16)}`);
    assert.equal(powershellWrap(`${quote}@ at the start\nGet-Date`), null);
    assert.equal(powershellWrap(`$x = @'\nhi\n${quote}@\n$x`), null, "a here-string of the code's own ends where the wrapper's would");
  }
  // So code with its own single-quoted here-string asks first (the price of a wrapper nothing else can end).
  assert.equal(powershellWrap("$t = @'\nverbatim $(not expanded)\n'@\n$t"), null);
  // Only at the start of a line: elsewhere it's text.
  assert.equal(powershellWrap("Write-Output \"'@\"\nGet-Date"), wrap("Write-Output \"'@\"\nGet-Date"));
  // Line breaks some PowerShell might read as one: not wrapped.
  for (const ch of ["\r", "\u0085", "\u2028", "\u2029"]) assert.equal(powershellWrap(`Get-Date${ch}'@\n${RUN}`), null);
  assert.equal(powershellWrap(""), null);
});

/** Every PowerShell this machine has: Windows PowerShell, and PowerShell 7 when it's on the PATH (or SOLDER_PWSH). */
function shells() {
  if (process.platform !== "win32") return [];
  const found = [];
  const windows = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (fs.existsSync(windows)) found.push(windows);
  const seven = process.env.SOLDER_PWSH || (process.env.PATH || "").split(path.delimiter).map((dir) => path.join(dir, "pwsh.exe")).find((p) => fs.existsSync(p));
  if (seven && fs.existsSync(seven)) found.push(seven);
  return found;
}

/** A seeded mix of quotes, braces, comments, escapes and closing-line spellings. @param {number} count */
function fuzz(count) {
  let seed = 20261219;
  const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const parts = ["{", "}", "\"", "'", "#", "<#", "#>", "@\"\n", "\n\"@", "@'\n", "\n'@", "\n\u2019@", "'@", "`", "$(", ")", "(",
    "${", "\n", "\n", " ", "a", "=", ";", "--% ", "[", "]", ",", "|", "$a", "@{", "\u201c", "\u2018", "\ufeff", "\t'@"];
  /** @type {string[]} */
  const out = [];
  while (out.length < count) {
    let code = "";
    const length = 3 + Math.floor(next() * 12);
    for (let i = 0; i < length; i++) code += parts[Math.floor(next() * parts.length)];
    code = code.replace(/^\s+|\s+$/g, "");
    if (code.includes("\n") && powershellWrap(code + `\n${RUN}`)) out.push(code + `\n${RUN}`);
  }
  return out;
}

test("PowerShell's own parser: nothing finishes before the wrapper's last line, and the here-string holds the code exactly", { skip: shells().length ? false : "no PowerShell on this machine" }, () => {
  const codes = [...ORDINARY, ...BYPASSES.map(([, code]) => code), ...fuzz(300)];
  // Parse only, nothing runs: each line break is an Enter, and PowerShell takes the input at the first one where the
  // parse has no "incomplete input" error. The data goes in as base64 so no console code page touches it.
  const script = `
    $items = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))
    $out = foreach ($pair in $items) {
      $wrapped = $pair[0]; $code = $pair[1]
      $lines = $wrapped -split "\`n"; $early = -1
      for ($k = 1; $k -lt $lines.Count; $k++) {
        $t = $null; $e = $null
        [void][System.Management.Automation.Language.Parser]::ParseInput(($lines[0..($k - 1)] -join "\`n"), [ref]$t, [ref]$e)
        if (-not @($e | Where-Object { $_.IncompleteInput }).Count) { $early = $k; break }
      }
      $t = $null; $e = $null
      $ast = [System.Management.Automation.Language.Parser]::ParseInput($wrapped, [ref]$t, [ref]$e)
      $s = @($ast.EndBlock.Statements)
      $cmd = if ($s.Count -eq 1 -and $s[0].PipelineElements.Count -eq 1) { $s[0].PipelineElements[0] } else { $null }
      $whole = $null -ne $cmd -and $cmd.GetCommandName() -eq 'Invoke-Expression' -and $cmd.CommandElements.Count -eq 2 -and $cmd.CommandElements[1].Value -ceq $code
      [pscustomobject]@{ early = $early; errors = @($e).Count; whole = $whole }
    }
    ConvertTo-Json -InputObject @($out) -Compress`;
  const input = Buffer.from(JSON.stringify(codes.map((code) => [powershellWrap(code), code])), "utf8").toString("base64");
  for (const shell of shells()) {
    const stdout = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { input, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 24, timeout: 120_000 });
    const results = JSON.parse(stdout.trim());
    assert.equal(results.length, codes.length, shell);
    results.forEach((/** @type {any} */ r, /** @type {number} */ i) => {
      assert.deepEqual([r.early, r.errors, r.whole], [-1, 0, true], `${path.basename(shell)}: ${JSON.stringify(codes[i])}`);
    });
  }
});
