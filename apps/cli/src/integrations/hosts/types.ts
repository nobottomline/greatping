import { dirname, join } from 'node:path';
import type { Env } from '../attribution';
import type { Signals } from '../coverage';
import type { HookInput, HookOptions, HookStep } from '../events';
import type { HostHooks } from '../host-hooks';
import type { HookGroup } from '../json-file';
import type { McpConfig } from '../mcp';
import type { ProfileHostId } from './ids';

export interface NativeProfile {
  /** The release is pinned to the package manifest's corresponding engines entry. */
  engine: string;
  /**
   * `exact` (a preview whose host promises breaking changes): only the
   * manifest's release. `major`: that release or a later release of the same
   * major version (the adapter checks the same at load).
   */
  versions: 'exact' | 'major';
  /** Require this npm distribution and its known bin, not another executable of the same name. */
  npm?: { name: string; entry: string };
  /** Register an owned file; neither driver edits the host's settings. */
  registration:
    | { kind: 'module'; path(): string }
    | { kind: 'overlay'; file: string; pluginId: string; launch: readonly string[] };
  /** Events the normalized adapter sends to the CLI, including closing events. */
  events: readonly string[];
  /** Explicit native setup only, never selected by detected-host setup. */
  optIn?: true;
  /** The adapter exposes the bundled skill and MCP tools to its host. */
  bundledTools?: true;
  /** The host requires the canonical skill in its own trusted user directory. */
  userSkill?: true;
}

/**
 * Everything GreatPing knows about one host added through the registry, read
 * by each part of the CLI instead of a table entry of its own: setup and
 * removal, detection, the hook handler, coverage, MCP and the skill, doctor
 * and attribution. Facts come from a real install (docs/research).
 */
interface HostMetadata {
  id: ProfileHostId;
  /** The protocol id its alerts and messages name (`hostIdSchema`). */
  alertHost: string;
  name: string;
  /** Other names `greatping setup` accepts. */
  aliases: readonly string[];
  /** The command that proves the host is installed. */
  command: string;
  /** Its hooks and MCP server may be started by a desktop app outside a terminal. */
  gui?: true;
  /** Other executable names that also prove this host is installed. */
  additionalCommands?: readonly string[];
  /** macOS app names that prove it too. */
  apps?: readonly string[];
  /** Folders outside PATH where its command may live. */
  commandDirs?: () => string[];
  /** A folder that shows the host was used here, without proving it is installed. */
  traces: () => string | undefined;
  /** What one of its events means (events.ts helpers). */
  steps(input: HookInput, options: HookOptions): HookStep[];
  /** Observe awaited lifecycle events before handoff when the host omits scope from later events. */
  prepare?(input: HookInput): HookInput;
  /** The chat session an event belongs to. */
  session(input: HookInput): string | undefined;
  /** The session's folder, for the project label. */
  cwd?(input: HookInput): string | undefined;
  /** The host's own time of an event, if its payloads carry one (ms). */
  time?(input: HookInput): number | undefined;
  /**
   * The host waits for its hooks: the handler hands each event to a detached
   * copy of itself and returns at once (runner.ts).
   */
  detached: boolean;
  /** Host-injected credentials the detached copy must never inherit. */
  omitFromHandoff?: readonly string[];
  /**
   * Events for which success would make a decision. Both the command and
   * the hook process must return 1 (no decision), even when reporting fails.
   */
  observerExit?: Readonly<Record<string, 1>>;
  /** What each kind of alert opens on, for coverage reports. */
  signals: Signals;
  /** Where GreatPing registers its user-level MCP server, when supported. */
  mcp?: McpConfig;
  /** Whether an MCP client's self-reported name is this host. */
  mcpClient?(name: string): boolean;
  /** Shown by doctor until one of its hooks has run. */
  activation: string;
  /**
   * Marks this host's runs when it runs another host's hooks (attribution.ts):
   * only a variable the host sets for its hooks, never for its agent's
   * commands.
   */
  marker?: { handlers: readonly string[]; matches(env: Env, input: HookInput): boolean };
  /**
   * Handlers whose hooks this host runs with its own payloads, which its
   * `steps` read as its own events: an event attributed to it moves here.
   * Others are dropped (attribution.ts).
   */
  reads?: readonly string[];
  /**
   * The home of this host an environment variable moves (JUNIE_HOME,
   * KIMI_CODE_HOME, …). Setup under another value left its skill beside the
   * settings or MCP file GreatPing recorded there, which the current
   * environment cannot see: from that recorded path, the folder of the skill.
   * Removal reads it to take the copy of a profile it no longer sees.
   */
  movedSkillDir?(kind: 'hooks' | 'mcp', recorded: string): string;
}

export type HostProfile = HostMetadata &
  (
    | {
        native?: never;
        /** How its hooks are written: the shared installer reads this. */
        hooks: Omit<HostHooks, 'id' | 'name' | 'detect' | 'native'>;
        /** Where the host reads user-level skills. */
        skillDir(): string;
      }
    | {
        /** Uses the in-process native driver and the ordered hook batch protocol. */
        native: NativeProfile;
        hooks?: never;
        /** User-level skill location, if supported separately from the adapter. */
        skillDir?(): string;
      }
  );

/** A skill folder beside a recorded file, `levels` folders above it (0: in the same folder). */
export const skillBeside = (recorded: string, levels = 0): string => {
  let home = dirname(recorded);
  for (let level = 0; level < levels; level++) home = dirname(home);
  return join(home, 'skills', 'greatping');
};

/** Validates a grouped shell hook without dropping host-specific fields. */
export function shellHookGroup(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { matcher, hooks } = value as Partial<HookGroup>;
  return (
    (matcher === undefined || typeof matcher === 'string') &&
    Array.isArray(hooks) &&
    hooks.every((hook) => hook?.type === 'command' && typeof hook.command === 'string')
  );
}
