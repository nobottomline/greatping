// Canonical plugin launcher. Generated packages carry a byte-identical copy.
// Client state, credentials, transport and host events belong to the CLI.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atLeast, CLI_BELOW, compatibleCli, isRelease, MIN_CLI, parseVersion } from './semver.mjs';
import { parseWindowsShellCommand } from './windows-command.mjs';

const NATIVE_HOSTS = ['opencode', 'pi', 'cursor', 'kilo', 'deepseek-harness'];
const HOSTS = ['claude', 'codex', ...NATIVE_HOSTS];
const ALERTS = ['questions', 'permissions', 'tool-input'];
const MIN_NODE = '22.20.0';
const HOOK_DEADLINE_MS = 8000;

/** A Node release the CLI runs on: stable X.Y.Z only, as `supportsNodeVersion` in the CLI. */
export function supportedNode(version) {
  return isRelease(version) && atLeast(version, MIN_NODE);
}

export function settingsPath(host) {
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : join(homedir(), '.config'));
  return join(base, 'greatping', 'plugins', `${host}.json`);
}

function readJson(path) {
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    // JSON parser errors can quote private values from a user's host settings.
    throw new Error(
      'A plugin or host settings file is unreadable or invalid. Repair it before continuing.',
    );
  }
}

export function readSettings(host) {
  const value = readJson(settingsPath(host));
  if (!value) return null;
  if (
    value.version !== 1 ||
    typeof value.finished !== 'boolean' ||
    !Array.isArray(value.alerts) ||
    value.alerts.some((item) => !ALERTS.includes(item)) ||
    typeof value.launcher?.command !== 'string' ||
    !isAbsolute(value.launcher.command) ||
    !Array.isArray(value.launcher.args) ||
    value.launcher.args.some((arg) => typeof arg !== 'string')
  )
    throw new Error('Plugin settings are invalid. Run configure again.');
  return value;
}

function executable(path) {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function splitPath(path, windows = process.platform === 'win32') {
  if (!windows) return path.split(delimiter);
  // Windows allows double quotes around a PATH entry that contains `;` or spaces.
  const entries = [];
  let current = '';
  let quoted = false;
  for (const ch of path) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (ch === ';' && !quoted) {
      entries.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  entries.push(current);
  return entries;
}

function onPath(name) {
  const windows = process.platform === 'win32';
  const extensions = windows ? ['.exe', '.cmd', ''] : [''];
  const rawPath =
    Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  return splitPath(rawPath, windows)
    .filter((dir) => dir && isAbsolute(dir))
    .flatMap((dir) => extensions.map((ext) => join(dir, `${name}${ext}`)))
    .filter(executable);
}

// Kept identical to `isVersionedPath` in the CLI, which installs the launcher.
function versioned(path) {
  return /[/\\]v?\d+\.\d+\.\d+(?:-(?:rc\.\d+|(?:nightly|v8-canary)\d{8}[0-9a-f]+|main\.g[0-9a-f]+))?[/\\]|fnm_multishells/.test(
    path,
  );
}

// Kept in step with isRunnerCachePath in the CLI. Generated bridges must also
// work standalone, without importing GreatPing or any runtime dependencies.
const YARN_DLX = /[/\\]xfs-[a-f0-9]+[/\\]dlx-\d+(?:[/\\]|$)/i;
export function isRunnerCachePath(path) {
  return (
    /[/\\](?:_npx[/\\][a-f0-9]+[/\\]node_modules|dlx[/\\][0-9a-z]{16,}[/\\](?:[^/\\]+[/\\])?node_modules|\.?bunx-\d+[^/\\]*|bun-node-[a-f0-9-]*)[/\\]/i.test(
      path,
    ) || YARN_DLX.test(path)
  );
}

function temporaryLauncherPath(path) {
  if (isRunnerCachePath(path) || dirname(path) === process.env.BERRY_BIN_FOLDER) return true;
  if (!isAbsolute(path)) return false;
  let target;
  try {
    target = realpathSync(path);
  } catch {
    target = path;
  }
  return (
    isRunnerCachePath(target) ||
    (YARN_DLX.test(process.env.PROJECT_CWD ?? '') && /\.zip[/\\]node_modules[/\\]/i.test(target))
  );
}

function defaultLauncher() {
  const cli = onPath('greatping').find((path) => !versioned(path) && !temporaryLauncherPath(path));
  if (!cli) throw new Error('Install GreatPing globally, then run configure in your terminal.');
  // Keep the bin symlink, which survives npm updates; avoid its versioned target.
  if (/\.(?:m|c)?js$/.test(realpathSync(cli))) {
    const node = onPath('node').find((path) => !versioned(path) && !temporaryLauncherPath(path));
    if (!node) throw new Error('Use a stable Node launcher with --command and --arg.');
    return { command: node, args: [cli] };
  }
  if (/\.cmd$/i.test(cli))
    throw new Error(
      'Use --command with node.exe and --arg with the installed CLI JavaScript file.',
    );
  return { command: cli, args: [] };
}

/**
 * Removes `--input-type` (and its value) from `NODE_OPTIONS` following Node's
 * own quote/escape tokenization so quoted forms (`"--input-type=module"`) are
 * stripped while other flags' quoted values stay intact.
 */
function stripInputType(raw) {
  const tokens = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;
    const start = i;
    let value = '';
    let quote = null;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
          value += raw[i + 1];
          i += 2;
        } else if (ch === quote) {
          quote = null;
          i++;
        } else {
          value += ch;
          i++;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        value += ch;
        i++;
      }
    }
    tokens.push({ text: raw.slice(start, i), value });
  }
  const kept = [];
  for (let j = 0; j < tokens.length; j++) {
    const val = tokens[j].value;
    if (val === '--input-type') {
      j++;
      continue;
    }
    if (val.startsWith('--input-type=')) continue;
    kept.push(tokens[j].text);
  }
  return kept.join(' ');
}

