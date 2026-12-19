// Codex runs command strings through cmd.exe on Windows. Keep paths and argv
// out of that parser entirely. Windows PowerShell 5.1 is part of Windows;
// ProcessStartInfo avoids its legacy native-argument and pipeline conversion.
const options = ' -NoLogo -NoProfile -NonInteractive -EncodedCommand ';
// Hooks run with the session's project as their working directory, and cmd.exe
// looks there before PATH. A bare name would let a repository's powershell.exe
// run in place of the system one, so the interpreter is always a full path.
const legacyPrefix = `powershell.exe${options}`;
const interpreter = String.raw`\System32\WindowsPowerShell\v1.0\powershell.exe`;

function systemRoot() {
  const value = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  return /^[A-Za-z]:(?:\\[\w.() -]+)+$/.test(value) ? value : 'C:\\Windows';
}
/** The full path, quoted for cmd.exe only when it has a space or parenthesis. */
function powershell() {
  const path = systemRoot() + interpreter;
  return /[ ()]/.test(path) ? `"${path}"` : path;
}

function argument(value) {
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
}
// PowerShell ends a single-quoted string at any of its single quotes, the
// typographic U+2018 to U+201B included, and reads two in a row as one, so
// each is doubled. Releases before this doubled only the ASCII quote.
const literal = (value, quotes = /['\u2018-\u201B]/g) => `'${value.replace(quotes, '$&$&')}'`;
const legacyLiteral = (value) => literal(value, /'/g);
function script(parts, quote = literal) {
  const metadata = Buffer.from(JSON.stringify(parts)).toString('base64');
  return [
    `# greatping-argv:${metadata}`,
    "$ErrorActionPreference = 'Stop'",
    '$s = New-Object System.Diagnostics.ProcessStartInfo',
    '$s.UseShellExecute = $false',
    `$s.FileName = ${quote(parts[0])}`,
    `$s.Arguments = ${quote(parts.slice(1).map(argument).join(' '))}`,
    '$p = [System.Diagnostics.Process]::Start($s)',
    '$p.WaitForExit()',
    'exit $p.ExitCode',
  ].join('\n');
}
function encoded(parts, quote) {
  if (!parts.length || !parts[0] || parts.some((part) => part.includes('\0')))
    throw new Error('Invalid Windows hook invocation.');
  return Buffer.from(script(parts, quote), 'utf16le').toString('base64');
}

export function windowsShellCommand(parts) {
  const command = powershell() + options + encoded(parts);
  if (command.length > 8000) throw new Error('The Windows hook invocation is too long.');
  return command;
}

// The interpreter prefixes this module has generated: the full path of Windows
// PowerShell under any system root, quoted or not, or the legacy bare name.
const generated =
  /^(?:"[A-Za-z]:(?:\\[\w.() -]+)+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"|[A-Za-z]:(?:\\[\w.-]+)+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe|powershell\.exe) -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/;

// Ownership inspection must recognize only the exact launcher we generate,
// never a comment attached to an arbitrary command. Legacy strings use the
// existing parser, so upgrades can still inspect and remove old hooks.
export function parseWindowsShellCommand(command) {
  const body = generated.exec(command)?.[1];
  if (body === undefined) return null;
  try {
    const decoded = Buffer.from(body, 'base64').toString('utf16le');
    const metadata = /^# greatping-argv:([A-Za-z0-9+/=]+)\n/.exec(decoded)?.[1];
    if (!metadata) return [];
    const parts = JSON.parse(Buffer.from(metadata, 'base64').toString('utf8'));
    if (!Array.isArray(parts) || !parts.every((part) => typeof part === 'string')) return [];
    // An older release's spelling stays recognizable, so it can be replaced.
    return encoded(parts) === body || encoded(parts, legacyLiteral) === body ? parts : [];
  } catch {
    return [];
  }
}

/** Whether a generated command starts PowerShell by its bare name (older releases). */
export function isLegacyWindowsShellCommand(command) {
  return command.startsWith(legacyPrefix) && (parseWindowsShellCommand(command)?.length ?? 0) > 0;
}
