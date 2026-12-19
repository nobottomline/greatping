import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexHome, geminiDir } from './mcp';
import { nativeHome } from './native-adapters';
import { fingerprint, forgetAsset, ownedAssets, recordAsset } from './ownership';

// Pin the manager used by setup and removal; hooks never download a runner.
export const SKILLS_RUNNER = 'skills@1.7.0';

/**
 * Runs the pinned skills manager through npx from a fresh empty directory.
 * npx prefers a package of the same name and version installed in the local
 * project (found by walking up from the working directory), reads that
 * project's .npmrc, and on Windows cmd.exe looks for npx.cmd in the working
 * directory first. The directory's own package.json ends npm's walk there.
 */
export function spawnSkillsManager(args: string[], options: SpawnOptions): ChildProcess {
  const cwd = mkdtempSync(join(tmpdir(), 'greatping-skills-'));
  const cleanup = () => rmSync(cwd, { recursive: true, force: true });
  try {
    writeFileSync(join(cwd, 'package.json'), '{"private":true}\n');
    const child = spawn('npx', ['--yes', SKILLS_RUNNER, ...args], {
      ...options,
      cwd,
      // The arguments are fixed; Windows runs npx.cmd.
      shell: process.platform === 'win32',
    });
    child.once('close', cleanup);
    child.once('error', cleanup);
    return child;
  } catch (error) {
    cleanup();
    throw error;
  }
}

export const skillsLockPath = () =>
  process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, 'skills', '.skill-lock.json')
    : join(homedir(), '.agents', '.skill-lock.json');
export const canonicalSkillPath = () => join(homedir(), '.agents', 'skills', 'greatping');

export function managedSkillInstalled(): boolean {
  if (!existsSync(skillsLockPath())) return false;
  let lock: { skills?: { greatping?: { source?: unknown } } } | null;
  try {
    lock = JSON.parse(readFileSync(skillsLockPath(), 'utf8'));
  } catch {
    // Never the parser's message: it quotes the file.
    throw new Error(`${skillsLockPath()} cannot be read.`);
  }
  return lock?.skills?.greatping?.source === 'nobottomline/greatping';
}
export function recordManagedSkill(): void {
  if (managedSkillInstalled())
    recordAsset({
      kind: 'skills',
      path: skillsLockPath(),
      ...(existsSync(canonicalSkillPath())
        ? { fingerprint: fingerprint(canonicalSkillPath()) }
        : {}),
    });
}
export function checkManagedSkill(): void {
  if (!managedSkillInstalled())
    throw new Error(
      'The skills manager no longer identifies this skill as nobottomline/greatping.',
    );
  const asset = ownedAssets().find(
    (asset) => asset.kind === 'skills' && asset.path === skillsLockPath(),
  );
  if (
    asset?.fingerprint &&
    existsSync(canonicalSkillPath()) &&
    fingerprint(canonicalSkillPath()) !== asset.fingerprint
  )
    throw new Error(
      `The managed skill was changed: ${canonicalSkillPath()}. Review it before removal.`,
    );
}
/** Agent names of the skills manager (`npx skills --agent`). */
export type SkillsAgent =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'qwen-code'
  | 'github-copilot'
  | 'opencode'
  | 'pi'
  | 'cursor';

/**
 * The agents GreatPing may remove the manager's copy for: the ones it sets
 * up. Every call names them, because without `--agent` skills 1.7.0 removes
 * the skill's folder of every agent it knows, folders GreatPing never
 * installed (Antigravity's `~/.gemini/antigravity/skills` among them).
 */
export const MANAGED_AGENTS: readonly SkillsAgent[] = [
  'claude-code',
  'codex',
  'gemini-cli',
  'qwen-code',
  'github-copilot',
  'opencode',
  'pi',
  'cursor',
];

/**
 * Removes the manager's copy for these agents. The manager keeps the shared
 * copy and its lock entry while an agent outside the list still has one:
 * that copy is not GreatPing's to remove.
 */
export async function removeManagedSkill(
  agents: readonly SkillsAgent[] = MANAGED_AGENTS,
): Promise<void> {
  checkManagedSkill();
  if (agents.length === 0) return;
  const args = ['remove', 'greatping', '--global', '--yes', '--agent', ...agents];
  await new Promise<void>((resolve, reject) => {
    const child = spawnSkillsManager(args, {
      stdio: ['ignore', process.stderr, process.stderr],
      env: { ...process.env, DISABLE_TELEMETRY: '1' },
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Skill removal timed out.'));
    }, 120000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`skills remove failed (${code ?? 'interrupted'}).`));
    });
  });
  // Managers may warn about failed link removal yet exit successfully. Check
  // native paths too, including dangling links that existsSync cannot see.
  const nativePaths = {
    'claude-code': join(
      process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
      'skills',
      'greatping',
    ),
    codex: join(codexHome(), 'skills', 'greatping'),
    'gemini-cli': join(geminiDir(), 'skills', 'greatping'),
    // As the skills manager places them: under the home directory, whatever QWEN_HOME says.
    'qwen-code': join(homedir(), '.qwen', 'skills', 'greatping'),
    'github-copilot': join(homedir(), '.copilot', 'skills', 'greatping'),
    opencode: join(nativeHome('opencode'), 'skills', 'greatping'),
    pi: join(nativeHome('pi'), 'skills', 'greatping'),
    cursor: join(nativeHome('cursor'), 'skills', 'greatping'),
  };
  const checked = agents.map((agent) => nativePaths[agent]);
  for (const path of checked) {
    let remains = false;
    try {
      lstatSync(path);
      remains = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (remains) throw new Error(`The skills manager left an agent skill entry: ${path}.`);
  }
  if (!managedSkillInstalled()) forgetAsset('skills', skillsLockPath());
}
