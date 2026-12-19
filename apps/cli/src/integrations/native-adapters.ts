import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { atLeast, isRelease } from '../../../../plugins/shared/semver.mjs';
import { configDir } from '../config';
import { BUILTIN_NATIVE_HOSTS } from './capabilities';
import { supportedPromptAlerts } from './coverage';
import { findHostApp, findHostCommand } from './detection';
import { removeEmptyDirectory } from './empty-directory';
import { CLAUDE_ALERTS } from './events';
import { type NativeProfileId, profileOf } from './hosts';
import { type Launcher, launcherCacheProblem, launcherProblem, shellCommand } from './launcher';
import { fingerprint, forgetAsset, type OwnedAsset, ownedAssets, recordAsset } from './ownership';
import type { PluginState } from './plugins';
import { replaceDirectory } from './replace-directory';
import { installSkill, skillState } from './skill';
import type { HostId } from './state';

/** The preferences setup writes for a plugin or native adapter (`<config>/plugins/<id>.json`). */
export const preferencesSchema = z.object({
  version: z.literal(1),
  launcher: z.object({ command: z.string().refine(isAbsolute), args: z.array(z.string()) }),
  finished: z.boolean(),
  alerts: z.array(z.enum(CLAUDE_ALERTS)),
});

type BuiltinNativeHost = (typeof BUILTIN_NATIVE_HOSTS)[number];
export type NativeHost = BuiltinNativeHost | NativeProfileId;
export function nativeHost(id: string): id is NativeHost {
  return (BUILTIN_NATIVE_HOSTS as readonly string[]).includes(id) || Boolean(profileOf(id)?.native);
}

export function nativeHome(id: BuiltinNativeHost): string {
  if (id === 'cursor') return join(homedir(), '.cursor');
  return id === 'pi'
    ? process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')
    : process.env.OPENCODE_CONFIG_DIR ||
        join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
}
export const adapterPath = (id: NativeHost) =>
  id === 'cursor'
    ? join(nativeHome(id), 'plugins', 'local', 'greatping')
    : join(configDir(), 'adapters', id);
export function nativeRegistrationPath(id: HostId): string | undefined {
  const registration = profileOf(id)?.native?.registration;
  if (registration?.kind === 'module') return registration.path();
  if (registration?.kind === 'overlay' && nativeHost(id))
    return join(adapterPath(id), registration.file);
  if (id === 'opencode') return join(nativeHome(id), 'plugins', 'greatping.js');
}

