import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import process from 'node:process';
import {
  isLegacyWindowsShellCommand,
  parseWindowsShellCommand,
} from '../../../../plugins/shared/windows-command.mjs';
import { detectInstallation } from '../installation';
import { supportsNodeVersion } from '../version';
import { findAllOnPath, findOnPath, isExecutable, WINDOWS_ABSOLUTE } from './executables';
import { profileOf } from './hosts';
import type { HostId } from './state';

export { findOnPath } from './executables';
export { shellCommand } from './shell-command';

/**
 * How another program (a host hook, an MCP client) starts this CLI. The
 * command must keep working after Node or GreatPing updates, so it prefers
 * stable entry points over the paths of the running process:
 *
 * 1. `greatping` on PATH when it is this installation (a global install): its
 *    bin link survives package updates.
 * 2. Otherwise a `node` on PATH that is not tied to one Node version (a
 *    version manager's shim, Homebrew's link) running this script, falling
 *    back to the running Node binary. Version managers put their versioned
 *    directory first on the PATH of child processes, so the first `node` found
 *    is often the one that disappears on the next Node update.
 */
export interface Launcher {
  command: string;
  args: string[];
}

/**
 * Paths that belong to one installed version or one shell session. Only known
 * prerelease directories count: Node's rc, nightly and v8-canary builds and
 * GreatPing's own `-main.g<sha>` builds, so an ordinary folder such as
 * `1.2.3-notes` stays usable. Kept identical to `versioned()` in the plugin bridge.
 */
export function isVersionedPath(path: string): boolean {
  return /[/\\]v?\d+\.\d+\.\d+(?:-(?:rc\.\d+|(?:nightly|v8-canary)\d{8}[0-9a-f]+|main\.g[0-9a-f]+))?[/\\]|fnm_multishells/.test(
    path,
  );
}

/** A GreatPing build of an unreleased commit, labeled `<version>-main.g<sha>`. */
export function isGreatPingBuildPath(path: string): boolean {
  return /[/\\]v?\d+\.\d+\.\d+-main\.g[0-9a-f]+[/\\]/.test(path);
}

/**
 * Package runners' caches, which they clear on their own: npm's `_npx`,
 * pnpm's keyed dlx installations, Bun's two cache layouts and Yarn's
 * disposable dlx project. Keep in step with the standalone plugin bridge.
 */
const RUNNER_CACHE =
  /[/\\](?:_npx[/\\][a-f0-9]+[/\\]node_modules|dlx[/\\][0-9a-z]{16,}[/\\](?:[^/\\]+[/\\])?node_modules|\.?bunx-\d+[^/\\]*|bun-node-[a-f0-9-]*)[/\\]/i;
const YARN_DLX = /[/\\]xfs-[a-f0-9]+[/\\]dlx-\d+(?:[/\\]|$)/i;

export function isRunnerCachePath(path: string): boolean {
  return RUNNER_CACHE.test(path) || YARN_DLX.test(path);
}

function runnerCachePath(path: string): string | null {
  if (isRunnerCachePath(path)) return path;
  const target = isAbsolute(path) ? realpath(path) : null;
  return target && isRunnerCachePath(target) ? target : null;
}

/** Runners can use an already-installed CLI. Only the actual entry (or a
 * Yarn dlx project supplying PnP for a shared zip) makes it temporary. */
export function runningFromPackageCache(script = process.argv[1], env = process.env): boolean {
  if (!script) return false;
  if (runnerCachePath(script)) return true;
  return (
    YARN_DLX.test(env.PROJECT_CWD ?? '') &&
    /\.zip[/\\]node_modules[/\\]/i.test(realpath(script) ?? script)
  );
}

function persistentCandidate(path: string): boolean {
  // Yarn also prepends short-lived bin wrappers, including one named node.
  return dirname(path) !== process.env.BERRY_BIN_FOLDER && !runnerCachePath(path);
}

/** The CLI script a launcher runs: its first JavaScript argument. */
export function launcherScript(args: string[]): string | undefined {
  return args.find((arg) => /\.(c|m)?js$/.test(arg));
}