export function childEnvironment(launcher, source = process.env) {
  let existingPath = '';
  let existingNodeOptions;
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase();
    if (upper === 'PATH') {
      if (value) existingPath = existingPath ? `${existingPath}${delimiter}${value}` : value;
      continue;
    }
    if (upper === 'NODE_OPTIONS') {
      if (value !== undefined) existingNodeOptions = value;
      continue;
    }
    if (upper === 'NO_UPDATE_NOTIFIER') continue;
    env[key] = value;
  }
  env.PATH = [
    dirname(launcher.command),
    dirname(process.execPath),
    ...(existingPath ? [existingPath] : []),
  ].join(delimiter);
  env.NO_UPDATE_NOTIFIER = '1';
  // `--input-type` is for evaluated code only: Node refuses to run a file
  // (the CLI) with it, so a host that sets it for its own `node -e` hooks
  // (Codex's) must not hand it on.
  if (existingNodeOptions !== undefined) {
    env.NODE_OPTIONS = existingNodeOptions.includes('--input-type')
      ? stripInputType(existingNodeOptions)
      : existingNodeOptions;
  }
  return env;
}

function cliVersion(launcher, host) {
  if (!executable(launcher.command)) throw new Error('The saved CLI launcher is missing.');
  const result = spawnSync(launcher.command, [...launcher.args, '--version'], {
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 64 * 1024,
    env: childEnvironment(launcher),
    windowsHide: true,
  });
  const version = result.stdout?.trim().replace(/^v/, '') ?? '';
  // The label itself is not echoed: --version output is not ours to print.
  if (result.status === 0 && version && !parseVersion(version))
    throw new Error(
      'The GreatPing CLI reports a version that is not valid SemVer 2.0.0; label builds like <next version>-main.g<commit>.',
    );
  if (result.status !== 0 || !compatibleCli(version))
    throw new Error(`A compatible GreatPing CLI is required (>=${MIN_CLI}, <${CLI_BELOW}).`);
  if (NATIVE_HOSTS.includes(host)) {
    const probe = spawnSync(launcher.command, [...launcher.args, 'adapter-capabilities'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 1024,
      env: childEnvironment(launcher),
      windowsHide: true,
    });
    const capabilities = probe.stdout?.trim().split(',') ?? [];
    if (
      probe.status !== 0 ||
      !capabilities.includes(host) ||
      (['kilo', 'deepseek-harness'].includes(host) && !capabilities.includes('hook-batch'))
    )
      throw new Error(`This CLI does not include native adapters required for ${host}.`);
  }
  return version;
}