/** A preview overlay is registered on disk but intentionally not loaded by the host by default. */
export function nativeLaunchHint(id: HostId): string | null {
  const registration = profileOf(id)?.native?.registration;
  if (!nativeHost(id) || registration?.kind !== 'overlay') return null;
  return `Start the local Web profile with: ${shellCommand([...registration.launch, join(adapterPath(id), registration.file)])}`;
}
// Broken links are still user-owned entries, never permission to overwrite.
const assetExists = (path: string) => Boolean(lstatSync(path, { throwIfNoEntry: false }));
function piSources(): unknown[] {
  const file = join(nativeHome('pi'), 'settings.json');
  if (!existsSync(file)) return [];
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  if (settings.packages !== undefined && !Array.isArray(settings.packages)) throw new Error();
  return settings.packages ?? [];
}
function isPiSource(item: unknown): boolean {
  const source =
    typeof item === 'string'
      ? item
      : typeof item === 'object' && item !== null && 'source' in item
        ? item.source
        : undefined;
  return (
    typeof source === 'string' &&
    !/^(npm:|git:|https?:)/.test(source) &&
    resolve(nativeHome('pi'), source) === adapterPath('pi')
  );
}
function registered(id: NativeHost): boolean {
  if (id === 'cursor') return assetExists(adapterPath(id));
  const entry = nativeRegistrationPath(id);
  return entry ? assetExists(entry) : id === 'pi' && piSources().some(isPiSource);
}
function checkOwned(kind: 'adapter' | 'adapter-entry', path: string): OwnedAsset {
  const asset = ownedAssets().find((item) => item.kind === kind && item.path === path);
  if (!asset || fingerprint(path) !== asset.fingerprint)
    throw new AdapterProblem(
      'Adapter ownership is unknown or its files were changed; preserve it and use its installer.',
      true,
    );
  return asset;
}
export function inspectNativeAdapter(id: NativeHost): PluginState {
  const state: PluginState = {
    status: 'absent',
    path: null,
    present: false,
    version: null,
    finished: false,
    alerts: [],
    problem: null,
  };
  try {
    state.present = assetExists(adapterPath(id));
    if (!registered(id)) {
      if (!state.present) return state;
      return {
        ...state,
        status: 'broken',
        problem:
          'Adapter files remain but the native registration is missing. Run setup to repair.',
      };
    }
    state.present = true;
    state.status = 'broken';
    const asset = checkOwned('adapter', adapterPath(id));
    const entry = nativeRegistrationPath(id);
    if (entry && profileOf(id)?.native?.registration.kind !== 'overlay')
      checkOwned('adapter-entry', entry);
    else if (
      id === 'pi' &&
      piSources().some((item) => typeof item === 'object' && item !== null && isPiSource(item))
    )
      return {
        ...state,
        status: 'unknown',
        problem: 'Pi package filters are user-managed; inspect pi config before setup.',
      };
    state.path = adapterPath(id);
    state.version = JSON.parse(readFileSync(join(state.path, manifestFile(id)), 'utf8')).version;
    if (id === 'opencode') {
      state.events = [
        'PromptOpen',
        'Finished',
        ...(existsSync(join(state.path, 'opencode-v2.mjs')) ? ['form.created'] : []),
      ];
      const major = confirmedOpenCodeMajor(asset.hostVersion);
      if (major !== undefined) state.hostMajor = major;
    }
    const events = profileOf(id)?.native?.events;
    if (events) state.events = [...events];
    const file = join(configDir(), 'plugins', `${id}.json`);
    if (!existsSync(file))
      return { ...state, status: 'unconfigured', problem: `Run greatping setup ${id}.` };
    // Throws, never quoting the file, when it is not what setup wrote.
    const preferences = preferencesSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    state.finished = preferences.finished;
    state.alerts = supportedPromptAlerts(id);
    const cached = launcherCacheProblem(preferences.launcher.command, preferences.launcher.args);
    if (cached) return { ...state, problem: cached };
    if (profileOf(id)?.native?.userSkill) {
      const skill = skillState(id);
      if (skill === 'absent' || skill === 'outdated' || skill === 'foreign')
        return { ...state, problem: 'The user-level skill needs setup. Run setup to repair.' };
    }
    state.problem = launcherProblem(preferences.launcher.command, preferences.launcher.args);
    state.status = state.problem ? 'broken' : 'ready';
    return state;
  } catch {
    return {
      ...state,
      status: 'broken',
      problem:
        'Native adapter registration, files or preferences cannot be verified. Repair through setup; modified files are preserved.',
    };
  }
}
type NativeLauncher = Launcher & { indirect?: true };

