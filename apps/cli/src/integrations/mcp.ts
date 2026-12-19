import { type SpawnSyncOptions, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { antigravityMcpConfig } from './antigravity';
import { findHostCommand } from './detection';
import { fromProfiles } from './hosts';
import { ConcurrentChange, type Json, readJsonSnapshot, snapshot, writeText } from './json-file';
import { JsoncText } from './jsonc-edit';
import {
  guiHost,
  guiPathProblem,
  type Launcher,
  launcherCacheProblem,
  launcherProblem,
} from './launcher';
import { forgetAsset, ownedAssets, recordAsset } from './ownership';
import type { HostId } from './state';
import { TomlTables } from './toml-edit';

/**
 * GreatPing's MCP server (`greatping mcp`) as registered with a host. Codex
 * needs it most: its sandbox usually blocks the network for shell commands,
 * while MCP servers run outside the sandbox.
 */

export interface McpState {
  registered: boolean;
  problem: string | null;
  /** A JSON MCP entry's command, for doctor's check as an app would start it. */
  invocation?: { command: string; args: string[] };
  /** Cache-bound Codex servers are repaired only when the journal matches. */
  codexCache?: 'recorded' | 'foreign';
  /** The file GreatPing recorded its entry in cannot be read, by the host either. */
  unreadable?: true;
}

/**
 * GreatPing's own MCP entry, read once and judged on that same read: its
 * command, or null when the entry is missing, the user's, or unreadable.
 * The only form doctor ever starts.
 */
export function ownedJsonMcpInvocation(host: HostId): { command: string; args: string[] } | null {
  const path = jsonMcpPath(host);
  try {
    const server = jsonServers(host, path).greatping;
    return server && recordedServer(server, path) ? invocation(server) : null;
  } catch {
    return null;
  }
}

/**
 * Codex's home: CODEX_HOME, or ~/.codex when it is unset or empty. An empty
 * value is not the current folder: settings must never land in a project.
 */
export function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

export function codexConfig(): string {
  return join(codexHome(), 'config.toml');
}

/** The home Gemini CLI resolves `~/.gemini` and `~/.agents` against. */
export function geminiUserHome(): string {
  return process.env.GEMINI_CLI_HOME || homedir();
}

/** Gemini CLI's user directory; its settings.json holds hooks and MCP servers. */
export function geminiDir(): string {
  return join(geminiUserHome(), '.gemini');
}

export const geminiSettings = () => join(geminiDir(), 'settings.json');

/** The CLI entry point of an installed greatping npm package. */
export const PACKAGE_SCRIPT = /(?:^|[/\\])greatping[/\\]dist[/\\]index\.js$/;

/** Reads `command` and `args` of `[mcp_servers.greatping]` from Codex's TOML. */
export function codexMcpServer(toml: string): { command: string; args: string[] } | null {
  try {
    const settings = parseToml(toml);
    const servers = settings.mcp_servers as Record<string, unknown> | undefined;
    const server = servers?.greatping as { command?: unknown; args?: unknown } | undefined;
    if (!server) return null;
    return {
      command: typeof server.command === 'string' ? server.command : '',
      args:
        Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string')
          ? server.args
          : [],
    };
  } catch {
    return null;
  }
}

interface JsonMcpConfig {
  format?: 'json';
  path(): string;
  entry(command: string, args: string[]): Json;
  /** The host creates the file empty; that reads as no servers. */
  empty?: true;
  /** The host reads comments and trailing commas in the file, which edits keep. */
  jsonc?: true;
  /** Explicit path to the server map, with exact edits and ownership of newly added containers. */
  key?: string[];
  /** An active compatibility file a new primary entry would hide. */
  fallback?(): string;
}

export type McpConfig =
  | JsonMcpConfig
  | { format: 'toml'; path(): string }
  | {
      format: 'toml-array';
      path(): string;
      key: string;
      /** How the host normalizes names when checking for conflicts. */
      name(value: string): string;
      entry(command: string, args: string[]): Json;
    };

/** Hosts whose user-level MCP server registration GreatPing edits directly. */
const MCP_CONFIG: Partial<Record<HostId, McpConfig>> = {
  // Gemini CLI: the user settings (`mcpServers`), next to GreatPing's hooks.
  gemini: {
    path: geminiSettings,
    entry: (command, args) => ({ command, args }),
    jsonc: true,
  },
  // Qwen Code: the user settings (`mcpServers`), as `qwen mcp add --scope user` writes.
  qwen: {
    path: () => join(qwenHome(), 'settings.json'),
    entry: (command, args) => ({ command, args }),
    jsonc: true,
  },
  // Copilot CLI: its user-level MCP file, as `copilot mcp add` writes.
  copilot: {
    path: () => join(copilotHome(), 'mcp-config.json'),
    entry: (command, args) => ({ type: 'local', command, args, tools: ['*'] }),
  },
  // Antigravity: its personal mcp_config.json, read by the App, the CLI and
  // the IDE, which starts the server in the session's folder (unlike a
  // plugin's server, which starts in the plugin's own folder).
  antigravity: {
    path: antigravityMcpConfig,
    entry: (command, args) => ({ command, args }),
    empty: true,
    // An agy session reads comments there (1.5.17; `agy mcp list` does not).
    jsonc: true,
  },
  ...fromProfiles((profile) => profile.mcp),
};

export function qwenHome(): string {
  const value = process.env.QWEN_HOME;
  if (!value) return join(homedir(), '.qwen');
  // As Qwen Code resolves it: `~` is the home directory, a relative path the current one.
  const expanded = /^~(?:[/\\]|$)/.test(value) ? join(homedir(), value.slice(2)) : value;
  return resolve(expanded);
}

export function copilotHome(): string {
  return process.env.COPILOT_HOME || join(homedir(), '.copilot');
}

const jsonConfig = (host: HostId) => {
  const spec = MCP_CONFIG[host];
  return spec?.format === 'toml' || spec?.format === 'toml-array' ? undefined : spec;
};
const jsonKey = (host: HostId) => jsonConfig(host)?.key ?? ['mcpServers'];
export const jsonMcpPath = (host: HostId) => jsonConfig(host)?.path() ?? '';
export const managedMcpHost = (host: HostId) => MCP_CONFIG[host] !== undefined;
export const managedMcpPath = (host: HostId) => MCP_CONFIG[host]?.path() ?? '';

type Server = { command?: unknown; args?: unknown };
/** Something is at the path, a link whose target is gone included. */
/**
 * Something is at `path`: a file, a link whose target moved, or a path that
 * cannot be inspected (EACCES), which callers then report as unreadable.
 */
export const present = (path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
};

/** How a host's file of MCP servers is read: may it be empty, may it hold comments. */
const syntax = (host: HostId) => ({
  empty: jsonConfig(host)?.empty === true,
  jsonc: jsonConfig(host)?.jsonc === true,
});
/**
 * Why GreatPing cannot work on its entry in this file safely: the host could
 * not read it, or an object on the way holds a key twice (the host reads
 * one, an edit could change the other).
 */
function jsonMcpProblem(host: HostId, path: string): string | null {
  try {
    // A file that exists but cannot be reached (EACCES) is not an empty one.
    accessSync(path, constants.R_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return `${path} cannot be read.`;
  }
  try {
    const { value, snapshot: read } = readJsonSnapshot(path, syntax(host));
    jsonServersOf(value, jsonKey(host), path);
    new JsoncText(read.text, path).assertUnique([...jsonKey(host), 'greatping']);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : `${path} cannot be read.`;
  }
}

/** Reads a host's file of MCP servers as the host does; throws for one it would refuse. */
function jsonServersOf(settings: Json, key: string[], path: string): Record<string, Server> {
  let value: unknown = settings;
  for (const part of key) {
    if (value === undefined) break;
    value = (value as Json)[part];
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))
      throw new Error(`${key.join('.')} in ${path} is not an object; it is left as it is.`);
  }
  return (value ?? {}) as Record<string, Server>;
}
function jsonServers(host: HostId, path: string): Record<string, Server> {
  return jsonServersOf(readJsonSnapshot(path, syntax(host)).value, jsonKey(host), path);
}
const argv = (value: unknown): string[] =>
  Array.isArray(value) && value.every((part) => typeof part === 'string') ? value : [];