function hookSettings(host) {
  return host === 'claude'
    ? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
    : join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json');
}

// Observe legacy CLI handlers only. Never write host settings or trust decisions.
function invocation(handler) {
  if (typeof handler?.command !== 'string') return [];
  if (Array.isArray(handler.args))
    return handler.args.every((arg) => typeof arg === 'string')
      ? [handler.command, ...handler.args]
      : [];
  const windows = parseWindowsShellCommand(handler.command);
  if (windows !== null) return windows;
  const parts = [];
  const pattern = /'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g;
  for (const match of handler.command.matchAll(pattern))
    parts.push(
      match[1] !== undefined
        ? match[1].replace(/'\\''/g, "'")
        : match[2] !== undefined
          ? match[2].replace(/\\"/g, '"')
          : match[3],
    );
  return parts;
}

function legacyHandlers(host) {
  if (NATIVE_HOSTS.includes(host)) return [];
  const settings = readJson(hookSettings(host));
  const journal = readJson(join(dirname(dirname(settingsPath(host))), 'installation.json'));
  if (journal && (journal.version !== 1 || !Array.isArray(journal.assets)))
    throw new Error('Installation ownership is invalid. Repair it before migration.');
  return Object.values(settings?.hooks ?? {}).flatMap((groups) =>
    (Array.isArray(groups) ? groups : []).flatMap((group) =>
      (Array.isArray(group?.hooks) ? group.hooks : []).map(invocation).filter((parts) => {
        const at = parts.indexOf('hook');
        return (
          at > 0 &&
          parts[at + 1] === host &&
          (journal?.assets.some(
            (asset) =>
              asset?.kind === 'hooks' &&
              asset.host === host &&
              asset.path === hookSettings(host) &&
              asset.launcher?.command === parts[0] &&
              Array.isArray(asset.launcher.args) &&
              asset.launcher.args.length === at - 1 &&
              asset.launcher.args.every(
                (arg, index) => typeof arg === 'string' && arg === parts[index + 1],
              ),
          ) ||
            /^greatping(?:\.(?:cmd|exe))?$/i.test(basename(parts[0])) ||
            parts
              .slice(1, at)
              .some(
                (part) =>
                  isAbsolute(part) &&
                  /\.(?:m|c)?js$/.test(part) &&
                  /(?:^|[/\\])greatping(?:[/\\]|$)/.test(part),
              ))
        );
      }),
    ),
  );
}

function mcpConflict(host) {
  if (host === 'cursor')
    return Boolean(readJson(join(homedir(), '.cursor', 'mcp.json'))?.mcpServers?.greatping);
  if (NATIVE_HOSTS.includes(host)) return false;
  if (host === 'claude')
    return Boolean(
      readJson(
        process.env.CLAUDE_CONFIG_DIR
          ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
          : join(homedir(), '.claude.json'),
      )?.mcpServers?.greatping,
    );
  const path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  return existsSync(path) && codexGreatpingServer(readFileSync(path, 'utf8'));
}

// One TOML key: bare, "basic" or 'literal'.
const TOML_KEY = /\s*(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')\s*/y;

/** A basic string's text; escapes JSON does not share are kept as written. */
function basicString(text) {
  try {
    return JSON.parse(`"${text}"`);
  } catch {
    return text;
  }
}

/** The parts of a dotted TOML key (`a . "b"`), or null when it is not one. */
function tomlKeys(text) {
  const keys = [];
  let at = 0;
  for (;;) {
    TOML_KEY.lastIndex = at;
    const match = TOML_KEY.exec(text);
    if (!match) return null;
    keys.push(match[1] ?? (match[2] !== undefined ? basicString(match[2]) : match[3]));
    at = TOML_KEY.lastIndex;
    if (at === text.length) return keys;
    if (text[at] !== '.') return null;
    at++;
  }
}

/** The keys at the top level of the inline table a value starts with, on its line. */
function inlineKeys(value) {
  const keys = [];
  let depth = 0;
  let quote = null;
  // The text of a top-level key being read, or null between a key's `=` and the next `,`.
  let key = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote) {
      if (char === '\\' && quote === '"') {
        if (key !== null) key += value.slice(i, i + 2);
        i++;
        continue;
      }
      if (char === quote) quote = null;
      if (key !== null) key += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      if (key !== null) key += char;
    } else if (char === '{' || char === '[') {
      depth++;
      if (depth === 1) key = char === '{' ? '' : null;
    } else if (char === '}' || char === ']') {
      depth--;
      if (depth === 0) break;
    } else if (depth === 1 && char === ',') key = '';
    else if (depth === 1 && char === '=' && key !== null) {
      const parts = tomlKeys(key);
      if (parts) keys.push(parts[0]);
      key = null;
    } else if (depth === 1 && key !== null) key += char;
  }
  return keys;
}

/**
 * The multi-line string still open after `line` (`"""` or `'''`), given the
 * one open before it. One-line strings and comments are skipped; a basic
 * string's backslash escapes its next character, a literal string's does not.
 */
function openStringAfter(line, open) {
  let quote = open;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote === null) {
      if (char === '#') return null;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        quote = line.slice(i, i + 3);
        i += 2;
      } else if (char === '"' || char === "'") quote = char;
    } else if ((quote === '"""' || quote === '"') && char === '\\') i++;
    else if (quote.length === 1 && char === quote) quote = null;
    else if (quote.length === 3 && line.startsWith(quote, i)) {
      // Up to two quotes of the content may come right before the closing three.
      let end = i;
      while (line[end] === quote[0]) end++;
      quote = null;
      i = end - 1;
    }
  }
  return quote === '"""' || quote === "'''" ? quote : null;
}

