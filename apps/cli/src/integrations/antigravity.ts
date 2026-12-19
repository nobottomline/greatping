import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { withConfigLock } from '../config';
import { ConcurrentChange, type Json, parseJsonText } from './json-file';
import type { Launcher } from './launcher';
import { fingerprint, forgetAsset, ownedAssets, recordAsset } from './ownership';

/**
 * Google Antigravity: its App, its CLI (`agy`) and its IDE read personal
 * customizations from one folder, `~/.gemini/config`. GreatPing's hooks live
 * in a plugin folder there that GreatPing owns whole
 * (`plugins/greatping/`: `plugin.json` and `hooks.json`); Antigravity loads a
 * plugin placed in that folder, enabled, without an install step. Its MCP
 * server is an entry of `mcp_config.json` in the same folder (mcp.ts) and its
 * skill a copy in `skills/greatping` (skill.ts). See
 * docs/agent-integrations.md, "Antigravity".
 */

export const antigravityConfig = () => join(homedir(), '.gemini', 'config');
export const antigravityPlugin = () => join(antigravityConfig(), 'plugins', 'greatping');
export const antigravityMcpConfig = () => join(antigravityConfig(), 'mcp_config.json');
export const antigravitySkillDir = () => join(antigravityConfig(), 'skills', 'greatping');

/** The data folders of the App, the CLI and the IDE. */
const DATA = ['antigravity', 'antigravity-cli', 'antigravity-ide'];

export function antigravityTrace(): string | undefined {
  const gemini = join(homedir(), '.gemini');
  return [...DATA.map((name) => join(gemini, name)), antigravityConfig()].find((path) =>
    existsSync(path),
  );
}

/** The manifest that makes the folder a plugin; Antigravity reads only this one name. */
const MANIFEST = {
  name: 'greatping',
  displayName: 'GreatPing',
  version: '1.0.0',
  description:
    'Alerts your phone through GreatPing when Antigravity asks you a question or finishes a turn.',
  author: { name: 'GreatPing', url: 'https://greatping.com' },
  homepage: 'https://greatping.com/docs/agents/antigravity',
  license: 'MIT',
};

const changed = (path: string) =>
  `${path} was changed after GreatPing wrote it, or GreatPing did not write it; it is left as it is. Remove or rename it, then run setup again.`;

const recorded = (path: string) =>
  ownedAssets().find((asset) => asset.kind === 'hooks' && asset.path === path);

/**
 * Why GreatPing's plugin folder must be left as it is: it exists but is not a
 * plain folder holding exactly the files GreatPing wrote and recorded.
 */
export function pluginProblem(path = antigravityPlugin(), recordedAt = path): string | null {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isDirectory() || info.isSymbolicLink()) return changed(recordedAt);
  const asset = recorded(recordedAt);
  let actual: string;
  try {
    actual = fingerprint(path);
  } catch {
    return changed(recordedAt);
  }
  return asset?.fingerprint && actual === asset.fingerprint ? null : changed(recordedAt);
}