function hostLauncher(id: NativeHost): NativeLauncher | null {
  const command = findHostCommand(id);
  if (!command) return null;
  const profile = profileOf(id);
  const npm = profile?.native?.npm;
  if (profile?.native && npm) {
    const entry = /\.cmd$/i.test(command)
      ? join(dirname(command), 'node_modules', npm.name, npm.entry)
      : realpathSync(command);
    const suffix = sep + npm.entry.split('/').join(sep);
    if (entry.endsWith(suffix)) {
      const root = entry.slice(0, -suffix.length);
      if (existsSync(entry) && existsSync(join(root, 'package.json'))) {
        try {
          const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
          if (metadata.name === npm.name && metadata.bin?.[profile.command] === npm.entry)
            return { command: process.execPath, args: [entry] };
        } catch {
          // No quoting package contents in diagnostic output.
        }
      }
    }
    throw new Error(`Cannot verify the npm ${npm.name} launcher on PATH.`);
  }
  // npm's Windows .cmd launcher cannot be spawned without a shell. Invoke
  // the verified package entrypoint directly; never interpolate into cmd.exe.
  if (/\.cmd$/i.test(command)) {
    if (profile?.native)
      throw new Error(
        `Cannot verify this Windows launcher for ${profile.name}; use a supported executable on PATH.`,
      );
    // Pi's own installer (pi.dev) keeps a Node launcher beside its pi.cmd that
    // runs the current release.
    const managed = join(dirname(command), 'pi-launcher.js');
    if (id === 'pi' && existsSync(managed)) return { command: process.execPath, args: [managed] };
    // OpenCode 1.x ships as `opencode-ai`, OpenCode 2 as `@opencode/cli`.
    const packages =
      id === 'pi' ? ['@earendil-works/pi-coding-agent'] : ['opencode-ai', '@opencode/cli'];
    const expected = id === 'pi' ? 'dist/bundle/cli.js' : 'bin/opencode.exe';
    for (const packageName of packages) {
      const root = join(dirname(command), 'node_modules', packageName);
      if (!existsSync(join(root, 'package.json'))) continue;
      const metadata = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      const entry = metadata.bin?.[id];
      if (metadata.name !== packageName || ![expected, `./${expected}`].includes(entry)) continue;
      return id === 'pi'
        ? { command: process.execPath, args: [join(root, entry)] }
        : { command: join(root, entry), args: [], indirect: true };
    }
    throw new Error(`Unknown ${id} Windows launcher; use the supported npm installation.`);
  }
  if (/\.(m|c)?js$/i.test(realpathSync(command)))
    return { command: process.execPath, args: [command] };
  return { command, args: [] };
}
type Version = [number, number, number];
/** Qualified host versions, inclusive minimum and exclusive maximum. */
const SUPPORTED: Record<'opencode' | 'pi', Array<[Version, Version]>> = {
  // OpenCode 2 has its own plugin system; one adapter entry serves both.
  opencode: [
    [
      [1, 18, 34],
      [2, 0, 0],
    ],
    [
      [2, 4, 0],
      [3, 0, 0],
    ],
  ],
  // Pi 1.0 kept the extension API of 0.99; qualified on 0.99 and 1.6.
  pi: [
    [
      [0, 85, 1],
      [2, 0, 0],
    ],
  ],
};
const compare = ([a1, a2, a3]: Version, [b1, b2, b3]: Version) => a1 - b1 || a2 - b2 || a3 - b3;
const inRange = (version: Version, [low, high]: [Version, Version]) =>
  compare(version, low) >= 0 && compare(version, high) < 0;
const describeRange = ([low, high]: [Version, Version]) =>
  `>=${low.join('.')} and <${high.join('.')}`;

/** A script may redirect to any installed release without changing itself. */
function nativeExecutable(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    if (readSync(fd, magic, 0, magic.length, 0) !== magic.length) return false;
    return (
      magic.readUInt16BE(0) === 0x4d5a || // PE
      [
        0x7f454c46, 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca,
        0xcafebabf, 0xbfbafeca,
      ].includes(magic.readUInt32BE(0)) // ELF, Mach-O and universal Mach-O
    );
  } finally {
    closeSync(fd);
  }
}

function hostVersionAtLauncher(
  launcher: NativeLauncher | null,
  major: number,
): OwnedAsset['hostVersion'] {
  // An interpreter or package-launcher fallback can point at a different
  // release than the shim the host actually runs. Only trust a direct binary.
  if (!launcher || launcher.indirect || launcher.args.length) return undefined;
  try {
    const path = realpathSync(launcher.command);
    const file = statSync(path);
    if (!file.isFile() || !nativeExecutable(path)) return undefined;
    const { mtimeMs, size } = file;
    return { path, mtimeMs, size, major };
  } catch {
    return undefined;
  }
}