/** A line's key and value, split at its first `=` outside quotes; null for no assignment. */
function assignmentOf(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote) {
      if (char === '\\' && quote === '"') i++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return null;
    else if (char === '=') return [line.slice(0, i), line.slice(i + 1)];
  }
  return null;
}

/**
 * Whether Codex's config.toml defines `mcp_servers.greatping` in any form the
 * CLI's TOML parser reads: a table header with spaces or quoted keys, a sub
 * table, an inline table (under `[mcp_servers]` or as `mcp_servers = { … }`),
 * or dotted keys. Line based, so the bridge stays free of dependencies; the
 * lines of a multi-line string, as a value or inside an array, are its text,
 * never keys or tables.
 */
function codexGreatpingServer(text) {
  let table = [];
  let multiline = null;
  const greatping = (keys) => keys?.[0] === 'mcp_servers' && keys[1] === 'greatping';
  for (const line of text.split(/\r?\n/)) {
    if (multiline) {
      multiline = openStringAfter(line, multiline);
      continue;
    }
    const header = /^\s*\[\[?([^\]]*)\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      table = tomlKeys(header[1]) ?? [];
      if (greatping(table)) return true;
      continue;
    }
    const assignment = assignmentOf(line);
    const keys = assignment && tomlKeys(assignment[0]);
    const value = keys ? assignment[1].trim() : line;
    if (keys) {
      const path = [...table, ...keys];
      if (greatping(path)) return true;
      if (path.length === 1 && path[0] === 'mcp_servers' && inlineKeys(value).includes('greatping'))
        return true;
    }
    // A multi-line string opened here: its lines up to the closing quotes are its text.
    multiline = openStringAfter(keys ? assignment[1] : line, null);
  }
  return false;
}

