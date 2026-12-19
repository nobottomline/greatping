import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { HOSTS, inspectHooks, uninstallHooks } from './host-hooks';
import { PROFILES, profileOf } from './hosts';
import { PROFILE_HOST_IDS } from './hosts/ids';
import { HOST_IDS } from './index';
import { readJson, readJsonSnapshot, writeJson } from './json-file';
import {
  canonicalSkillPath,
  checkManagedSkill,
  MANAGED_AGENTS,
  managedSkillInstalled,
  removeManagedSkill,
  type SkillsAgent,
} from './managed-skills';
import {
  claudeMcpConfig,
  codexConfig,
  codexMcpServer,
  inspectMcp,
  managedMcpHost,
  managedMcpOwned,
  managedMcpPath,
  managedMcpProblem,
  mcpInvocationOwned,
  present,
  unregisterCodexMcp,
  unregisterManagedMcp,
} from './mcp';
import {
  adapterPath,
  inspectNativeAdapter,
  nativeHost,
  removeNativeAdapter,
} from './native-adapters';
import { fingerprint, forgetAsset, installersOf, ownedAssets, recordAsset } from './ownership';
import { checkSkillRemoval, skillDir, skillInstalled, uninstallSkill } from './skill';
import { skillChosen } from './skills-cli';
import type { HostId } from './state';

/**
 * The skills manager's name of each host whose copy GreatPing may remove
 * through it. Not Antigravity: skills 1.7.0 removes its `antigravity` agent's
 * folder (`~/.gemini/antigravity/skills/greatping`) whoever put it there,
 * and GreatPing never installs a copy there (its own is in
 * `~/.gemini/config/skills`, removed by its journal entry).
 */
const SKILLS_AGENT: Partial<Record<HostId, SkillsAgent>> = {
  claude: 'claude-code',
  codex: 'codex',
  gemini: 'gemini-cli',
  qwen: 'qwen-code',
  copilot: 'github-copilot',
  opencode: 'opencode',
  pi: 'pi',
  cursor: 'cursor',
};

export interface RemovalAction {
  id: string;
  label: string;
  problem?: string;
  run(): void | Promise<void>;
}
export interface RemovalOutcome {
  id: string;
  label: string;
  status: 'removed' | 'failed';
  error?: string;
}