function sameHostVersion(before: OwnedAsset['hostVersion'], after: OwnedAsset['hostVersion']) {
  return Boolean(
    before &&
      after &&
      before.path === after.path &&
      before.mtimeMs === after.mtimeMs &&
      before.size === after.size &&
      before.major === after.major,
  );
}

export function canConfirmOpenCodeVersion(): boolean {
  try {
    return hostVersionAtLauncher(hostLauncher('opencode'), 0) !== undefined;
  } catch {
    return false;
  }
}

function confirmedOpenCodeMajor(recorded: OwnedAsset['hostVersion']): number | undefined {
  if (!recorded) return undefined;
  try {
    const current = hostVersionAtLauncher(hostLauncher('opencode'), recorded.major);
    if (sameHostVersion(recorded, current)) return recorded.major;
  } catch {
    // A changed or unfamiliar launcher does not invalidate the adapter's files.
  }
  return undefined;
}

/** Exact host version qualified by this bundled profile, if any. */
export function nativeQualifiedVersion(id: NativeHost): string | null {
  const engine = profileOf(id)?.native?.engine;
  const source = engine && adapterSource(id);
  if (!source || !engine) return null;
  try {
    const version = JSON.parse(readFileSync(join(source, manifestFile(id)), 'utf8')).engines?.[
      engine
    ];
    return typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)
      ? version
      : null;
  } catch {
    return null;
  }
}