function configure(host, args) {
  let launcher;
  let finished;
  const prefix = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--command' && args[i + 1]) launcher = { command: args[++i], args: prefix };
    else if (arg === '--arg' && args[i + 1]) prefix.push(args[++i]);
    else if (arg === '--finished') finished = true;
    else if (arg === '--no-finished') finished = false;
    else
      throw new Error(
        'Use configure [--command <absolute executable> --arg <argument>] [--finished|--no-finished].',
      );
  }
  if (!launcher && prefix.length) throw new Error('--arg requires --command.');
  launcher ??= defaultLauncher();
  if ([launcher.command, ...launcher.args].some(temporaryLauncherPath))
    throw new Error('Install GreatPing globally, then configure without a package runner cache.');
  if (!isAbsolute(launcher.command) || versioned(launcher.command))
    throw new Error('Choose an absolute launcher that survives runtime updates.');
  const version = cliVersion(launcher, host);
  // Explicit configuration can repair malformed launcher preferences. Valid
  // choices are retained; credentials and native host settings are separate.
  let previous = null;
  try {
    previous = readSettings(host);
  } catch {
    /* Replace invalid plugin preferences only. */
  }
  const legacy = legacyHandlers(host);
  const enabled = legacy.some((parts) => parts.includes('--finished'));
  const selected = legacy.find((parts) => parts.includes('--alerts'));
  const nativeAlerts =
    host === 'deepseek-harness'
      ? ['permissions']
      : host === 'kilo'
        ? ['questions', 'permissions']
        : null;
  const alerts = selected
    ? (selected[selected.indexOf('--alerts') + 1] ?? '')
        .split(',')
        .filter((item) => ALERTS.includes(item))
    : ALERTS;
  const value = {
    version: 1,
    launcher,
    finished: finished ?? previous?.finished ?? (host !== 'claude' || enabled),
    alerts: nativeAlerts
      ? (previous?.alerts ?? nativeAlerts).filter((item) => nativeAlerts.includes(item))
      : (previous?.alerts ?? [...alerts]),
  };
  const path = settingsPath(host);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    // After a rename it is gone; after a failed write or rename it is not left behind.
    rmSync(temporary, { force: true });
  }
  process.stderr.write(
    `GreatPing ${version}: plugin launcher saved. Pairing and host settings are unchanged.\n`,
  );
  if (legacy.length)
    process.stderr.write(
      `CLI hooks remain active; plugin hooks stand by. Migrate with greatping setup ${host} --remove.\n`,
    );
}

function check(host) {
  const settings = readSettings(host);
  if (!settings) throw new Error('Run configure in your terminal before enabling this plugin.');
  const version = cliVersion(settings.launcher, host);
  const health = spawnSync(
    settings.launcher.command,
    [...settings.launcher.args, 'runtime-health'],
    {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 1024,
      env: childEnvironment(settings.launcher),
      windowsHide: true,
    },
  );
  // Legacy CLIs lack this probe. A supported probe must not hide a pairing
  // bound to a different service. No network call or credential is involved.
  if (health.status === 0) {
    let value;
    try {
      value = JSON.parse(health.stdout);
    } catch {
      throw new Error('Cannot verify CLI pairing readiness.');
    }
    if (value.problem === 'environment_mismatch')
      throw new Error(
        'Saved pairing belongs to another environment. Pair this CLI with a phone build for the same service; preserve the existing credentials until migration is ready.',
      );
    if (value.problem === 'unpaired')
      process.stderr.write(
        'Computer is not paired; run greatping login before expecting alerts.\n',
      );
  }
  const conflicts = [];
  if (legacyHandlers(host).length) conflicts.push('CLI hooks (plugin hooks stand by)');
  if (mcpConflict(host)) conflicts.push('a separately registered greatping MCP server');
  const skill =
    host === 'claude'
      ? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills', 'greatping')
      : join(homedir(), '.agents', 'skills', 'greatping');
  if ((host === 'claude' || host === 'codex') && existsSync(join(skill, 'SKILL.md')))
    conflicts.push('a separately installed greatping skill');
  if (conflicts.length)
    throw new Error(
      `Existing integration: ${conflicts.join(', ')}. Remove it through its owner; pairing stays intact. See the plugin README.`,
    );
  process.stderr.write(
    `GreatPing ${version}: launcher ready; ${settings.finished ? 'completion alerts on' : 'completion alerts off'}.\n`,
  );
  if (host === 'codex')
    process.stderr.write(
      'Codex hooks also require trust in /hooks. Its question tool (Plan mode) alerts; native approvals are not covered.\n',
    );
}

