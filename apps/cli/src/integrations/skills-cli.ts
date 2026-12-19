import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { configDir, confirmConfigLock, loadConfig, withConfigLock } from '../config';
import { reportMachineWithProgress } from '../report';
import { command, confirm, interactive, muted, print, ui } from '../ui';
import { HOSTS } from './host-hooks';
import { profileOf } from './hosts';
import { PROFILE_HOST_IDS } from './hosts/ids';
import { recordManagedSkill, SKILLS_RUNNER, spawnSkillsManager } from './managed-skills';
import { inspectPlugin } from './plugins';
import {
  bundledSkill,
  installSkill,
  type SkillState,
  skillDir,
  skillState,
  skillUserRecorded,
} from './skill';
import { type HostId, writeAtomic } from './state';

export const SKILLS_ADD = `npx skills add nobottomline/greatping --skill greatping --global`;
const SKILLS_UPDATE = 'npx skills update greatping --global';
/** A path under the home directory as `~/…`; `/Users/ab` is not under `/Users/a`. */
export const home = (path: string) => {
  const root = homedir();
  if (!root || root === sep) return path;
  if (path === root) return '~';
  return path.startsWith(`${root}${sep}`) ? `~${path.slice(root.length)}` : path;
};

/** Every path under the home directory in `text`, shortened to `~/…` for display. */
export const shortPaths = (text: string) => {
  const root = homedir();
  if (!root || root === sep) return text;
  return text.split(`${root}${sep}`).join(`~${sep}`);
};

// Declining the skill for a host is remembered next to the alert choices, so
// a later setup does not offer it preselected again.
const optionsFile = () => join(configDir(), 'setup-options.json');
/** The choices setup remembers per agent (setup-options.json). */
export function savedOptions(): Record<string, unknown> {
  try {
    const saved = JSON.parse(readFileSync(optionsFile(), 'utf8'));
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}
/**
 * Changes the remembered choices under the settings lock and replaces the
 * file in one step, so a reader never sees half of it. `change` returns
 * whether it changed anything.
 */
export function updateSavedOptions(change: (saved: Record<string, unknown>) => boolean): void {
  withConfigLock(
    () => {
      const saved = savedOptions();
      if (!change(saved)) return;
      confirmConfigLock();
      writeAtomic(optionsFile(), `${JSON.stringify(saved, null, 2)}\n`);
    },
    5000,
    'Local setup choices are busy. Retry the command.',
  );
}
function entry(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function skillDeclined(id: HostId): boolean {
  return entry(savedOptions()[id]).skill === false;
}
/** Agents whose setup was removed start over: no remembered skill choice. */
export function forgetSkillChoices(ids: HostId[]): void {
  if (!ids.some((id) => 'skill' in entry(savedOptions()[id]))) return;
  updateSavedOptions((saved) => {
    let changed = false;
    for (const id of ids) {
      const current = entry(saved[id]);
      if (!('skill' in current)) continue;
      const { skill: _skill, ...rest } = current;
      saved[id] = rest;
      changed = true;
    }
    return changed;
  });
}
/** Whether setup installed the skill for this agent at the user's choice. */
export function skillChosen(id: HostId): boolean {
  return entry(savedOptions()[id]).skill === true;
}
export function rememberSkillChoices(choices: Map<HostId, boolean>): void {
  if (!choices.size) return;
  updateSavedOptions((saved) => {
    for (const [id, skill] of choices) saved[id] = { ...entry(saved[id]), skill };
    return true;
  });
}

/** Why a host's skill is not offered for installation, or null when it is. */
export function keptAsIs(id: HostId, state: SkillState): string | null {
  const name = HOSTS[id].name;
  switch (state) {
    case 'managed':
      return `${name}: installed with npx skills ${muted(`— update with ${command(SKILLS_UPDATE)}`)}`;
    case 'modified':
      return `${name}: the skill at ${home(skillDir(id))} was edited; it is kept as is`;
    case 'external':
      return `${name}: a GreatPing skill installed another way is kept as is`;
    case 'foreign':
      return `${name}: another skill occupies ${home(skillDir(id))}`;
    default:
      return null;
  }
}

/** Hand agent selection and installation to the upstream skills CLI. */
export async function runSkillsInstaller(): Promise<number> {
  const args = ['add', 'nobottomline/greatping', '--skill', 'greatping', '--global'];
  ui.next(command(`npx ${SKILLS_RUNNER} ${args.join(' ')}`));
  print();
  // --yes approves fetching the npm runner; skills keeps its own prompts.
  const code = await new Promise<number>((resolve) => {
    const child = spawnSkillsManager(args, {
      stdio: ['inherit', process.stderr, process.stderr],
    });
    const forwardInt = () => child.kill('SIGINT');
    const forwardTerm = () => child.kill('SIGTERM');
    const cleanup = () => {
      process.off('SIGINT', forwardInt);
      process.off('SIGTERM', forwardTerm);
    };
    process.on('SIGINT', forwardInt);
    process.on('SIGTERM', forwardTerm);
    child.once('error', (error) => {
      cleanup();
      ui.error('Could not start npx skills.', error.message);
      resolve(1);
    });
    child.once('exit', (status, signal) => {
      cleanup();
      resolve(status ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1));
    });
  });
  if (code !== 0) {
    ui.warn('The skills installer did not complete. Your alert settings are saved.');
    ui.next(`Try again with ${command(SKILLS_ADD)}.`);
  }
  // Reconcile even after a partial install or cancellation.
  recordManagedSkill();
  return code;
}

/** Directly set-up hosts whose bundled skill is older than this CLI's. */
function outdatedSkills(): HostId[] {
  const content = bundledSkill();
  const paths = new Set<string>();
  // Codex and Gemini CLI share one copy; it is offered once.
  return (
    ['claude', 'codex', 'gemini', 'qwen', 'copilot', 'antigravity', ...PROFILE_HOST_IDS] as const
  ).filter((id) => {
    if (profileOf(id)?.native) return false;
    if (paths.has(skillDir(id))) return false;
    const outdated =
      inspectPlugin(id).status === 'absent' &&
      skillUserRecorded(id) &&
      skillState(id, content) === 'outdated';
    if (outdated) paths.add(skillDir(id));
    return outdated;
  });
}

/** After an update of this CLI: offer the matching skill, like setup would. */
export async function offerSkillUpdate(): Promise<number> {
  let hosts: HostId[];
  try {
    hosts = outdatedSkills();
  } catch {
    return 0;
  }
  if (!hosts.length) return 0;
  const names = hosts.map((id) => HOSTS[id].name).join(' and ');
  if (!interactive) {
    ui.next(
      `The GreatPing skill for ${names} is out of date: ${command('greatping doctor --fix')}`,
    );
    return 0;
  }
  if (!(await confirm(`The GreatPing skill for ${names} is out of date. Update it?`, true)))
    return Number(process.exitCode ?? 0);
  let failed = false;
  for (const id of hosts) {
    try {
      installSkill(id);
      ui.success(`Skill updated for ${HOSTS[id].name}`);
    } catch (error) {
      failed = true;
      ui.error(
        `Skill for ${HOSTS[id].name}`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  await reportMachineWithProgress(loadConfig());
  return failed ? 1 : 0;
}
