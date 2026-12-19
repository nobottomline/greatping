import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmConfigLock, withConfigLock } from '../config';
import { antigravitySkillDir } from './antigravity';
import { profileOf } from './hosts';
import { canonicalSkillPath, managedSkillInstalled } from './managed-skills';
import { copilotHome, geminiUserHome, qwenHome } from './mcp';
import { nativeHome } from './native-adapters';
import { changeAsset, fingerprint, forgetAsset, installersOf, ownedAssets } from './ownership';
import { claudeHome } from './plugins';
import type { HostId } from './state';

/**
 * The GreatPing agent skill. Its source is `skills/greatping/SKILL.md` at the
 * repository root, which `npx skills add` also installs; the build copies it
 * next to the CLI so an installed CLI can set it up offline.
 */

/** Where each host reads user-level skills. */
export function skillDir(host: HostId): string {
  const profile = profileOf(host);
  if (profile?.skillDir) return profile.skillDir();
  if (host === 'qwen') return join(qwenHome(), 'skills', 'greatping');
  if (host === 'copilot') return join(copilotHome(), 'skills', 'greatping');
  // Antigravity's personal skills, read by its App and its CLI. The CLI also
  // reads ~/.agents/skills, where this copy takes precedence by name, so the
  // skill is listed once.
  if (host === 'antigravity') return antigravitySkillDir();
  if (host === 'cursor') return join(nativeHome(host), 'skills', 'greatping');
  if (host === 'opencode' || host === 'pi') return join(nativeHome(host), 'skills', 'greatping');
  // Gemini CLI reads ~/.agents/skills too, against its own home; one copy
  // there avoids its warning about the same skill in two places.
  if (host === 'gemini') return join(geminiUserHome(), '.agents', 'skills', 'greatping');
  return host === 'claude'
    ? join(claudeHome(), 'skills', 'greatping')
    : join(homedir(), '.agents', 'skills', 'greatping');
}

export function bundledSkill(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'SKILL.md'),
    join(here, '..', 'SKILL.md'),
    join(here, '..', '..', '..', '..', 'skills', 'greatping', 'SKILL.md'),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return readFileSync(path, 'utf8');
  }
  throw new Error('The GreatPing skill is missing from this installation.');
}

function isGreatPingSkill(path: string): boolean {
  try {
    return /^name:\s*greatping\s*$/m.test(readFileSync(join(path, 'SKILL.md'), 'utf8'));
  } catch {
    return false;
  }
}

export function skillInstalled(host: HostId): boolean {
  if (profileOf(host)?.native && !profileOf(host)?.skillDir) return false;
  return isGreatPingSkill(skillDir(host));
}

/**
 * Who owns a host's GreatPing skill and whether it matches this CLI.
 * - `current`/`outdated`: the bundled copy, unchanged since this CLI wrote it
 *   (or a recognized legacy bundled copy), matching this CLI or an older one.
 * - `modified`: the bundled copy, edited afterwards; it is never overwritten.
 * - `managed`: installed through `npx skills`, which also updates it.
 * - `external`: a GreatPing skill installed some other way; left alone.
 * - `foreign`: another skill, or a broken link, occupies the directory.
 */
export type SkillState =
  | 'absent'
  | 'current'
  | 'outdated'
  | 'modified'
  | 'managed'
  | 'external'
  | 'foreign';

const legacySkillHashes = new Set([
  'a93d2819e14345dc306ec3621d814f533b9a6683ce2e830a576df88a1bc4c5d3',
]);
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** A plain directory holding only an unchanged legacy bundled SKILL.md. */
function bundledCopy(dir: string): boolean {
  if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return false;
  if (readdirSync(dir).join() !== 'SKILL.md') return false;
  if (!lstatSync(join(dir, 'SKILL.md')).isFile()) return false;
  const hash = sha256(readFileSync(join(dir, 'SKILL.md')));
  return legacySkillHashes.has(hash);
}

export function skillState(host: HostId, content = bundledSkill()): SkillState {
  const dir = skillDir(host);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return 'absent';
  // An empty folder holds no skill: installing writes it, and decides under
  // the journal's lock what another agent's setup did there meanwhile.
  if (info.isDirectory() && readdirSync(dir).length === 0) return 'absent';
  if (!isGreatPingSkill(dir)) return 'foreign';
  const link = lstatSync(dir).isSymbolicLink();
  if (managedSkillInstalled() && (link || dir === canonicalSkillPath())) return 'managed';
  const owned = ownedAssets().find((asset) => asset.kind === 'skill' && asset.path === dir);
  if (owned?.fingerprint && fingerprint(dir) !== owned.fingerprint) return 'modified';
  // An old journal entry without a hash grants no more ownership than an
  // unrecorded copy. Never follow a skill link when writing an update.
  if (link || !lstatSync(join(dir, 'SKILL.md')).isFile()) return 'external';
  if (!owned?.fingerprint && !bundledCopy(dir)) return 'external';
  return readFileSync(join(dir, 'SKILL.md'), 'utf8') === content ? 'current' : 'outdated';
}