async function forward(launcher, args, hook) {
  const child = spawn(launcher.command, [...launcher.args, ...args], {
    stdio: hook ? ['inherit', 'ignore', 'ignore'] : 'inherit',
    env: childEnvironment(launcher),
    windowsHide: true,
  });
  let escalation;
  const stop = (signal) => {
    child.kill(signal);
    escalation ??= setTimeout(() => child.kill('SIGKILL'), 250);
  };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  const deadline = hook ? setTimeout(terminate, HOOK_DEADLINE_MS) : null;
  const code = await new Promise((done) => {
    child.once('error', () => done(1));
    child.once('exit', (status, signal) => done(status ?? (signal === 'SIGINT' ? 130 : 143)));
  });
  if (deadline) clearTimeout(deadline);
  if (escalation) clearTimeout(escalation);
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', terminate);
  return hook ? 0 : code;
}

export async function main(args) {
  const [host, mode, ...options] = args;
  const hook = mode === 'hook';
  try {
    if (hook && host === 'cursor') process.stdout.write('{"continue":true}\n');
    if (!HOSTS.includes(host)) throw new Error(`Choose one of: ${HOSTS.join(', ')}.`);
    if (!supportedNode(process.versions.node))
      throw new Error(`Node.js >=${MIN_NODE} is required.`);
    if (mode === 'configure') {
      configure(host, options);
      return 0;
    }
    if (options.length) throw new Error('Unexpected plugin arguments.');
    if (mode === 'check') {
      check(host);
      return 0;
    }
    if (!['hook', 'mcp'].includes(mode)) throw new Error('Choose configure, check, hook or mcp.');
    const settings = readSettings(host);
    if (!settings)
      throw new Error(
        `Run greatping setup ${host} with a plugin-aware CLI, or the plugin configure command in your terminal.`,
      );
    if (hook) {
      // Any value but 0 opts out, as the CLI's own hooks read it.
      const disabled = process.env.GREATPING_DISABLE && process.env.GREATPING_DISABLE !== '0';
      if (disabled || legacyHandlers(host).length) return 0;
      return await forward(
        settings.launcher,
        [
          'hook',
          host,
          ...(settings.finished ? ['--finished'] : []),
          ...(host === 'claude' ? ['--alerts', settings.alerts.join(',')] : []),
        ],
        true,
      );
    }
    if (mcpConflict(host))
      throw new Error(
        'Remove the separately registered greatping MCP server through its installer before enabling plugin MCP.',
      );
    cliVersion(settings.launcher, host);
    return await forward(settings.launcher, ['mcp'], false);
  } catch (error) {
    if (!hook) process.stderr.write(`GreatPing plugin: ${error.message}\n`);
    return hook ? 0 : 1;
  }
}

// Compiled Bun hosts expose a virtual argv entry that exists but cannot be
// realpathed. Importing launcher helpers must never execute its CLI entrypoint.
let entry = false;
try {
  entry = Boolean(
    process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url),
  );
} catch {
  /* Imported by a native host or an embedded runtime. */
}
if (entry) process.exitCode = await main(process.argv.slice(2));