const invocation = (server: Server, commandArray = false) => {
  const [command = '', ...prefix] = commandArray
    ? argv(server.command)
    : [typeof server.command === 'string' ? server.command : ''];
  return { command, args: [...prefix, ...argv(server.args)] };
};

/**
 * A `greatping` server is GreatPing's own only when the journal recorded
 * exactly this invocation for this file. One the user wrote, even running
 * `greatping mcp`, is theirs: never replaced or removed.
 */
function recordedServer(server: Server, path: string, commandArray = false): boolean {
  const { command, args } = invocation(server, commandArray);
  const recorded = ownedAssets().find(
    (asset) => asset.kind === 'mcp' && asset.path === path,
  )?.launcher;
  return (
    recorded !== undefined &&
    recorded.command === command &&
    JSON.stringify(recorded.args) === JSON.stringify(args)
  );
}

/** Whether the file's `greatping` server is GreatPing's own (not one the user added). */
export function jsonMcpOwned(host: HostId, path = jsonMcpPath(host)): boolean {
  try {
    const server = jsonServers(host, path).greatping;
    return server ? recordedServer(server, path) : false;
  } catch {
    return false;
  }
}

/**
 * Adds (or repairs) GreatPing's MCP server. A `greatping` server the user
 * configured some other way is left as it is.
 */