function checkHostVersion(id: NativeHost): OwnedAsset['hostVersion'] {
  // Cursor IDE owns local-plugin policy and activation; its agent CLI is a
  // separate product and its version is not an IDE compatibility probe.
  if (id === 'cursor') return undefined;
  const profile = profileOf(id);
  if (profile?.native) {
    const engine = profile.native.engine;
    const required = nativeQualifiedVersion(id);
    if (!required)
      throw new Error('This CLI build is missing the adapter’s qualified host version.');
    const launcher = hostLauncher(id);
    const major = profile.native.versions === 'major';
    const requirement = major
      ? `This adapter requires ${profile.name} ${required} or a later ${required.split('.')[0]}.x release.`
      : `This adapter requires ${profile.name} ${required} exactly.`;
    if (!launcher) throw new Error(`${requirement} The ${engine} command was not found on PATH.`);
    const child = spawnSync(launcher.command, [...launcher.args, '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4096,
    });
    const version = /^(?:v)?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(child.stdout?.trim() ?? '')?.[1];
    const accepted =
      version !== undefined &&
      (major
        ? isRelease(version) &&
          atLeast(version, required) &&
          version.split('.')[0] === required.split('.')[0]
        : version === required);
    if (child.status !== 0 || !accepted)
      throw new Error(
        `${child.status === 0 && version ? `Found ${profile.name} ${version}. ` : 'Cannot verify the installed version. '}${requirement}`,
      );
    return undefined;
  }
  const launcher = hostLauncher(id);
  // OpenCode's plugin files can be prepared before the host is installed.
  if (!launcher) return undefined;
  const before = id === 'opencode' ? hostVersionAtLauncher(launcher, 0) : undefined;
  const child = spawnSync(launcher.command, [...launcher.args, '--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, PI_OFFLINE: '1', PI_TELEMETRY: '0' },
  });
  // OpenCode 1.x prints `1.18.35`; OpenCode 2 prints `opencode v2.4.1`.
  const match = /^(?:opencode\s+)?v?(\d+)\.(\d+)\.(\d+)$/i.exec((child.stdout ?? '').trim());
  const version: Version | null = match
    ? [Number(match[1]), Number(match[2]), Number(match[3])]
    : null;
  if (id !== 'opencode' && id !== 'pi') return undefined;
  const valid = version !== null && SUPPORTED[id].some((range) => inRange(version, range));
  if (child.status !== 0 || !valid || !version) {
    const name = id === 'opencode' ? 'OpenCode' : 'Pi';
    const range = SUPPORTED[id].map(describeRange).join(' or ');
    const found =
      version && child.status === 0 ? `${name} ${version.join('.')} is not supported. ` : '';
    throw new Error(
      `${found}This adapter requires ${name} ${range}. Update ${name}, then run greatping setup ${id} again.`,
    );
  }
  return before && sameHostVersion(before, hostVersionAtLauncher(launcher, 0))
    ? { ...before, major: version[0] }
    : undefined;
}
export function nativeHostProblem(id: NativeHost, refresh = false): string | null {
  try {
    const observed = checkHostVersion(id);
    if (id === 'opencode' && refresh && observed) {
      const asset = ownedAssets().find(
        (item) => item.kind === 'adapter' && item.path === adapterPath(id),
      );
      if (asset && !sameHostVersion(asset.hostVersion, observed))
        recordAsset({ ...asset, hostVersion: observed });
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Cannot verify the installed host version.';
  }
}
function piPackage(action: 'install' | 'remove'): void {
  const launcher = hostLauncher('pi');
  if (!launcher) throw new Error('The pi command must be installed and available on PATH.');
  const child = spawnSync(launcher.command, [...launcher.args, action, adapterPath('pi')], {
    stdio: 'ignore',
    timeout: 10000,
    env: { ...process.env, PI_OFFLINE: '1', PI_TELEMETRY: '0' },
  });
  if (child.status !== 0)
    throw new Error(`pi ${action} failed; inspect the native package manager.`);
  if (registered('pi') !== (action === 'install'))
    throw new Error(`pi ${action} did not update the expected native package registration.`);
}
const manifestFile = (id: NativeHost) =>
  id === 'cursor' ? '.cursor-plugin/plugin.json' : 'package.json';
function adapterSource(id: NativeHost): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    join(here, 'adapters', id, 'greatping'),
    join(here, '..', 'adapters', id, 'greatping'),
    join(here, '../../../../plugins', id, 'greatping'),
  ].find((file) => existsSync(join(file, manifestFile(id))));
}
/** The adapter version this CLI installs, or null when the build lacks it. */
export function bundledAdapterVersion(id: NativeHost): string | null {
  const source = adapterSource(id);
  if (!source) return null;
  try {
    const version = JSON.parse(readFileSync(join(source, manifestFile(id)), 'utf8')).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}
/**
 * Why an adapter cannot be installed. `unsafe` marks state that writing would
 * damage or that GreatPing must not guess about (edited files, unreadable
 * settings); otherwise the host is only absent or unsupported.
 */
class AdapterProblem extends Error {
  constructor(
    message: string,
    readonly unsafe: boolean,
  ) {
    super(message);
  }
}

/** Everything installing an adapter needs, checked without writing; throws the first problem. */
function checkInstallable(id: NativeHost) {
  // Installation must not write any files if it cannot record their owner.
  ownedAssets();
  let hostVersion: OwnedAsset['hostVersion'];
  try {
    hostVersion = checkHostVersion(id);
  } catch (error) {
    throw new AdapterProblem(error instanceof Error ? error.message : String(error), false);
  }
  const path = adapterPath(id);
  if (assetExists(path)) checkOwned('adapter', path);
  const entry = nativeRegistrationPath(id);
  if (entry && profileOf(id)?.native?.registration.kind !== 'overlay' && assetExists(entry))
    checkOwned('adapter-entry', entry);
  if (profileOf(id)?.native?.userSkill) {
    const skill = skillState(id);
    if (skill === 'foreign' || skill === 'modified')
      throw new AdapterProblem('The user-level skill is occupied or modified; preserve it.', true);
  }
  if (id === 'pi' && inspectNativeAdapter(id).status === 'unknown')
    throw new AdapterProblem(
      'Pi package filters are user-managed; use pi config to enable resources.',
      true,
    );
  let piRegistered = false;
  if (id === 'pi')
    try {
      piRegistered = registered(id);
    } catch {
      // Never show parser output: host settings can hold credentials.
      throw new AdapterProblem(
        `${join(nativeHome(id), 'settings.json')} cannot be read; fix it, then run greatping setup pi again.`,
        true,
      );
    }
  // Pi registers the adapter through its own `pi install`. OpenCode's files
  // can be prepared before OpenCode is installed; it loads them on start.
  if (id === 'pi' && !piRegistered && !hostLauncher(id))
    throw new AdapterProblem(
      'Pi was not found on PATH. Install Pi, then run greatping setup pi again.',
      false,
    );
  if (
    id === 'cursor' &&
    !existsSync(nativeHome(id)) &&
    !findHostCommand('cursor') &&
    !findHostApp('cursor')
  )
    throw new AdapterProblem(
      'Cursor IDE was not found for this user. Install Cursor, then run greatping setup cursor again.',
      false,
    );
  const source = adapterSource(id);
  if (!source)
    throw new AdapterProblem('The bundled native adapter is missing from this CLI build.', true);
  return { source, hostVersion: id === 'opencode' ? hostVersion : undefined };
}

/** Why the adapter cannot be installed or updated now, or null. Reads only. */
export function nativeInstallProblem(id: NativeHost): { message: string; unsafe: boolean } | null {
  try {
    checkInstallable(id);
    return null;
  } catch (error) {
    if (error instanceof AdapterProblem) return { message: error.message, unsafe: error.unsafe };
    return {
      message: error instanceof Error ? error.message : 'The adapter cannot be installed.',
      unsafe: true,
    };
  }
}

export function installNativeAdapter(id: NativeHost): void {
  const { source, hostVersion } = checkInstallable(id);
  const path = adapterPath(id);
  const fresh = !assetExists(path);
  mkdirSync(dirname(path), { recursive: true });
  replaceDirectory(source, path);
  const registration = profileOf(id)?.native?.registration;
  const entry = nativeRegistrationPath(id);
  const url = JSON.stringify(pathToFileURL(join(path, 'index.js')).href);
  if (entry && registration?.kind === 'overlay') {
    writeFileSync(entry, `- insert:\n    - id: ${registration.pluginId}\n      name: ${url}\n`);
  }
  recordAsset({
    kind: 'adapter',
    host: id,
    path,
    fingerprint: fingerprint(path),
    ...(hostVersion ? { hostVersion } : {}),
  });
  if (id === 'pi' && !registered(id)) {
    try {
      piPackage('install');
    } catch (error) {
      // Leave nothing behind that only Pi's registration would explain.
      if (fresh) {
        rmSync(path, { recursive: true, force: true });
        forgetAsset('adapter', path);
      }
      throw error;
    }
  }
  if (entry && registration?.kind !== 'overlay') {
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, `export { default } from ${url};\n`);
    recordAsset({
      kind: 'adapter-entry',
      host: id,
      path: entry,
      fingerprint: fingerprint(entry),
    });
  }
  if (profileOf(id)?.native?.userSkill) installSkill(id);
}
export function removeNativeAdapter(id: NativeHost): void {
  const path = adapterPath(id);
  if (assetExists(path)) checkOwned('adapter', path);
  const entry = nativeRegistrationPath(id);
  if (entry && profileOf(id)?.native?.registration.kind !== 'overlay' && assetExists(entry)) {
    checkOwned('adapter-entry', entry);
    rmSync(entry);
    forgetAsset('adapter-entry', entry);
  } else if (id === 'pi' && registered(id)) piPackage('remove');
  rmSync(path, { recursive: true, force: true });
  forgetAsset('adapter', path);
  // The saved launcher choice stays (setup again keeps it); the capability
  // cache of the adapter's runtime goes, and the folders once nothing is in them.
  const plugins = join(configDir(), 'plugins');
  rmSync(join(plugins, `${id}.capabilities.json`), { force: true });
  if (id === 'pi') rmSync(join(plugins, 'pi.tools.json'), { force: true });
  for (const folder of [plugins, join(configDir(), 'adapters')]) removeEmptyDirectory(folder);
}