/** Why a launcher works today but stops after an update or a cache clean. */
export interface LauncherTie {
  /** node: a Node version's folder; build: a GreatPing build's folder; cache: a package runner's cache. */
  kind: 'node' | 'build' | 'cache';
  /** The command or script that is tied. */
  path: string;
  /** Whether `path` is the command (Node or GreatPing itself) rather than the script it runs. */
  command: boolean;
  /** The Node or GreatPing version the folder names, when it names one. */
  version: string | null;
}

/**
 * What ties a launcher, by its command or by the CLI script it runs, to a
 * Node version, a GreatPing build or a package runner's cache; null when
 * both survive updates.
 */
export function launcherTie(command: string, args: string[]): LauncherTie | null {
  const script = launcherScript(args);
  const ties = [pathTie(command, true), ...(script ? [pathTie(script, false)] : [])].filter(
    (tie): tie is LauncherTie => tie !== null,
  );
  // The tie that breaks first, and whose advice (install GreatPing for good)
  // also helps with the rest: a cache, then a build, then a Node version.
  const rank = (tie: LauncherTie) => ['cache', 'build', 'node'].indexOf(tie.kind);
  return ties.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

function pathTie(path: string, isCommand: boolean): LauncherTie | null {
  const cached = runnerCachePath(path);
  if (cached) return { kind: 'cache', path: cached, command: isCommand, version: null };
  if (!isVersionedPath(path)) return null;
  const build = /[/\\]v?(\d+\.\d+\.\d+-main\.g[0-9a-f]+)[/\\]/.exec(path)?.[1];
  if (build) return { kind: 'build', path, command: isCommand, version: build };
  const node =
    /[/\\]v?(\d+\.\d+\.\d+(?:-(?:rc\.\d+|(?:nightly|v8-canary)\d{8}[0-9a-f]+))?)[/\\]/.exec(
      path,
    )?.[1];
  return { kind: 'node', path, command: isCommand, version: node ?? null };
}

export function cacheProblem(tie: LauncherTie): string {
  return `runs GreatPing from a package runner's cache, which can be cleared (${tie.path})`;
}

/** Use before existence checks so an evicted path still explains the failure. */
export function launcherCacheProblem(command: string, args: string[]): string | null {
  const tie = launcherTie(command, args);
  return tie?.kind === 'cache' ? cacheProblem(tie) : null;
}

function installedLauncher(command: string, script: string): Launcher {
  const args = [script];
  if (launcherCacheProblem(command, args))
    throw new Error(
      'No launcher outside the package runner cache was found. Run GreatPing with an installed copy of Node.js and GreatPing.',
    );
  return { command, args };
}

/** Whether two launchers run the same command with the same arguments. */
export function sameLauncher(a: Launcher, b: Launcher): boolean {
  return (
    a.command === b.command &&
    a.args.length === b.args.length &&
    a.args.every((arg, i) => arg === b.args[i])
  );
}

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Each Node answers once per process (doctor asks for the best launcher more
 * than once). A missing Node (ENOENT) or one that hangs (ETIMEDOUT) keeps
 * that answer for the run; any other failure is asked again.
 */
const nodeVersions = new Map<string, string | null>();
function nodeVersion(node: string, env?: NodeJS.ProcessEnv, cwd?: string): string | null {
  const key = [node, (env ?? process.env).PATH ?? '', cwd ?? ''].join('\0');
  if (nodeVersions.has(key)) return nodeVersions.get(key) ?? null;
  const result = probeNodeVersion(node, env, cwd);
  // A missing or hung Node stays so for this run; any other failure is asked again.
  if (result.version !== null || result.final) nodeVersions.set(key, result.version);
  return result.version;
}
function probeNodeVersion(
  node: string,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): { version: string | null; final: boolean } {
  const result = spawnSync(node, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    // Setup runs this once per candidate; a loaded computer can be slow to
    // start Node, and a candidate skipped here installs a version-tied one.
    timeout: 10_000,
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    version: result.status === 0 ? result.stdout.trim() : null,
    final: code === 'ENOENT' || code === 'ETIMEDOUT',
  };
}

/**
 * The PATH an app started from the Dock, Finder or a desktop launcher gets
 * (launchd's default on macOS), without the shell's Homebrew, nvm or Volta
 * entries. Hosts that such an app runs (Antigravity's App) start GreatPing
 * with only this.
 */
export const GUI_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
/** The environment of such an app, for checks: its PATH and nothing of the shell's. */
export const guiEnvironment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PATH: GUI_PATH,
});
/** Node's usual version-independent links, which a GUI app's PATH does not include. */
const STABLE_NODES = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
/** Hosts an app may start outside a terminal, whose commands must not need the shell's PATH. */
const GUI_HOSTS: readonly HostId[] = ['antigravity'];