/**
 * Installs or updates the bundled skill. A skill managed by `npx skills` or
 * installed another way is left as it is; edited or foreign files are an error.
 */
export function installSkill(host: HostId, content = bundledSkill()): void {
  const dir = skillDir(host);
  // Checked, written and recorded under the journal's lock: an agent sharing
  // this copy and setting up at the same time must not find it written but
  // not yet recorded, take it for someone else's and leave itself out.
  withConfigLock(
    () => {
      const state = skillState(host, content);
      if (state === 'managed' || state === 'external') return;
      if (state === 'foreign') throw new Error(`Another skill occupies ${dir}.`);
      if (state === 'modified') throw new Error(`The installed skill was changed: ${dir}.`);
      if (state !== 'current') {
        // Before the folder exists: a lost ticket must not leave an empty
        // folder that the next setup takes for another skill.
        confirmConfigLock();
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), content, { mode: 0o644 });
      }
      const print = fingerprint(dir);
      changeAsset('skill', dir, (before) => {
        const hosts = [...new Set([...installersOf(before), host])];
        return {
          kind: 'skill',
          host,
          ...(hosts.length > 1 ? { hosts } : {}),
          path: dir,
          fingerprint: print,
        };
      });
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}

/**
 * Whether the journal records `host` as an installer of the skill copy it
 * reads; true when GreatPing owns no copy there, as there is nothing to add.
 */
export function skillUserRecorded(host: HostId): boolean {
  const dir = skillDir(host);
  const owned = ownedAssets().find((asset) => asset.kind === 'skill' && asset.path === dir);
  if (!owned) return true;
  return installersOf(owned).includes(host);
}

/**
 * Records `host` as an installer of the up-to-date copy another agent put in
 * a home they share (Qwen Code and Copilot CLI), so removing that agent
 * leaves it to this one.
 */
export function recordSkillUser(host: HostId): void {
  if (skillUserRecorded(host)) return;
  changeAsset('skill', skillDir(host), (owned) =>
    !owned || installersOf(owned).includes(host)
      ? undefined
      : { ...owned, host, hosts: [...installersOf(owned), host] },
  );
}

/** Whether an agent other than `host` is recorded as an installer of the copy it reads. */
export function hasOtherInstaller(host: HostId): boolean {
  const dir = skillDir(host);
  const owned = ownedAssets().find((asset) => asset.kind === 'skill' && asset.path === dir);
  const installers = installersOf(owned);
  return installers.some((installer) => installer !== host) && installers.includes(host);
}

/**
 * Drops `host` from the installers of the copy it reads, when other agents
 * recorded there keep it: turning the skill off for one agent then leaves
 * the copy to the others only, and the last of them removes it.
 */
export function forgetSkillUser(host: HostId): boolean {
  let forgotten = false;
  changeAsset('skill', skillDir(host), (owned) => {
    const installers = installersOf(owned);
    const others = installers.filter((installer) => installer !== host);
    if (!owned || others.length === 0 || others.length === installers.length) return undefined;
    forgotten = true;
    const { hosts: _all, ...entry } = owned;
    return {
      ...entry,
      host: others.at(-1) as HostId,
      ...(others.length > 1 ? { hosts: others } : {}),
    };
  });
  return forgotten;
}

/** Removes the skill only when it is GreatPing's; returns whether it did. */
export function checkSkillRemoval(host: HostId, dir = skillDir(host)): boolean {
  if (!existsSync(dir)) {
    return false;
  }
  const owned = ownedAssets().find((asset) => asset.kind === 'skill' && asset.path === dir);
  if (!isGreatPingSkill(dir)) {
    if (owned) throw new Error(`The recorded skill was replaced or changed: ${dir}.`);
    return false;
  }
  // Without a journal entry, or with an old one that has no hash (as in
  // skillState), only an unedited copy of a known release is ours.
  if (owned?.fingerprint ? fingerprint(dir) !== owned.fingerprint : !bundledCopy(dir))
    throw new Error(
      `Skill ownership is unknown or files changed: ${dir}. Remove it through its installer.`,
    );
  return true;
}

/** The path does not exist; any other error (permissions) is not taken for absence. */
export function pathMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function uninstallSkill(host: HostId, dir = skillDir(host)): boolean {
  if (!checkSkillRemoval(host, dir)) {
    // Ownership is forgotten only for a copy that is really gone.
    if (pathMissing(dir)) forgetAsset('skill', dir);
    return false;
  }
  rmSync(dir, { recursive: true, force: true });
  forgetAsset('skill', dir);
  return true;
}