export function registerJsonMcp(host: HostId, launcher: Launcher): string | null {
  const spec = jsonConfig(host);
  if (!spec) return 'This agent has no MCP configuration GreatPing can edit.';
  const path = spec.path();
  const { value: settings, snapshot: read } = readJsonSnapshot(path, syntax(host));
  const key = jsonKey(host);
  let servers: Record<string, Server>;
  try {
    servers = jsonServersOf(settings, key, path);
  } catch (error) {
    return (error as Error).message;
  }
  const fallback = spec.fallback?.();
  if (
    fallback &&
    Object.keys(servers).length === 0 &&
    Object.keys(jsonServersOf(readJsonSnapshot(fallback).value, ['mcpServers'], fallback)).length >
      0
  )
    return `Adding a server in ${path} would hide the servers in ${fallback}; GreatPing left them as they are.`;
  const args = [...launcher.args, 'mcp'];
  const existing = servers.greatping;
  if (existing && !recordedServer(existing, path))
    return `A greatping MCP server that GreatPing did not add is configured in ${path}; it is left as it is.`;
  // Only GreatPing's entry is written: comments and the user's servers stay,
  // and a repair changes only the command, its arguments and missing
  // defaults, never what the user added to the entry (env, tools).
  const document = new JsoncText(read.text, path, Boolean(spec.key));
  const at = [...key, 'greatping'];
  document.assertUnique(at);
  const old = ownedAssets().find((asset) => asset.kind === 'mcp' && asset.path === path);
  const containers = new Map((old?.mcpContainers ?? []).map((item) => [item.join('.'), item]));
  if (spec.key)
    for (let depth = 1; depth <= key.length; depth++) {
      const prefix = key.slice(0, depth);
      if (document.get(prefix) === undefined) containers.set(prefix.join('.'), prefix);
    }
  const entry = spec.entry(launcher.command, args);
  if (existing && typeof existing === 'object') {
    if (existing.command !== launcher.command) document.set([...at, 'command'], launcher.command);
    if (!isDeepStrictEqual(existing.args, args)) document.set([...at, 'args'], args);
    for (const [key, value] of Object.entries(entry))
      if (!(key in existing)) document.set([...at, key], value);
  } else document.set(at, entry);
  if (document.toString() !== read.text) writeText(path, document.toString(), { expected: read });
  // Recorded only once written: a refused write leaves the earlier record,
  // and an entry someone else wrote is never taken for GreatPing's.
  recordAsset({
    kind: 'mcp',
    path,
    host,
    launcher: { command: launcher.command, args },
    ...(spec.key ? { mcpContainers: [...containers.values()] } : {}),
  });
  return null;
}

/** Removes GreatPing's own MCP server; returns whether it did. Never the user's own entry. */
export function unregisterJsonMcp(host: HostId, path = jsonMcpPath(host)): boolean {
  if (path && present(path) && !existsSync(path))
    throw new Error(
      `${path} is a link to a missing file; GreatPing's MCP entry there is left as it is.`,
    );
  if (!path || !existsSync(path)) {
    if (path) forgetAsset('mcp', path);
    return false;
  }
  // Judged and edited on one snapshot; the write is refused if it changed.
  const { value: settings, snapshot: read } = readJsonSnapshot(path, syntax(host));
  const key = jsonKey(host);
  const servers = jsonServersOf(settings, key, path);
  const own = servers.greatping;
  if (!own) {
    forgetAsset('mcp', path);
    return false;
  }
  if (!recordedServer(own, path)) return false;
  // Removed as written, with its comma; a result that would not parse, or
  // not be exactly the file without GreatPing's entry, is never written and
  // the journal keeps its record. A server table left with nothing in it, not
  // even a comment, goes too, as when GreatPing added it.
  const spec = jsonConfig(host);
  const document = new JsoncText(read.text, path, Boolean(spec?.key));
  const at = [...key, 'greatping'];
  document.assertUnique(at);
  document.remove(at);
  const containers = spec?.key
    ? (ownedAssets().find((asset) => asset.kind === 'mcp' && asset.path === path)?.mcpContainers ??
      [])
    : [key];
  for (const item of containers.sort((a, b) => b.length - a.length))
    if (document.bare(item)) document.remove(item);
  writeText(path, document.toString(), { backup: false, expected: read });
  forgetAsset('mcp', path);
  return true;
}