/**
 * Version managers' shims, whose Node depends on the working folder or the
 * user's configuration (asdf, mise and rtx, nodenv, Volta, fnm's per-shell
 * links): by their path or the path they resolve to. A real Node binary
 * inside a version manager's tree (nvm's, fnm's, Volta's images) is not a
 * shim: it is tied to its version, which `isVersionedPath` reports.
 */
const SHIM_PATH =
  /[/\\](?:\.asdf[/\\]shims|mise[/\\]shims|\.rtx[/\\]shims|\.nodenv[/\\]shims|\.volta[/\\]bin|fnm_multishells)(?:[/\\]|$)|[/\\][^/\\]*shim[^/\\]*$/i;
/** A neutral folder for checks: no project's version file selects a Node there. */
const NEUTRAL = '/';

/** The first bytes of a file, or null. */
function head(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const bytes = Buffer.alloc(128);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, read).toString('latin1');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Why this `node` is not Node itself (or a stable link to it) but a version
 * manager's shim or another script, whose Node may differ by folder: null
 * for a real Node binary.
 */
export function nodeShimProblem(node: string): string | null {
  const target = realpath(node);
  if (!target) return `${node} is missing`;
  if (SHIM_PATH.test(node) || SHIM_PATH.test(target))
    return `${node} is a version manager's shim, whose Node depends on the folder it runs in`;
  if (head(target)?.startsWith('#!')) return `${node} is a script, not Node itself`;
  return null;
}

/**
 * Whether the program is a script that finds its interpreter through PATH
 * (`#!/usr/bin/env node`, as npm's and Homebrew's `greatping` links are):
 * started by an app with launchd's PATH, it cannot find Node.
 */
function needsShellPath(command: string): boolean {
  const line = head(command)?.split('\n')[0] ?? '';
  return line.startsWith('#!') && /\benv\b/.test(line);
}

/**
 * Read from the file only, so cheap enough for every status check: why a GUI
 * app could not start this command although a terminal can.
 */
export function guiPathProblem(command: string, args: string[]): string | null {
  if (process.platform === 'win32') return null;
  // Node and the CLI's script: Node must be Node itself, not a shim.
  if (args.length > 0) return nodeShimProblem(command);
  if (!needsShellPath(command)) return null;
  return `${command} finds Node through PATH, which an app started from the Dock may not have`;
}

/**
 * Why a GUI app cannot start this command although a terminal can: it is a
 * script that looks Node up on PATH, or it does not start with only
 * launchd's PATH (`--version`, which needs no pairing or network).
 */
export function guiLaunchProblem(
  command: string,
  args: string[],
  /** Where the app starts it; never the caller's folder, whose version files a shim reads. */
  cwd = NEUTRAL,
): string | null {
  if (process.platform === 'win32') return null;
  const found = guiPathProblem(command, args);
  if (found) return found;
  const result = spawnSync(command, [...args, '--version'], {
    env: guiEnvironment(),
    cwd,
    stdio: 'ignore',
    timeout: 10_000,
  });
  return result.status === 0 ? null : `${command} does not start with an app's PATH (${GUI_PATH})`;
}

/**
 * How an app started outside a terminal starts this CLI: Node by an
 * absolute, version-independent path running this script, never a link
 * that finds Node through PATH. The first `node` on PATH that is Node itself
 * (a binary or a stable link to one, as Homebrew's and the system's are;
 * never a version manager's shim or another script) and runs with launchd's
 * PATH from a neutral folder, else Homebrew's and /usr/local's links, else
 * the running Node (reported as tied to its version).
 */