/** A file of GreatPing's plugin folder as JSON, or null when it has none. */
export function pluginFile(path: string, name: 'hooks.json'): Json | null {
  const file = join(path, name);
  if (!existsSync(file)) return null;
  const parsed = parseJsonText(file, readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${file} is not a JSON object.`);
  return parsed as Json;
}

const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** `fingerprint` of the folder these files would make, computed before writing. */
function treeFingerprint(files: Record<string, string>): string {
  const digest = createHash('sha256');
  digest.update('\0dir\0');
  for (const name of Object.keys(files).sort())
    digest.update(`/${name}\0`).update(files[name] ?? '');
  return digest.digest('hex');
}

/**
 * Writes GreatPing's plugin folder whole: its manifest and `hooks.json`, or,
 * without hooks, nothing (the folder is removed). A folder someone changed is
 * never overwritten or deleted, and one created meanwhile is never replaced:
 * the new folder is staged next to `~/.gemini/config/plugins` (where
 * Antigravity does not look for plugins) and moved into place, and an
 * existing one is first moved aside and judged as moved.
 */
export function writePlugin(path: string, hooks: Json | null, launcher: Launcher | null): void {
  const config = dirname(dirname(path));
  const id = randomUUID();
  const aside = join(config, `.greatping-plugin.${id}.old`);
  /** Puts `aside` back only where nothing appeared since; returns whether it could. */
  const restoreAside = (): boolean => {
    try {
      if (lstatSync(path, { throwIfNoEntry: false })) return false;
      renameSync(aside, path);
      return true;
    } catch {
      return false;
    }
  };
  /** Moves the current folder aside; puts it back, never over a new one, if it changed. */
  const moveAside = () => {
    renameSync(path, aside);
    const moved = pluginProblem(aside, path);
    if (!moved) return;
    // Put back only where nothing appeared since; otherwise say where it is.
    if (!restoreAside()) throw new Error(`${moved} It was moved to ${aside}.`);
    throw new Error(moved);
  };
  if (!hooks) {
    const problem = pluginProblem(path);
    if (problem) throw new Error(problem);
    const exists = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    if (!exists) {
      forgetAsset('hooks', path);
      return;
    }
    moveAside();
    rmSync(aside, { recursive: true, force: true });
    forgetAsset('hooks', path);
    return;
  }
  withConfigLock(
    () => {
      const problem = pluginProblem(path);
      if (problem) throw new Error(problem);
      const exists = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      const files = { 'hooks.json': text(hooks), 'plugin.json': text(MANIFEST) };
      // Until the new folder is in place the record stays as it is; a first
      // install records its launcher, without a fingerprint.
      const firstInstall = !recorded(path) && Boolean(launcher);
      if (firstInstall && launcher)
        recordAsset({ kind: 'hooks', path, host: 'antigravity', launcher });
      const staged = join(config, `.greatping-plugin.${id}.new`);
      let movedAside = false;
      let installed = false;
      try {
        mkdirSync(staged, { recursive: true, mode: 0o700 });
        for (const [name, content] of Object.entries(files))
          writeFileSync(join(staged, name), content, { mode: 0o600 });
        mkdirSync(dirname(path), { recursive: true });
        if (exists) {
          moveAside();
          movedAside = true;
        }
        try {
          // Refused when a folder with files appeared at the path meanwhile.
          renameSync(staged, path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const concurrent =
            code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM'
              ? new ConcurrentChange(path)
              : null;
          if (movedAside && !restoreAside()) {
            const base = concurrent ?? error;
            const message = base instanceof Error ? base.message : String(base);
            if (concurrent) {
              concurrent.message = `${message} The previous plugin folder was moved to ${aside}.`;
              throw concurrent;
            }
            throw new Error(`${message} The previous plugin folder was moved to ${aside}.`);
          }
          if (concurrent) throw concurrent;
          throw error;
        }
        installed = true;
        if (movedAside) rmSync(aside, { recursive: true, force: true });
        // What was written, never re-read: files put there afterwards are not
        // recorded as GreatPing's.
        recordAsset({
          kind: 'hooks',
          path,
          host: 'antigravity',
          ...(launcher ? { launcher } : {}),
          fingerprint: treeFingerprint(files),
        });
      } catch (error) {
        if (firstInstall && !installed) forgetAsset('hooks', path);
        throw error;
      } finally {
        rmSync(staged, { recursive: true, force: true });
      }
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}

/**
 * Why Antigravity does not run the plugin's hooks although they are
 * installed: the user turned the plugin off (`/plugin`, `agy plugin disable`,
 * or Customizations › Installed in the App), which it records in its own
 * `config.json`. Setup never changes that choice.
 */
export function pluginDisabled(): string | null {
  try {
    const config = JSON.parse(
      readFileSync(join(antigravityConfig(), 'config.json'), 'utf8').replace(/^\uFEFF/, ''),
    ) as { plugins?: Record<string, { enabled?: unknown }> };
    return config?.plugins?.greatping?.enabled === false
      ? 'the GreatPing plugin is turned off in Antigravity (/plugin, or Customizations › Installed)'
      : null;
  } catch {
    return null;
  }
}
