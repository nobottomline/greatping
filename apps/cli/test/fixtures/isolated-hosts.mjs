// A disposable HOME does not hide software installed for the whole computer.
// Hide system-wide host candidates in discovery fixtures, without changing
// PATH resolution for the fixture's executables, Node, or the OS tools.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname } from 'node:path';

const stat = fs.statSync;
const list = fs.readdirSync;
const systemApp = /^\/Applications\/[^/]+\.app(?:\/|$)/;
const missing = (what) =>
  Object.assign(new Error(`${what} is outside the detection fixture`), { code: 'ENOENT' });
const bins = new Set(['/opt/homebrew/bin', '/usr/local/bin', dirname(process.execPath)]);
const hosts =
  /^(?:claude|codex|gemini|qwen|copilot|agy|opencode|pi|cursor|codebuddy|kimi|vibe|qoder(?:cli)?(?:cn)?|devin)(?:\.(?:exe|cmd|bat))?$/i;
fs.statSync = (path, ...options) => {
  if (
    typeof path === 'string' &&
    ((bins.has(dirname(path)) && hosts.test(basename(path))) || systemApp.test(path))
  ) {
    if (options[0]?.throwIfNoEntry === false) return undefined;
    throw missing('Host');
  }
  return stat(path, ...options);
};
// Apps installed for the whole computer are not the fixture's either.
fs.readdirSync = (path, ...options) => {
  if (typeof path === 'string' && systemApp.test(path)) throw missing('App');
  return list(path, ...options);
};
const spawn = childProcess.spawnSync;
childProcess.spawnSync = (command, args, ...options) => {
  if (command === process.env.GREATPING_TEST_OPENCODE_COMMAND && args?.[0] === '--version') {
    return { status: 0, stdout: process.env.GREATPING_TEST_OPENCODE_VERSION };
  }
  return spawn(command, args, ...options);
};
syncBuiltinESMExports();
