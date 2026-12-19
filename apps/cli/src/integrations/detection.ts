import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { eachCommandCandidate, findMacApp } from './executables';
import { fromProfiles, profileOf } from './hosts';
import { ownedAssets, ownershipPath } from './ownership';
import type { HostId } from './state';

const COMMAND: Record<HostId, string> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  qwen: 'qwen',
  copilot: 'copilot',
  antigravity: 'agy',
  opencode: 'opencode',
  pi: 'pi',
  cursor: 'cursor',
  ...(fromProfiles((profile) => profile.command) as Record<string, string>),
} as Record<HostId, string>;

// Cursor's IDE shell command is cursor, not the standalone cursor-agent.
// Claude Desktop's presence alone does not establish a Claude Code install.
const APPS: Partial<Record<HostId, string[]>> = {
  antigravity: ['Antigravity'],
  codex: ['Codex'],
  cursor: ['Cursor'],
  opencode: ['OpenCode'],
  ...fromProfiles((profile) => profile.apps && [...profile.apps]),
};

const inside = (path: string, parent: string) => {
  const part = relative(parent, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`);
};

export function hostCommand(id: HostId): string {
  return COMMAND[id];
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

let cachedOwned: { key: string; parents: string[] } | null = null;

function ownedParentDirs(): string[] {
  const journalPath = ownershipPath();
  const stat = statSync(journalPath, { bigint: true, throwIfNoEntry: false });
  const key = stat
    ? `${journalPath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    : `${journalPath}\0missing`;
  if (cachedOwned?.key === key) return cachedOwned.parents;
  // GreatPing's own files never prove a host, even through a link.
  let owned: string[] = [];
  try {
    owned = ownedAssets().map((asset) => asset.path);
  } catch {
    // Journal health is a separate diagnostic, not evidence about the host.
  }
  const parents = owned.flatMap((path) => [resolve(path), canonical(path)]);
  cachedOwned = { key, parents };
  return parents;
}

/** File-only probes: Dock/launchd and shell sessions need not have the same PATH. */
export function findHostCommand(id: HostId): string | null {
  const home = homedir();
  const dirs = [
    ...(id === 'claude' ? [join(home, '.claude/local')] : []),
    ...(id === 'opencode' ? [join(home, '.opencode/bin')] : []),
    ...(profileOf(id)?.commandDirs?.() ?? []),
  ];
  const names = [COMMAND[id], ...(profileOf(id)?.additionalCommands ?? [])];
  let ownedParents: string[] | undefined;
  let leftovers: string[] | undefined;
  for (const path of eachCommandCandidate(names, dirs)) {
    try {
      const target = realpathSync(path);
      ownedParents ??= ownedParentDirs();
      if (ownedParents.some((parent) => inside(path, parent) || inside(target, parent))) continue;
      // A runtime another product unpacked is not on PATH by itself. A command
      // that only links into it may be a real installation, so only a candidate
      // sitting there itself is skipped.
      leftovers ??=
        id === 'copilot'
          ? [
              join(home, 'Library', 'Caches', 'copilot', 'pkg'),
              join(process.env.COPILOT_HOME || join(home, '.copilot'), 'logs'),
              join(process.env.COPILOT_HOME || join(home, '.copilot'), 'ide'),
            ].map((dir) => resolve(dir))
          : [];
      if (leftovers.some((parent) => inside(resolve(path), parent))) continue;
      return path;
    } catch {
      // An executable can disappear between discovery and path resolution.
    }
  }
  return null;
}

export function findHostApp(id: HostId): string | null {
  return findMacApp(APPS[id] ?? []);
}

export type Detection = { level: 'installed' | 'traces'; path: string } | { level: 'none' };

export function detectHost(id: HostId, traces: () => string | undefined): Detection {
  const installed = findHostCommand(id) ?? findHostApp(id);
  if (installed) return { level: 'installed', path: installed };
  const path = traces();
  return path ? { level: 'traces', path } : { level: 'none' };
}
