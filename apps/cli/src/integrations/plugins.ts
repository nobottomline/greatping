import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import {
  compareVersions,
  compatibleCli,
  isRelease,
  parseVersion,
} from '../../../../plugins/shared/semver.mjs';
import { configDir } from '../config';
import type { ClaudeAlert } from './events';
import { isProfileHost } from './hosts/ids';
import { findOnPath, type Launcher, launcherCacheProblem, launcherProblem } from './launcher';
import { codexHome, runCodex } from './mcp';
import { inspectNativeAdapter, nativeHost, preferencesSchema } from './native-adapters';
import type { HostId } from './state';

const ID = 'greatping@greatping';
export const pluginStatusSchema = z.enum([
  'absent',
  'disabled',
  'unconfigured',
  'ready',
  'broken',
  'unknown',
]);
export interface PluginState {
  status: z.infer<typeof pluginStatusSchema>;
  /** Known registration or files, even when they cannot be verified. */
  present: boolean;
  /** Event inventory when an installed package may cover less than the current build. */
  events?: string[];
  /** The runtime's confirmed major version, when coverage differs by release. */
  hostMajor?: number;
  path: string | null;
  version: string | null;
  finished: boolean;
  alerts: ClaudeAlert[];
  problem: string | null;
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function json(path: string): Record<string, unknown> {
  // Never expose parser diagnostics: host files can contain credentials.
  const text = readFileSync(path, 'utf8');
  if (text.length > 1024 * 1024) throw new Error();
  return object(JSON.parse(text));
}

/** Read native registrations, never infer installation from a leftover cache.
 * Background reports never start host subprocesses or use the network.
 * Explicit diagnostics may ask Codex to disambiguate multiple cached versions.
 * Unknown schemas and ambiguous caches deliberately block automatic setup.
 */
export function inspectPlugin(host: HostId, native = false): PluginState {
  if (nativeHost(host)) return inspectNativeAdapter(host);
  let packageValid = false;
  const result: PluginState = {
    status: 'absent',
    path: null,
    present: false,
    version: null,
    finished: false,
    alerts: [],
    problem: null,
  };
  // Gemini CLI, Qwen Code, Copilot CLI and Antigravity are set up directly
  // (Antigravity's plugin folder is written by setup, not a packaged plugin).
  if (
    host === 'gemini' ||
    host === 'qwen' ||
    host === 'copilot' ||
    host === 'antigravity' ||
    isProfileHost(host)
  )
    return result;
  try {
    if (host === 'claude') {
      const inventory = join(claudeHome(), 'plugins/installed_plugins.json');
      const settings = join(claudeHome(), 'settings.json');
      const enabled = existsSync(settings) ? json(settings).enabledPlugins : undefined;
      const explicitlyEnabled = enabled ? object(enabled)[ID] : undefined;
      if (!existsSync(inventory)) {
        if (explicitlyEnabled !== undefined) {
          result.present = true;
          throw new Error();
        }
        return result;
      }
      const installed = json(inventory);
      if (installed.version !== 2) throw new Error();
      const entries = object(installed.plugins)[ID];
      if (entries === undefined) {
        if (explicitlyEnabled !== undefined) {
          result.present = true;
          throw new Error();
        }
        return result;
      }
      result.present = true;
      if (!Array.isArray(entries) || entries.length !== 1) throw new Error();
      const entry = object(entries[0]);
      if (
        entry.scope !== 'user' ||
        typeof entry.installPath !== 'string' ||
        !isAbsolute(entry.installPath)
      )
        throw new Error();
      result.path = entry.installPath;
      if (explicitlyEnabled === false) return { ...result, status: 'disabled' };
      if (explicitlyEnabled !== true) throw new Error();
    } else {
      const home = codexHome();
      const config = join(home, 'config.toml');
      if (!existsSync(config)) return result;
      const text = readFileSync(config, 'utf8');
      if (text.length > 1024 * 1024) throw new Error();
      const settings = parseToml(text);
      const plugins = settings.plugins ? object(settings.plugins) : {};
      const entry = plugins[ID];
      if (entry === undefined) return result;
      result.present = true;
      if (object(entry).enabled === false) return { ...result, status: 'disabled' };
      if (object(entry).enabled !== true) throw new Error();
      const cache = join(home, 'plugins/cache/greatping/greatping');
      const versions = existsSync(cache)
        ? readdirSync(cache, { withFileTypes: true }).filter((item) => item.isDirectory())
        : [];
      let version = versions.length === 1 ? versions[0]?.name : undefined;
      if (native && versions.length > 1) {
        let inventory: ReturnType<typeof runCodex> = null;
        try {
          inventory = runCodex(['plugin', 'list', '--json'], {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 1024 * 1024,
          });
        } catch {
          // An unrecognised Codex launcher leaves the cache ambiguous.
        }
        if (inventory?.status === 0) {
          const installed = object(JSON.parse(String(inventory.stdout))).installed;
          if (!Array.isArray(installed)) throw new Error();
          const current = installed.map(object).filter((item) => item.pluginId === ID);
          const selected = current.length === 1 ? current[0] : undefined;
          if (
            typeof selected?.version === 'string' &&
            versions.some((item) => item.name === selected.version)
          )
            version = selected.version;
        }
      }
      if (!version) {
        return {
          ...result,
          status: 'broken',
          problem:
            'Plugin cache is missing or ambiguous; inspect codex plugin list --json and reinstall through Codex.',
        };
      }
      result.path = join(cache, version);
    }
    result.status = 'broken';
    const manifest = json(
      join(result.path, host === 'claude' ? '.claude-plugin/plugin.json' : 'plugin.json'),
    );
    if (manifest.name !== 'greatping' || typeof manifest.version !== 'string') throw new Error();
    result.version = manifest.version;
    for (const file of [
      'scripts/bridge.mjs',
      'hooks/hooks.json',
      '.mcp.json',
      'skills/greatping/SKILL.md',
    ]) {
      if (!existsSync(join(result.path, file)))
        return {
          ...result,
          path: null,
          problem: 'Plugin package is incomplete; reinstall through its host manager.',
        };
    }
    result.events = Object.entries(object(json(join(result.path, 'hooks/hooks.json')).hooks))
      .filter(([, groups]) => Array.isArray(groups) && groups.length > 0)
      .map(([event]) => event);
    packageValid = true;
    const preferences = join(configDir(), 'plugins', `${host}.json`);
    if (!existsSync(preferences))
      return { ...result, status: 'unconfigured', problem: `Run greatping setup ${host}.` };
    const parsed = preferencesSchema.safeParse(json(preferences));
    if (!parsed.success)
      return { ...result, problem: `Plugin preferences are invalid; run greatping setup ${host}.` };
    result.finished = parsed.data.finished;
    result.alerts = parsed.data.alerts;
    const cached = launcherCacheProblem(parsed.data.launcher.command, parsed.data.launcher.args);
    if (cached) return { ...result, problem: cached };
    const problem = launcherProblem(parsed.data.launcher.command, parsed.data.launcher.args);
    if (problem)
      return { ...result, problem: `Plugin CLI launcher cannot run; run greatping setup ${host}.` };
    if (!findOnPath('node'))
      return { ...result, problem: 'Node.js must be available as node in the host environment.' };
    return { ...result, status: 'ready' };
  } catch {
    return {
      ...result,
      path: packageValid ? result.path : null,
      status: result.status === 'broken' ? 'broken' : 'unknown',
      problem:
        'Plugin registration or configuration cannot be verified. Inspect the native plugin manager and repair unreadable settings.',
    };
  }
}

/** Run only explicitly, during setup or diagnosis, through the installed package. */
export function pluginCommand(
  host: HostId,
  mode: 'configure' | 'check',
  launcher?: Launcher,
  finished?: boolean,
): string | null {
  const plugin = inspectPlugin(host, true);
  const bridge = nativeHost(host) && host !== 'cursor' ? 'bridge.mjs' : 'scripts/bridge.mjs';
  if (
    !plugin.path ||
    plugin.status === 'disabled' ||
    plugin.status === 'unknown' ||
    !existsSync(join(plugin.path, bridge))
  )
    return plugin.problem ?? `Enable the GreatPing plugin in ${host} before configuring it.`;
  const args = [join(plugin.path, bridge), host, mode];
  if (launcher) {
    args.push('--command', launcher.command);
    for (const arg of launcher.args) args.push('--arg', arg);
  }
  if (finished !== undefined) args.push(finished ? '--finished' : '--no-finished');
  const node = mode === 'check' ? findOnPath('node') : process.execPath;
  if (!node) return 'Node.js must be available as node in the host environment.';
  const child = spawnSync(node, args, {
    encoding: 'utf8',
    timeout: PLUGIN_COMMAND_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  if (child.status === 0) return null;
  const what =
    mode === 'configure' ? 'Configuring the GreatPing plugin' : 'The GreatPing plugin check';
  if (child.error) return spawnProblem(what, node, child.error as NodeJS.ErrnoException);
  return child.stderr?.trim() || `${what} failed. Run greatping setup for this host.`;
}

const PLUGIN_COMMAND_TIMEOUT_MS = 8000;

/** Why the plugin's command could not run to the end, by the spawn error's cause. */
function spawnProblem(what: string, node: string, error: NodeJS.ErrnoException): string {
  if (error.code === 'ETIMEDOUT')
    return `${what} did not finish within ${PLUGIN_COMMAND_TIMEOUT_MS / 1000} seconds. Run greatping setup for this host.`;
  if (error.code === 'ENOBUFS')
    return `${what} printed more output than expected. Run greatping setup for this host.`;
  // Node itself could not be started: there is no output, only the error.
  return `Could not start ${node} (${error.code ?? 'error'}).`;
}

/**
 * Whether plugin or adapter version `a` precedes `b` by SemVer; a version
 * that cannot be read counts as older, so it is replaced.
 */
export function olderVersion(a: string, b: string): boolean {
  const [left, right] = [parseVersion(a), parseVersion(b)];
  if (!right) return false;
  return !left || compareVersions(left, right) < 0;
}

// How every bridge refuses a CLI, whatever the reason.
const REFUSAL = /A compatible GreatPing CLI is required/;

/** What a bridge before 0.3.1 accepts: a 0.x release from 0.4.0. */
function oldBridgeAccepts(version: string): boolean {
  return isRelease(version) && compatibleCli(version) && version.startsWith('0.');
}

/**
 * A CLI version that bridges from 0.3.1 accept and older ones refuse: a
 * labeled build (`0.5.4-main.g084f975`, `0.5.4+g084f975`) or a 1.x version.
 */
export function onlyNewBridgesAccept(version: string): boolean {
  return compatibleCli(version) && !oldBridgeAccepts(version);
}

/**
 * Whether a plugin bridge refuses a CLI only because the bridge predates
 * 0.3.1, which updating the plugin resolves; its error blames the CLI.
 */
export function bridgeRefusesCli(pluginVersion: string | null, cliVersion: string | null): boolean {
  return (
    pluginVersion !== null &&
    cliVersion !== null &&
    olderVersion(pluginVersion, '0.3.1') &&
    onlyNewBridgesAccept(cliVersion)
  );
}

/**
 * Whether a failed configure or check is a bridge before 0.3.1 refusing a
 * CLI that newer bridges accept. Those bridges are frozen and use one
 * message for every refusal (a failed version probe, a version out of range,
 * a label), so the CLI's own version decides.
 */
export function oldBridgeRefusal(
  pluginVersion: string | null,
  failure: string,
  cliVersion: string | null,
): boolean {
  return REFUSAL.test(failure) && bridgeRefusesCli(pluginVersion, cliVersion);
}

/** The launcher a plugin or adapter saved when it was configured, if readable. */
export function savedLauncher(host: HostId): Launcher | null {
  try {
    const parsed = preferencesSchema.shape.launcher.safeParse(
      json(join(configDir(), 'plugins', `${host}.json`)).launcher,
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// The probe's answer is the line that starts with this mark, since a shim may
// print its own lines before and after Node runs.
const MARK = 'greatping-launcher-version:';
// Run inside the Node that runs the bridge, so PATH holds the folder of that
// Node's own process.execPath, whether it was started through a link or a
// version manager's shim; the rest mirrors the bridge's cliVersion().
const PROBE = `
const { spawnSync } = require('node:child_process');
const { delimiter, dirname } = require('node:path');
function stripInputType(raw) {
  const tokens = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\\s/.test(raw[i])) i++;
    if (i >= raw.length) break;
    const start = i;
    let value = '';
    let quote = null;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote) {
        if (ch === '\\\\' && quote === '"' && i + 1 < raw.length) {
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
      } else if (/\\s/.test(ch)) {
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
const [command, ...args] = JSON.parse(process.argv[1]);
const env = {};
let existingPath = '';
let existingNodeOptions;
for (const [key, value] of Object.entries(process.env)) {
  const upper = key.toUpperCase();
  if (upper === 'PATH') {
    if (value) existingPath = existingPath ? existingPath + delimiter + value : value;
    continue;
  }
  if (upper === 'NODE_OPTIONS') {
    if (value !== undefined) existingNodeOptions = value;
    continue;
  }
  if (upper === 'NO_UPDATE_NOTIFIER') continue;
  env[key] = value;
}
env.PATH = [dirname(command), dirname(process.execPath), ...(existingPath ? [existingPath] : [])].join(delimiter);
env.NO_UPDATE_NOTIFIER = '1';
if (existingNodeOptions !== undefined) {
  env.NODE_OPTIONS = existingNodeOptions.includes('--input-type')
    ? stripInputType(existingNodeOptions)
    : existingNodeOptions;
}
const result = spawnSync(command, [...args, '--version'], {
  encoding: 'utf8',
  timeout: 3000,
  maxBuffer: 64 * 1024,
  env,
});
const version = result.status === 0 && typeof result.stdout === 'string' ? result.stdout : null;
process.stdout.write('\\n' + ${JSON.stringify(MARK)} + JSON.stringify({ version }) + '\\n');
`;

/**
 * What a launcher reports for --version, asked the way the bridge asks it,
 * from inside `node`, the Node that runs the bridge. Null when it cannot
 * start or fails.
 */
export function launcherVersion(launcher: Launcher | null, node: string | null): string | null {
  if (!launcher || !node) return null;
  try {
    const result = spawnSync(
      node,
      // NODE_OPTIONS may make -e a module, where require is not defined.
      ['--input-type=commonjs', '-e', PROBE, JSON.stringify([launcher.command, ...launcher.args])],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 },
    );
    if (result.status !== 0 || typeof result.stdout !== 'string') return null;
    // The launcher's output is escaped inside the mark line, so no other line
    // can carry the mark; a wrapper may print before and after it.
    const line = result.stdout
      .split('\n')
      .reverse()
      .find((text) => text.startsWith(MARK));
    if (!line) return null;
    const { version } = JSON.parse(line.slice(MARK.length));
    if (typeof version !== 'string') return null;
    return version.trim().replace(/^v/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Whether a failed configure or check is a bridge before 0.3.1 refusing a
 * CLI only for its prerelease label; returns both versions to name them.
 * Reads the same package and launcher `pluginCommand` used, and asks the
 * launcher for its version only after the old bridge's own message.
 */
export function pluginRefusal(
  host: HostId,
  mode: 'configure' | 'check',
  failure: string,
  launcher?: Launcher,
): { plugin: string; cli: string } | null {
  if (!REFUSAL.test(failure)) return null;
  const plugin = inspectPlugin(host, true).version;
  if (!plugin || !olderVersion(plugin, '0.3.1')) return null;
  const node = mode === 'check' ? findOnPath('node') : process.execPath;
  const cli = launcherVersion(launcher ?? savedLauncher(host), node);
  return cli && oldBridgeRefusal(plugin, failure, cli) ? { plugin, cli } : null;
}

/**
 * What setup says when a bridge before 0.3.1 refused this CLI's label, in
 * place of that bridge's message, which blames the CLI; null otherwise.
 */
export function oldPluginAdvice(
  host: HostId,
  failure: string,
  launcher: Launcher,
  { kind, name }: { kind: string; name: string },
): string | null {
  const refusal = pluginRefusal(host, 'configure', failure, launcher);
  if (!refusal) return null;
  return `The GreatPing ${kind} ${refusal.plugin} accepts only a GreatPing 0.x release, not ${refusal.cli}. ${
    kind === 'plugin'
      ? `Update the plugin through ${name}'s plugin manager`
      : 'Run setup from a GreatPing that bundles a newer adapter'
  }.`;
}