export function integrationRemoval(ids: HostId[], full = false): RemovalAction[] {
  const actions: RemovalAction[] = [];
  const assets = ownedAssets();
  for (const id of ids) {
    if (nativeHost(id)) {
      if (inspectNativeAdapter(id).status !== 'absent' || existsSync(adapterPath(id)))
        actions.push({
          id: `adapter:${id}`,
          label: `Remove GreatPing native adapter from ${HOSTS[id].name}`,
          run: () => removeNativeAdapter(id),
        });
      continue;
    }
    const paths = new Set([
      HOSTS[id].settingsPath(),
      ...assets.filter((a) => a.kind === 'hooks' && a.host === id).map((a) => a.path),
    ]);
    for (const path of paths) {
      const host = { ...HOSTS[id], settingsPath: () => path };
      const state = inspectHooks(host);
      if (state.status !== 'off')
        actions.push({
          id: `hooks:${path}`,
          label: host.plugin
            ? `Remove the GreatPing plugin ${path}`
            : `Remove GreatPing hooks from ${path}`,
          run: () => {
            uninstallHooks(host);
            if (inspectHooks(host).status !== 'off')
              throw new Error('GreatPing hooks remain or settings are unreadable.');
          },
        });
    }
    if (id === 'codex') {
      const mcpPaths = new Set([
        codexConfig(),
        ...assets
          .filter((asset) => asset.kind === 'mcp' && asset.host === 'codex')
          .map((asset) => asset.path),
      ]);
      for (const path of mcpPaths) {
        if (!existsSync(path)) continue;
        const text = readFileSync(path, 'utf8');
        // A file Codex cannot read either may still hold GreatPing's server:
        // passing it over would remove the CLI it starts once the file is fixed.
        const unsafe = !tomlParses(text) && text.includes('greatping');
        if (unsafe) {
          actions.push(unreadable(`mcp:${path}`, `Remove GreatPing MCP from ${path}`, path));
          continue;
        }
        if (codexMcpServer(text))
          actions.push({
            id: `mcp:${path}`,
            label: `Remove GreatPing MCP from ${path}`,
            run: () => {
              if (!unregisterCodexMcp(path))
                throw new Error(
                  'Could not remove Codex MCP. Check ownership and the codex command on PATH.',
                );
            },
          });
      }
    }
    if (managedMcpHost(id)) {
      const mcpPaths = new Set([
        managedMcpPath(id),
        ...assets
          .filter((asset) => asset.kind === 'mcp' && asset.host === id)
          .map((asset) => asset.path),
      ]);
      // Only GreatPing's own entry; a greatping server the user added stays.
      for (const path of mcpPaths) {
        // A file GreatPing recorded an entry in but cannot read now, or one
        // that names a key twice on the way to the entry, is never passed
        // over: the removal fails, so the journal keeps its record.
        const recorded = assets.some((asset) => asset.kind === 'mcp' && asset.path === path);
        // A link whose target moved is not absent: lstat, not existsSync.
        const unsafe = recorded && present(path) ? managedMcpProblem(id, path) : null;
        if (unsafe) {
          actions.push({
            id: `mcp:${path}`,
            label: `Remove GreatPing MCP from ${path}`,
            problem: unsafe,
            run: () => {
              throw new Error(`${unsafe} Fix the file, then run the removal again.`);
            },
          });
          continue;
        }
        if (managedMcpOwned(id, path))
          actions.push({
            id: `mcp:${path}`,
            label: `Remove GreatPing MCP from ${path}`,
            run: () => {
              if (!unregisterManagedMcp(id, path))
                throw new Error('The GreatPing MCP entry changed and was left as it is.');
            },
          });
      }
    }
    if (id === 'claude') {
      const path = claudeMcpConfig();
      let settings: ReturnType<typeof readJson>;
      try {
        settings = readJson(path);
      } catch {
        // Claude Code keeps all of its state in this file; one that does not
        // parse is passed over only when it cannot name GreatPing at all.
        if (mayNameGreatping(path))
          actions.push(unreadable(`mcp:${path}`, 'Remove GreatPing MCP from Claude Code', path));
        continue;
      }
      const servers = settings.mcpServers as
        | Record<string, { command?: string; args?: string[] }>
        | undefined;
      const own = servers?.greatping;
      if (own)
        actions.push({
          id: `mcp:${path}`,
          label: 'Remove GreatPing MCP from Claude Code',
          run: () => {
            const { value: fresh, snapshot } = readJsonSnapshot(path);
            const mcp = fresh.mcpServers as Record<string, { command?: string; args?: string[] }>;
            const current = mcp?.greatping;
            if (!current) return;
            if (!mcpInvocationOwned(current.command ?? '', current.args ?? [], path))
              throw new Error('The Claude MCP entry has unknown ownership.');
            const { greatping: _removed, ...kept } = mcp;
            writeJson(path, { ...fresh, mcpServers: kept }, { backup: false, expected: snapshot });
            forgetAsset('mcp', path);
          },
        });
    }
  }
  let managed: boolean;
  try {
    managed = managedSkillInstalled();
  } catch {
    // The manager's lock cannot be read: its copies are left alone, and the
    // removal through it reports the problem (checkManagedSkill).
    managed = true;
  }
  // Removing one agent removes the manager's copy for that agent only, and
  // only for agents whose copy the manager's own folder is.
  const managedFor = full || ids.length > 1 || !ids[0] ? null : SKILLS_AGENT[ids[0]];
  if (managed && (full || ids.length > 1 || managedFor)) {
    let problem: string | undefined;
    try {
      checkManagedSkill();
    } catch (error) {
      problem = error instanceof Error ? error.message : 'Cannot verify the managed skill.';
    }
    actions.push({
      id: 'skills:global',
      ...(problem ? { problem } : {}),
      label:
        full || ids.length > 1
          ? 'Remove the GreatPing skill through npx skills from the agents GreatPing sets up'
          : `Remove the GreatPing skill through npx skills for ${ids[0]}`,
      run: () => removeManagedSkill(managedFor ? [managedFor] : MANAGED_AGENTS),
    });
  }
  const planned = new Set<string>();
  // A copy kept for other agents that installed it there forgets the
  // removed ones, so the last of them to be removed takes it.
  function keepForOthers(path: string): void {
    const asset = assets.find((entry) => entry.kind === 'skill' && entry.path === path);
    const installers = installersOf(asset);
    const others = installers.filter((installer) => !ids.includes(installer));
    if (!asset || planned.has(path) || others.length === 0 || others.length === installers.length)
      return;
    planned.add(path);
    const last = others.at(-1) as HostId;
    actions.push({
      id: `skill-users:${path}`,
      label: `Keep the GreatPing skill at ${path} for ${others.map((other) => HOSTS[other].name).join(' and ')}`,
      run: () => {
        const { hosts: _all, ...entry } = asset;
        recordAsset({ ...entry, host: last, ...(others.length > 1 ? { hosts: others } : {}) });
      },
    });
  }
  // A skill GreatPing installed for a profile under an earlier
  // GEMINI_CLI_HOME, QWEN_HOME or COPILOT_HOME: removed like that profile's
  // hooks and MCP tools, unless an agent or a recorded profile still reads it.
  for (const asset of assets) {
    const { path } = asset;
    if (asset.kind !== 'skill') continue;
    // Any agent that installed it there (several, for a folder they share).
    const host = installersOf(asset).find(
      (installer) =>
        PROFILE_HOSTS.includes(installer) &&
        ids.includes(installer) &&
        path !== skillDir(installer),
    );
    if (!host) continue;
    if (otherInstallers(path, ids).length > 0) {
      keepForOthers(path);
      continue;
    }
    if (
      HOST_IDS.some(
        (other) => !ids.includes(other) && skillDir(other) === path && usesSkill(other),
      ) ||
      recordedProfileReads(path, ids)
    )
      continue;
    if (!existsSync(path) || planned.has(path)) continue;
    planned.add(path);
    let problem: string | undefined;
    try {
      checkSkillRemoval(host, path);
    } catch (error) {
      problem = error instanceof Error ? error.message : 'Cannot verify the skill.';
    }
    actions.push({
      ...(problem ? { problem } : {}),
      id: `skill:${path}`,
      label: `Remove the bundled GreatPing skill from ${path}`,
      run: () => {
        uninstallSkill(host, path);
      },
    });
  }
  for (const id of ids) {
    const native = profileOf(id)?.native;
    if (native && !native.userSkill) continue;
    const path = skillDir(id);
    // A profile's native adapter may read an externally installed skill, but
    // it only removes copies this profile is recorded as having installed.
    if (
      native &&
      !assets.some(
        (asset) =>
          asset.kind === 'skill' && asset.path === path && installersOf(asset).includes(id),
      )
    )
      continue;
    if (planned.has(path)) continue;
    if (sharedSkillKept(id, ids)) {
      keepForOthers(path);
      continue;
    }
    planned.add(path);
    if (
      (skillInstalled(id) ||
        assets.some((asset) => asset.kind === 'skill' && asset.path === path)) &&
      !(
        managed &&
        (path === canonicalSkillPath() ||
          lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      )
    ) {
      let problem: string | undefined;
      try {
        checkSkillRemoval(id);
      } catch (error) {
        problem = error instanceof Error ? error.message : 'Cannot verify the skill.';
      }
      actions.push({
        ...(problem ? { problem } : {}),
        id: `skill:${path}`,
        label: `Remove the bundled GreatPing skill from ${path}`,
        run: () => {
          uninstallSkill(id);
        },
      });
    }
  }
  return actions;
}

/**
 * Codex and Gemini CLI read the same ~/.agents copy of the skill. Removing one
 * of them keeps it while the other still has GreatPing set up, or chose the
 * skill alone.
 */
export function sharedSkillKept(id: HostId, removing: HostId[]): boolean {
  return (
    HOST_IDS.some(
      (other) =>
        other !== id &&
        !removing.includes(other) &&
        skillDir(other) === skillDir(id) &&
        usesSkill(other),
    ) ||
    recordedProfileReads(skillDir(id), removing) ||
    otherInstallers(skillDir(id), removing).length > 0
  );
}

/**
 * Agents recorded as having installed the skill copy at `path` (several, for
 * a home they share) that are not being removed: it is theirs too, even
 * when they use nothing else of GreatPing.
 */
function otherInstallers(path: string, removing: HostId[]): HostId[] {
  const asset = ownedAssets().find((entry) => entry.kind === 'skill' && entry.path === path);
  const installers = installersOf(asset);
  return installers.filter((installer) => !removing.includes(installer));
}

/**
 * Hosts whose profile lives under a home an environment variable moves: the
 * three that have no profile of their own, and every profile that says where
 * its skill went when its home was elsewhere (`movedSkillDir`).
 */
const PROFILE_HOSTS: readonly HostId[] = [
  'gemini',
  'qwen',
  'copilot',
  ...PROFILE_HOST_IDS.filter((id) => PROFILES[id].movedSkillDir),
];

/** The skill copy a profile reads, from the path of its recorded hooks or MCP file. */
function profileSkillDir(host: HostId, kind: 'hooks' | 'mcp', path: string): string {
  const moved = profileOf(host)?.movedSkillDir;
  if (moved) return moved(kind, path);
  // Gemini: <home>/.gemini/settings.json, reading <home>/.agents.
  if (host === 'gemini') return join(dirname(dirname(path)), '.agents', 'skills', 'greatping');
  // Copilot: <COPILOT_HOME>/hooks/greatping.json or <COPILOT_HOME>/mcp-config.json.
  if (host === 'copilot' && kind === 'hooks')
    return join(dirname(dirname(path)), 'skills', 'greatping');
  // Qwen: <QWEN_HOME>/settings.json for both.
  return join(dirname(path), 'skills', 'greatping');
}

/**
 * Whether a Gemini CLI, Qwen Code or Copilot CLI profile GreatPing set up
 * under another home (GEMINI_CLI_HOME, QWEN_HOME, COPILOT_HOME), which the
 * current environment cannot see, still has its hooks or MCP tools and reads
 * the skill copy at `path`. A recorded file that can no longer be read (the
 * user added comments) still counts; one that shows GreatPing gone does not.
 * Profiles of hosts being removed are removed with them.
 */
function recordedProfileReads(path: string, removing: HostId[]): boolean {
  return ownedAssets().some((asset) => {
    const host = asset.host;
    if (
      !host ||
      !PROFILE_HOSTS.includes(host) ||
      removing.includes(host) ||
      (asset.kind !== 'hooks' && asset.kind !== 'mcp')
    )
      return false;
    if (profileSkillDir(host, asset.kind, asset.path) !== path) return false;
    return asset.kind === 'hooks'
      ? hasOwnHooks(host, asset.path)
      : managedMcpOwned(host, asset.path) || managedMcpProblem(host, asset.path) !== null;
  });
}

/**
 * A directly set-up agent that positively still has GreatPing (its hooks
 * found, its MCP entry, or the skill chosen alone). Settings that cannot be
 * read, such as Gemini's with comments, show nothing of GreatPing.
 */
function usesSkill(id: HostId): boolean {
  return !nativeHost(id) && (hasOwnHooks(id) || inspectMcp(id).registered || skillChosen(id));
}

/**
 * GreatPing's hooks are found in the host's settings, or GreatPing recorded
 * writing them there and the file can no longer be read (the user added
 * comments): that setup is still the user's, so it still counts.
 */
function hasOwnHooks(id: HostId, path?: string): boolean {
  const host = path ? { ...HOSTS[id], settingsPath: () => path } : HOSTS[id];
  const state = inspectHooks(host);
  if (state.invocation !== null) return true;
  const file = host.settingsPath();
  return (
    state.unreadable === true &&
    ownedAssets().some(
      (asset) => asset.kind === 'hooks' && asset.host === id && asset.path === file,
    )
  );
}

export async function executeRemoval(
  actions: RemovalAction[],
  options: { signal?: AbortSignal; onAction?: (label: string) => void } = {},
): Promise<RemovalOutcome[]> {
  const results: RemovalOutcome[] = [];
  for (const action of actions) {
    options.signal?.throwIfAborted();
    options.onAction?.(action.label);
    try {
      await action.run();
      options.signal?.throwIfAborted();
      results.push({ id: action.id, label: action.label, status: 'removed' });
    } catch (error) {
      options.signal?.throwIfAborted();
      results.push({
        id: action.id,
        label: action.label,
        status: 'failed',
        error: error instanceof Error ? error.message : 'Removal failed.',
      });
    }
  }
  return results;
}

/** Only unchanged, journaled backups; never restore over subsequent user edits. */
export function backupRemoval(): RemovalAction[] {
  return ownedAssets()
    .filter((asset) => asset.kind === 'backup' && existsSync(asset.path))
    .map((asset) => ({
      id: `backup:${asset.path}`,
      label: `Remove GreatPing’s backup ${asset.path}`,
      run: () => {
        if (fingerprint(asset.path) !== asset.fingerprint)
          throw new Error('The backup was modified; it was preserved.');
        rmSync(asset.path);
        forgetAsset('backup', asset.path);
      },
    }));
}

export { removeEmptyDirectory } from './empty-directory';

/** Whether a file's text mentions GreatPing; one that cannot be read might. */
function mayNameGreatping(path: string): boolean {
  try {
    return readFileSync(path, 'utf8').includes('greatping');
  } catch {
    return true;
  }
}

function tomlParses(text: string): boolean {
  try {
    parseToml(text);
    return true;
  } catch {
    return false;
  }
}

/** A settings file that may hold GreatPing's entry but cannot be parsed: the removal fails. */
function unreadable(id: string, label: string, path: string): RemovalAction {
  const problem = `${path} cannot be parsed, so GreatPing's entry in it cannot be checked.`;
  return {
    id,
    label,
    problem,
    run: () => {
      throw new Error(`${problem} Fix the file, then run the removal again.`);
    },
  };
}