export function guiLauncher(): Launcher {
  if (process.platform === 'win32') return currentLauncher();
  const script = process.argv[1] ? realpath(process.argv[1]) : null;
  if (!script) throw new Error('Could not locate the GreatPing executable.');
  // Node itself, never a version manager's shim, checked from a neutral
  // folder with only launchd's PATH.
  // A test transport may stand in for a computer without these links.
  const stable =
    ((globalThis as Record<symbol, unknown>)[Symbol.for('greatping.test.stableNodes')] as
      | string[]
      | undefined) ?? STABLE_NODES;
  const node = [...new Set([...findAllOnPath('node'), ...stable])]
    .filter(
      (path) =>
        isAbsolute(path) &&
        !isVersionedPath(path) &&
        persistentCandidate(path) &&
        isExecutable(path) &&
        nodeShimProblem(path) === null,
    )
    .find((path) => supportsNodeVersion(nodeVersion(path, guiEnvironment(), NEUTRAL) ?? ''));
  return installedLauncher(node ?? process.execPath, script);
}

/** The launcher hooks and MCP entries of a host are installed with. */
export function launcherFor(host: HostId): Launcher {
  return guiHost(host) ? guiLauncher() : currentLauncher();
}
/** Whether an app may start this host's commands outside a terminal. */
export const guiHost = (host: HostId) => GUI_HOSTS.includes(host) || profileOf(host)?.gui === true;

export function currentLauncher(): Launcher {
  const script = process.argv[1] ? realpath(process.argv[1]) : null;
  if (!script) throw new Error('Could not locate the GreatPing executable.');
  const managed = detectInstallation(script).launcher;
  if (managed && persistentCandidate(managed)) return { command: managed, args: [] };
  const installed = findAllOnPath('greatping').find(
    (path) => persistentCandidate(path) && realpath(path) === script,
  );
  if (installed) return { command: installed, args: [] };
  const stableNode = findAllOnPath('node')
    .filter((node) => !isVersionedPath(node) && persistentCandidate(node))
    .find((node) => supportsNodeVersion(nodeVersion(node) ?? ''));
  return installedLauncher(stableNode ?? process.execPath, script);
}

/**
 * Whether a configured command can start: the executable exists and, when it
 * runs a script, the script exists too.
 */
export function launcherProblem(command: string, args: string[]): string | null {
  const executable = isAbsolute(command) ? command : findOnPath(command);
  if (!executable || !isExecutable(executable)) return `${command} is missing`;
  const script = launcherScript(args);
  if (script && !existsSync(script)) return `${script} is missing`;
  return null;
}

/**
 * The command string GreatPing 0.5.2 and earlier wrote on Windows: each part
 * with whitespace or a quote in double quotes. It is recognized, exactly, as
 * an earlier GreatPing form and rewritten (cmd.exe parses it).
 */
export function legacyWindowsCommand(parts: string[]): string {
  return parts
    .map((part) => (/[\s"]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part))
    .join(' ');
}

/**
 * Why an installed command must be rewritten although it can run: it starts
 * an interpreter or launcher that the session's working directory can supply.
 */
export function unsafeLauncher(command: string, executable: string): string | null {
  if (isLegacyWindowsShellCommand(command)) return 'starts PowerShell without its full path';
  const absolute =
    process.platform === 'win32' ? WINDOWS_ABSOLUTE.test(executable) : isAbsolute(executable);
  if (!absolute && /[/\\]/.test(executable))
    return `uses a path relative to the project (${executable})`;
  return null;
}

/**
 * Gemini CLI's PowerShell form: the call operator, every output stream
 * dropped, a program that cannot start ignored, and the exit code reset.
 */
export function windowsFailOpen(command: string): string {
  return `try { & ${command} *> $null } catch {}; $global:LASTEXITCODE = 0`;
}
const WINDOWS_FAIL_OPEN = /^try \{ & (.+) \*> \$null \} catch \{\}; \$global:LASTEXITCODE = 0$/;

/** Splits a command string written by `shellCommand` back into its parts. */
export function parseShellCommand(command: string): string[] {
  // Gemini CLI's and Copilot CLI's PowerShell forms start with the call
  // operator, which is never one of the parts.
  const inner = WINDOWS_FAIL_OPEN.exec(command)?.[1] ?? command.replace(/^& /, '');
  const windows = parseWindowsShellCommand(inner);
  if (windows !== null) return windows;
  const parts: string[] = [];
  const pattern = /'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g;
  for (const match of inner.matchAll(pattern)) {
    parts.push(
      match[1] !== undefined
        ? match[1].replace(/'\\''/g, "'")
        : match[2] !== undefined
          ? match[2].replace(/\\"/g, '"')
          : (match[3] ?? ''),
    );
  }
  return parts;
}