function readTomlMcp(path: string, text: string | null): Json {
  try {
    return parseToml(text ?? '') as Json;
  } catch {
    // TOML errors may quote a token saved next to the configuration.
    throw new Error(`${path} is not valid TOML; GreatPing left it as it is.`);
  }
}

const tomlMcpKey = ['mcp_servers'];
const tomlServers = (config: Json, path: string) => jsonServersOf(config, tomlMcpKey, path);
// smol-toml uses null-prototype objects at every level.
const tomlObject = (...parts: Json[]) => Object.assign(Object.create(null) as Json, ...parts);

function managedServer(host: HostId, path: string): Server | undefined {
  const spec = MCP_CONFIG[host];
  if (spec?.format === 'toml-array') {
    const document = new TomlTables(snapshot(path).text, path, spec.key);
    return arrayServer(document, spec, path);
  }
  return spec?.format === 'toml'
    ? tomlServers(readTomlMcp(path, snapshot(path).text), path).greatping
    : jsonServers(host, path).greatping;
}

export function managedMcpProblem(host: HostId, path: string): string | null {
  const format = MCP_CONFIG[host]?.format;
  if (format !== 'toml' && format !== 'toml-array') return jsonMcpProblem(host, path);
  try {
    managedServer(host, path);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export function managedMcpOwned(host: HostId, path = managedMcpPath(host)): boolean {
  try {
    const server = managedServer(host, path);
    return Boolean(server && ownedManagedServer(host, server, path));
  } catch {
    return false;
  }
}

type TomlArrayMcp = Extract<McpConfig, { format: 'toml-array' }>;

function arrayServer(document: TomlTables, spec: TomlArrayMcp, path: string): Json | undefined {
  const matches = document
    .entries()
    .filter((entry) => typeof entry.name === 'string' && spec.name(entry.name) === 'greatping');
  if (matches.length > 1) throw new Error(`GreatPing's MCP server occurs twice in ${path}.`);
  return matches[0];
}

function ownedManagedServer(host: HostId, server: Server, path: string): boolean {
  const array = MCP_CONFIG[host]?.format === 'toml-array';
  return (!array || (server as Json).name === 'greatping') && recordedServer(server, path, array);
}

function editArrayMcp(
  host: HostId,
  spec: TomlArrayMcp,
  path: string,
  launcher?: Launcher,
): boolean {
  const read = snapshot(path);
  const document = new TomlTables(read.text, path, spec.key);
  const old = arrayServer(document, spec, path);
  if (old && !ownedManagedServer(host, old, path)) return false;
  if (old) document.remove((entry) => entry.name === 'greatping');
  const args = launcher ? [...launcher.args, 'mcp'] : [];
  if (launcher) {
    const entry = spec.entry(launcher.command, args);
    document.append([
      {
        ...entry,
        ...old,
        command: entry.command,
        args,
        ...(entry.env
          ? { env: { ...(old?.env as Json | undefined), ...(entry.env as Json) } }
          : {}),
      },
    ]);
  }
  const next = document.toString();
  if ((old || launcher) && next !== read.text)
    writeText(path, next, { expected: read, backup: Boolean(launcher) });
  if (launcher)
    recordAsset({ kind: 'mcp', path, host, launcher: { command: launcher.command, args } });
  else forgetAsset('mcp', path);
  return Boolean(old || launcher);
}

/**
 * Edits only the plain TOML table GreatPing writes. A literal text edit must
 * also parse to exactly the original data with the entry added/replaced/
 * removed; refuse inline tables, added keys in our table, and lookalike
 * headers inside multi-line strings rather than rewriting the user's TOML.
 */
function editTomlMcp(host: HostId, path: string, launcher?: Launcher): boolean {
  const read = snapshot(path);
  const original = read.text ?? '';
  const config = readTomlMcp(path, original);
  const servers = tomlServers(config, path);
  const old = servers.greatping;
  if (old !== undefined && (!old || !recordedServer(old, path))) return false;
  if (!old && !launcher) {
    forgetAsset('mcp', path);
    return false;
  }
  const table = ({ command, args }: Launcher) =>
    `\n[mcp_servers.greatping]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  const nextInvocation = launcher
    ? { command: launcher.command, args: [...launcher.args, 'mcp'] }
    : null;
  const nextTable = nextInvocation ? table(nextInvocation) : '';
  let next = original;
  if (old) {
    const owned = table(invocation(old));
    const at = original.indexOf(owned);
    if (at < 0 || at !== original.lastIndexOf(owned)) return false;
    next = original.slice(0, at) + nextTable + original.slice(at + owned.length);
  } else next += nextTable;
  const expected = tomlObject(config);
  const { greatping: _removed, ...otherServers } = servers;
  if (nextInvocation)
    expected.mcp_servers = tomlObject(otherServers, { greatping: tomlObject(nextInvocation) });
  else expected.mcp_servers = tomlObject(otherServers);
  const edited = readTomlMcp(path, next);
  if (
    !nextInvocation &&
    config.mcp_servers &&
    Object.keys(otherServers).length === 0 &&
    edited.mcp_servers === undefined
  )
    delete expected.mcp_servers;
  if (!isDeepStrictEqual(edited, expected)) return false;
  if (next !== original) writeText(path, next, { expected: read, backup: Boolean(launcher) });
  if (nextInvocation) recordAsset({ kind: 'mcp', path, host, launcher: nextInvocation });
  else forgetAsset('mcp', path);
  return true;
}

export function registerManagedMcp(host: HostId, launcher: Launcher): string | null {
  const spec = MCP_CONFIG[host];
  if (spec?.format !== 'toml' && spec?.format !== 'toml-array')
    return registerJsonMcp(host, launcher);
  const path = managedMcpPath(host);
  const edited =
    spec.format === 'toml-array'
      ? editArrayMcp(host, spec, path, launcher)
      : editTomlMcp(host, path, launcher);
  return edited
    ? null
    : `Could not safely add GreatPing's MCP entry in ${path}; it is left as it is.`;
}

export function unregisterManagedMcp(host: HostId, path = managedMcpPath(host)): boolean {
  const spec = MCP_CONFIG[host];
  if (spec?.format === 'toml-array') return editArrayMcp(host, spec, path);
  return spec?.format === 'toml' ? editTomlMcp(host, path) : unregisterJsonMcp(host, path);
}

export function inspectMcp(host: HostId): McpState {
  if (managedMcpHost(host)) {
    try {
      const server = managedServer(host, managedMcpPath(host));
      if (!server) return { registered: false, problem: null };
      const { command, args } = invocation(server, MCP_CONFIG[host]?.format === 'toml-array');
      const gui = guiHost(host) ? guiPathProblem(command, args.slice(0, -1)) : null;
      return {
        registered: true,
        problem: launcherCacheProblem(command, args) ?? launcherProblem(command, args) ?? gui,
        ...(guiHost(host) ? { invocation: { command, args } } : {}),
      };
    } catch (error) {
      // A file the host cannot read either stops a server GreatPing added
      // there: that is a problem to report, never a file to rewrite.
      const path = managedMcpPath(host);
      const recorded = ownedAssets().some((asset) => asset.kind === 'mcp' && asset.path === path);
      // A link whose target moved counts too: lstat, not existsSync.
      return recorded && present(path)
        ? {
            registered: true,
            problem: error instanceof Error ? error.message : `${path} cannot be read`,
            unreadable: true,
          }
        : { registered: false, problem: null };
    }
  }
  if (host === 'cursor') {
    try {
      const servers = JSON.parse(
        readFileSync(join(homedir(), '.cursor', 'mcp.json'), 'utf8'),
      ).mcpServers;
      return { registered: Boolean(servers?.greatping), problem: null };
    } catch {
      return { registered: false, problem: null };
    }
  }
  if (host === 'codex') {
    const path = codexConfig();
    let toml: string;
    try {
      toml = readFileSync(path, 'utf8');
    } catch {
      return { registered: false, problem: null };
    }
    const server = codexMcpServer(toml);
    if (!server) return { registered: false, problem: null };
    const cached = launcherCacheProblem(server.command, server.args);
    if (cached) {
      let recorded = false;
      try {
        recorded = recordedServer(server, path);
      } catch {
        // An unreadable journal cannot authorize replacing an entry.
      }
      return {
        registered: true,
        problem: cached,
        codexCache: recorded ? 'recorded' : 'foreign',
      };
    }
    return { registered: true, problem: launcherProblem(server.command, server.args) };
  }
  if (host !== 'claude') return { registered: false, problem: null };
  try {
    const config = JSON.parse(readFileSync(claudeMcpConfig(), 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    return { registered: Boolean(config.mcpServers?.greatping), problem: null };
  } catch {
    return { registered: false, problem: null };
  }
}

export function claudeMcpConfig(): string {
  return process.env.CLAUDE_CONFIG_DIR
    ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : join(homedir(), '.claude.json');
}

/**
 * How to start the Codex CLI. npm installs it on Windows as a codex.cmd shim,
 * which Node refuses to spawn without a shell; run the verified package
 * entrypoint with Node instead, so arguments never pass through cmd.exe.
 * Throws for a batch launcher that is not npm's Codex shim.
 */
export function codexLauncher(command = findHostCommand('codex')): Launcher | null {
  if (!command) return null;
  if (!/\.(?:cmd|bat)$/i.test(command)) return { command, args: [] };
  const root = join(dirname(command), 'node_modules', '@openai', 'codex');
  let entry: unknown;
  try {
    const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    entry = metadata?.name === '@openai/codex' ? metadata.bin?.codex : undefined;
  } catch {
    entry = undefined;
  }
  const script = typeof entry === 'string' ? resolve(root, entry) : '';
  const inside = script && !relative(root, script).startsWith('..');
  if (!inside || !/\.(?:m|c)?js$/.test(script) || !existsSync(script))
    throw new Error(`Unknown Codex launcher ${command}; use the npm installation of Codex.`);
  return { command: process.execPath, args: [script] };
}

/** Runs the Codex CLI, or returns null when it is not on PATH. */
export function runCodex(args: string[], options: SpawnSyncOptions) {
  const codex = codexLauncher();
  if (!codex) return null;
  return spawnSync(codex.command, [...codex.args, ...args], options);
}

/** Registers (or re-registers) the MCP server with Codex through its own CLI. */
export function registerCodexMcp(launcher: Launcher): string | null {
  const current = inspectMcp('codex');
  if (current.codexCache) return repairCodexCacheMcp(launcher);
  let codex: Launcher | null;
  try {
    codex = codexLauncher();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!codex) return 'The codex command is not on PATH.';
  const path = codexConfig();
  // The registration being replaced, put back if the new one cannot be added:
  // the whole file as it was, or, if anything but the removal changed it
  // since this read, only the command that starts it.
  const before = current.registered ? snapshot(path) : null;
  const previous = before?.text ? codexMcpServer(before.text) : null;
  const previousAsset = ownedAssets().find((asset) => asset.kind === 'mcp' && asset.path === path);
  // What the removal should leave, judged while the journal still records
  // the entry: a launcher only the journal names is GreatPing's until then.
  const expectedRemoval = before?.text ? withoutGreatPingTable(before.text, path) : null;
  if (current.registered && !unregisterCodexMcp())
    return 'Could not remove the existing GreatPing MCP registration.';
  const removed = before ? snapshot(path) : null;
  const add = (command: string, args: string[]) =>
    spawnSync(codex.command, [...codex.args, 'mcp', 'add', 'greatping', '--', command, ...args], {
      encoding: 'utf8',
      timeout: 15_000,
    });
  const result = add(launcher.command, [...launcher.args, 'mcp']);
  if (result.status === 0) {
    recordAsset({
      kind: 'mcp',
      path,
      host: 'codex',
      launcher: { command: launcher.command, args: [...launcher.args, 'mcp'] },
    });
    return null;
  }
  const failure = (result.stderr || result.stdout || 'codex mcp add failed.').trim();
  if (!previous || !before?.text || !removed) return failure;
  // Its fields Codex's add would not set again (`env`, `enabled`, timeouts)
  // come back with the file, only if the removal was its one change: an edit
  // the user made meanwhile (a new `model`, say) is never undone.
  let restored: 'entry' | 'command' | null = null;
  try {
    const now = snapshot(path);
    if (now.text === removed.text && expectedRemoval === removed.text) {
      writeText(path, before.text, {
        backup: false,
        mode: statSync(now.target).mode & 0o7777,
        expected: now,
      });
      restored = 'entry';
    }
  } catch {
    // Changed meanwhile: only the command can be put back.
  }
  if (!restored && add(previous.command, previous.args).status === 0) restored = 'command';
  // Codex still starts the tools it had, and they stay recorded as GreatPing's.
  if (restored && previousAsset) recordAsset(previousAsset);
  return restored === 'entry'
    ? `${failure} The previous GreatPing MCP registration was kept as it was.`
    : restored === 'command'
      ? `${failure} The previous GreatPing MCP command was registered again; other settings of that entry (such as env or enabled) were not restored.`
      : `${failure} The previous GreatPing MCP registration could not be restored; run greatping setup codex again.`;
}

export function mcpInvocationOwned(command: string, args: string[], path: string): boolean {
  const recorded = ownedAssets().find(
    (asset) => asset.kind === 'mcp' && asset.path === path,
  )?.launcher;
  return (
    Boolean(
      recorded &&
        recorded.command === command &&
        JSON.stringify(recorded.args) === JSON.stringify(args),
    ) ||
    (/^greatping(?:\.(?:cmd|exe))?$/i.test(basename(command)) && args.includes('mcp')) ||
    (args.includes('mcp') && args.some((arg) => /(?:^|[/\\])greatping(?:[/\\]|$)/.test(arg)))
  );
}

export function unregisterCodexMcp(path = codexConfig()): boolean {
  if (!existsSync(path) || !codexMcpServer(readFileSync(path, 'utf8'))) {
    forgetAsset('mcp', path);
    return true;
  }
  const server = codexMcpServer(readFileSync(path, 'utf8'));
  if (!server || !codexMcpOwned(server, path)) return false;
  let removed: ReturnType<typeof spawnSync> | null;
  try {
    removed = runCodex(['mcp', 'remove', 'greatping'], {
      stdio: 'ignore',
      timeout: 15000,
      env: { ...process.env, CODEX_HOME: dirname(path) },
    });
  } catch {
    return false;
  }
  // Without the codex command (the desktop app alone), edit the file directly.
  const ok =
    removed === null
      ? removeGreatPingTable(path)
      : removed.status === 0 && !codexMcpServer(readFileSync(path, 'utf8'));
  if (ok) forgetAsset('mcp', path);
  return ok;
}

const TABLE_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;
const OWN_TABLE = /^mcp_servers\s*\.\s*(?:greatping|"greatping"|'greatping')(?:\s*\..*)?$/;
const CODEX_SERVER_TABLE = /^mcp_servers\s*\.\s*(?:greatping|"greatping"|'greatping')$/;
const TOML_STRING = /"(?:[^"\\]|\\.)*"|'[^']*'/.source;
const CODEX_LAUNCHER_FIELD = new RegExp(
  `^([\t ]*(command|args)[\t ]*=[\t ]*)(?:${TOML_STRING}|\\[(?:[\t ,]|${TOML_STRING})*\\])([\t ]*(?:#.*)?)$`,
);

function codexMcpOwned(server: Launcher, path: string): boolean {
  return launcherCacheProblem(server.command, server.args)
    ? recordedServer(server, path)
    : mcpInvocationOwned(server.command, server.args, path);
}

/** An old cache binding can still work. Do not remove the server to repair
 * it: Codex's add/remove drops user fields such as env or enabled. */
function repairCodexCacheMcp(launcher: Launcher): string | null {
  const path = codexConfig();
  const leftAlone = `Could not safely repair GreatPing's cached MCP launcher in ${path}; the file was left as it was.`;
  try {
    const read = snapshot(path);
    const original = read.text ?? '';
    const expected = readTomlMcp(path, original);
    const server = tomlServers(expected, path).greatping;
    if (!server) return leftAlone;
    const previous = invocation(server);
    if (!launcherCacheProblem(previous.command, previous.args)) return leftAlone;
    if (!recordedServer(server, path))
      return `The cache-bound GreatPing MCP entry in ${path} was not added by GreatPing; it was left as it was.`;

    // Recognize the one-line fields Codex writes. Check the whole parsed
    // result against the expected edit; never rewrite an unusual TOML form.
    const nextLauncher = { command: launcher.command, args: [...launcher.args, 'mcp'] };
    const changed = new Set<string>();
    let inside = false;
    const next = original
      .split(/(?<=\n)/)
      .map((line) => {
        const bare = line.replace(/\r?\n$/, '');
        const header = TABLE_HEADER.exec(bare);
        if (header?.[1]) inside = CODEX_SERVER_TABLE.test(header[1]);
        const match = inside ? CODEX_LAUNCHER_FIELD.exec(bare) : null;
        const key = match?.[2];
        if (!match || (key !== 'command' && key !== 'args')) return line;
        changed.add(key);
        return `${match[1]}${JSON.stringify(nextLauncher[key])}${match[3]}${line.slice(bare.length)}`;
      })
      .join('');
    Object.assign(server, nextLauncher);
    if (changed.size !== 2 || !isDeepStrictEqual(readTomlMcp(path, next), expected))
      return leftAlone;
    writeText(path, next, { mode: statSync(read.target).mode & 0o7777, expected: read });
    recordAsset({ kind: 'mcp', path, host: 'codex', launcher: nextLauncher });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : leftAlone;
  }
}

/**
 * Removes the `[mcp_servers.greatping]` table (and its sub-tables) from
 * Codex's config.toml as text, so every other line, comment and format stays
 * as it was. Comments and blank lines right before the next table belong to
 * that table and stay; blank lines right before GreatPing's header go with
 * it. The result must parse to exactly the original settings without
 * GreatPing's server; otherwise (a dotted key, an inline table, anything
 * unexpected) the file is left untouched and removal is refused.
 *
 * Ownership, the edit and the write all use one snapshot of the file, and
 * the write is refused if Codex changed the file since; a few retries then
 * start over from the new content.
 */
function removeGreatPingTable(path: string): boolean {
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = snapshot(path);
    if (read.text === null) return false;
    const next = withoutGreatPingTable(read.text, path);
    if (next === null) return false;
    try {
      writeText(path, next, { mode: statSync(read.target).mode & 0o7777, expected: read });
      return true;
    } catch (error) {
      if (!(error instanceof ConcurrentChange)) throw error;
    }
  }
  return false;
}

/** The text without GreatPing's own table, or null when that cannot be done safely. */
function withoutGreatPingTable(original: string, path: string): string | null {
  let before: Record<string, unknown>;
  try {
    before = parseToml(original) as Record<string, unknown>;
  } catch {
    return null;
  }
  // The entry being removed must be GreatPing's in this very text.
  const server = codexMcpServer(original);
  if (!server || !codexMcpOwned(server, path)) return null;
  const lines = original.split(/(?<=\n)/);
  const kept: string[] = [];
  let inside = false;
  // Comment and blank lines seen inside GreatPing's table, which may instead
  // introduce the table that follows it.
  let pending: string[] = [];
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '');
    const header = TABLE_HEADER.exec(bare);
    if (header?.[1]) {
      const own = OWN_TABLE.test(header[1]);
      if (own && !inside) while (kept.length && /^\s*$/.test(kept.at(-1) ?? '')) kept.pop();
      if (!own && inside) kept.push(...pending);
      pending = [];
      inside = own;
      if (!inside) kept.push(line);
      continue;
    }
    if (!inside) kept.push(line);
    else if (/^\s*(?:#.*)?$/.test(bare)) pending.push(line);
    else pending = [];
  }
  // A comment after GreatPing's table at the end of the file is kept.
  kept.push(...pending.filter((line) => !/^\s*$/.test(line)));
  const next = kept.join('');
  if (next === original) return null;
  try {
    const after = parseToml(next) as Record<string, unknown>;
    const servers = before.mcp_servers as Record<string, unknown> | undefined;
    const expected = { ...before };
    if (servers) {
      const { greatping: _greatping, ...rest } = servers;
      expected.mcp_servers = rest;
    }
    // An emptied [mcp_servers] parent is fine either way.
    const normalize = (value: Record<string, unknown>) => {
      const copy = { ...value };
      const left = copy.mcp_servers as Record<string, unknown> | undefined;
      if (left && Object.keys(left).length === 0) delete copy.mcp_servers;
      return JSON.stringify(copy);
    };
    if (codexMcpServer(next) || normalize(after) !== normalize(expected)) return null;
  } catch {
    return null;
  }
  return next;
}
