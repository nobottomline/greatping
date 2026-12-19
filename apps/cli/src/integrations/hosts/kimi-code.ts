import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { configDir } from '../../config';
import { spawnSync } from '../cross-spawn';
import {
  ENDED,
  FINISHED,
  type HookInput,
  type HookOptions,
  type HookStep,
  STOPPED,
} from '../events';
import type { Json } from '../json-file';
import { checkedVersion } from './qualified';
import { type HostProfile, skillBeside } from './types';

const QUESTION = 'AskUserQuestion';
const VERSION = '2.8.1';
const CLIENT = 'kimi_code_cli';
const events = [
  { event: 'SessionStart' },
  { event: 'SubagentStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PermissionRequest' },
  { event: 'PermissionResult' },
  { event: 'PreToolUse', matcher: '^AskUserQuestion$' },
  { event: 'PostToolUse', matcher: '^AskUserQuestion$' },
  { event: 'PostToolUseFailure', matcher: '^AskUserQuestion$' },
  { event: 'Stop' },
  { event: 'StopFailure' },
  { event: 'Interrupt' },
  { event: 'SessionEnd' },
];
const accepted = new Set([
  ...events.map(({ event }) => event),
  'UserPromptQueued',
  'TurnStarted',
  'SessionHeartbeat',
  'SubagentStop',
  'TaskStarted',
  'PreCompact',
  'PostCompact',
  'Notification',
]);

function kimiHome(): string {
  return process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
}

function safeConfig(text: string, host: string | null): void {
  // Kimi's config doctor parses only this explicit file. Check the candidate
  // with the actual installed schema before it can disable all the hooks.
  if (!host) throw new Error('Kimi Code CLI could not validate its hook settings.');
  const dir = mkdtempSync(join(tmpdir(), 'greatping-kimi-'));
  try {
    const path = join(dir, 'config.toml');
    writeFileSync(path, text, { mode: 0o600 });
    const result = spawnSync(host, ['doctor', 'config', path], {
      cwd: dir,
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status !== 0)
      throw new Error(
        'Kimi Code CLI refused the candidate config.toml. Check the existing file with kimi doctor.',
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function invalidHooks(entries: Json[]): string | null {
  for (const [index, entry] of entries.entries()) {
    if (
      typeof entry.event !== 'string' ||
      !accepted.has(entry.event) ||
      typeof entry.command !== 'string' ||
      !entry.command ||
      Object.keys(entry).some((key) => !['event', 'matcher', 'command', 'timeout'].includes(key)) ||
      ('matcher' in entry && typeof entry.matcher !== 'string') ||
      ('timeout' in entry &&
        (typeof entry.timeout !== 'number' ||
          !Number.isInteger(entry.timeout) ||
          entry.timeout < 1 ||
          entry.timeout > 600))
    )
      return `hook ${index + 1} is not valid for Kimi Code CLI ${VERSION}; Kimi would drop all hooks.`;
  }
  return null;
}

type KimiInput = HookInput & {
  client_type?: unknown;
  id?: unknown;
  source?: unknown;
  tool_call_id?: unknown;
  finish_reason?: unknown;
  /** Set locally by the awaited lifecycle hooks, not part of Kimi's payload. */
  safeTurn?: boolean;
  /** Set locally: approval dialogs of the session reported open and not yet answered. */
  openApprovals?: string[];
};

const forKimi = (input: KimiInput) =>
  input.client_type === CLIENT &&
  typeof input.session_id === 'string' &&
  input.session_id.length > 0;

function backgroundQuestion(input: KimiInput): boolean {
  return (
    input.tool_name === QUESTION &&
    !!input.tool_input &&
    typeof input.tool_input === 'object' &&
    'background' in input.tool_input &&
    input.tool_input.background === true
  );
}

/**
 * Kimi 2.8.1 omits agent_id from Stop and StopFailure and can stop while a
 * detached question is open. Only enable turn-end signals in a fresh
 * observed session, until either awaited event makes its Stops ambiguous.
 * Do not try to rearm on the racing SubagentStop/TaskStarted events.
 * A missing, expired or unreadable marker never authorizes a turn-end alert.
 */
export function observeKimi(input: KimiInput): KimiInput {
  if (!forKimi(input)) return input;
  const { hook_event_name: event } = input;
  const dir = join(configDir(), 'hook-state', 'kimi-code', 'simple');
  const key = createHash('sha256')
    .update(input.session_id ?? '')
    .digest('hex');
  const path = join(dir, key);
  if (event === 'SessionStart' && input.source === 'startup') {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path, '', { mode: 0o600 });
  } else if (
    event === 'SessionStart' ||
    event === 'SubagentStart' ||
    event === 'SessionEnd' ||
    (event === 'PreToolUse' && backgroundQuestion(input))
  ) {
    rmSync(path, { force: true });
  }
  const approvals = trackApprovals(input, join(dir, '..', 'approvals', key));
  if (event !== 'Stop' && event !== 'StopFailure' && event !== 'Interrupt') return approvals;
  // Ignore an untrusted field in the host's JSON. Only our marker establishes it.
  return { ...approvals, safeTurn: statSync(path, { throwIfNoEntry: false })?.isFile() === true };
}

/**
 * Kimi may omit PermissionResult when a turn is aborted, and a dialog is
 * modal: once the user interrupts or sends a message, none of the session's
 * approvals is still shown. Their ids are kept here (one empty file each,
 * named by a digest) from the request to the result, and handed to an
 * interrupt or a new message to close; background questions stay open. A
 * result that wins the race against its request leaves a stale file, whose
 * later closing finds nothing to close.
 */
function trackApprovals(input: KimiInput, dir: string): KimiInput {
  const event = input.hook_event_name;
  const id = typeof input.id === 'string' && input.id ? input.id : null;
  // Kimi does not wait for its approval hooks: an interrupt can be handled
  // before the request of the dialog it cancelled is recorded. An interrupt
  // dates itself (`.interrupted`), and a request whose hook started before
  // that time is already over and opens nothing.
  const stamp = join(dir, '.interrupted');
  const started = Date.now() - process.uptime() * 1000;
  try {
    if (id && (event === 'PermissionRequest' || event === 'PermissionResult')) {
      const file = join(dir, createHash('sha256').update(id).digest('hex'));
      if (event === 'PermissionRequest') {
        // Registered before the stamp is read: an interrupt that scans after
        // this finds the id and closes it; one that stamped before this read
        // is seen here, and the dialog opens nothing.
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, id, { mode: 0o600 });
        let interrupted = Number.NaN;
        try {
          interrupted = Number(readFileSync(stamp, 'utf8'));
        } catch {
          // Never interrupted.
        }
        if (Number.isFinite(interrupted) && interrupted > started) {
          rmSync(file, { force: true });
          return { ...input, hook_event_name: 'PermissionInterrupted' };
        }
      } else rmSync(file, { force: true });
      return input;
    }
    if (event !== 'Interrupt' && event !== 'UserPromptSubmit' && event !== 'SessionEnd')
      return input;
    if (event === 'Interrupt') {
      // Stamped before the scan, and whole: a request reads it or is scanned.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = `${stamp}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, String(Date.now()), { mode: 0o600 });
        renameSync(temporary, stamp);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    const open = readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isFile() || entry.name.startsWith('.')) return [];
      const path = join(dir, entry.name);
      // Another hook may remove an entry between the listing and the read
      // (its result, or a request that saw an interrupt): skip that one only.
      let value = '';
      try {
        value = readFileSync(path, 'utf8');
      } catch {
        return [];
      }
      rmSync(path, { force: true });
      return value ? [value] : [];
    });
    // The session is over: its folder (the interrupt stamp too) goes with it.
    if (event === 'SessionEnd') rmSync(dir, { recursive: true, force: true });
    return open.length ? { ...input, openApprovals: open } : input;
  } catch {
    // Missing or unreadable state closes nothing extra; the session's end still does.
    return input;
  }
}

const approvalsOf = (input: KimiInput): HookStep[] =>
  (input.openApprovals ?? []).map((id) => ({
    op: 'resolve',
    correlation: JSON.stringify(['approval', id]),
  }));

export function kimiSteps(input: KimiInput, options: HookOptions): HookStep[] {
  if (!forKimi(input)) return [];
  const permission =
    typeof input.id === 'string' && input.id ? JSON.stringify(['approval', input.id]) : null;
  const question =
    typeof input.tool_call_id === 'string' && input.tool_call_id
      ? JSON.stringify(['question', input.tool_call_id])
      : null;
  switch (input.hook_event_name) {
    case 'PermissionRequest':
      return permission ? [{ op: 'notify', correlation: permission, reason: 'permission' }] : [];
    case 'PermissionResult':
      // Per dialog id, on approval, dismissal or denial at the click.
      return permission ? [{ op: 'resolve', correlation: permission }] : [];
    case 'PreToolUse':
      return question && input.tool_name === QUESTION
        ? [{ op: 'notify', correlation: question, reason: 'question' }]
        : [];
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return question && input.tool_name === QUESTION
        ? [{ op: 'resolve', correlation: question }]
        : [];
    case 'Stop':
      return input.safeTurn &&
        options.finished &&
        !input.stop_hook_active &&
        input.finish_reason === 'completed'
        ? [{ op: 'notify', correlation: FINISHED, reason: 'finished' }]
        : [];
    case 'StopFailure':
      return input.safeTurn && options.finished
        ? [{ op: 'notify', correlation: STOPPED, reason: 'error' }]
        : [];
    case 'UserPromptSubmit':
      // A new user message does not necessarily dismiss a background question,
      // but no approval dialog is open while the user types.
      return [
        { op: 'resolve', correlation: FINISHED },
        { op: 'resolve', correlation: STOPPED },
        ...approvalsOf(input),
      ];
    case 'Interrupt':
      // Kimi may omit PermissionResult when it aborts the turn: the session's
      // approvals close by id. An interrupt of an ambiguous session cannot
      // close background questions; exit can.
      return input.safeTurn ? [ENDED] : approvalsOf(input);
    case 'SessionEnd':
      return [ENDED];
    default:
      return [];
  }
}

const activation = 'Start a new Kimi Code CLI session to load the hooks.';
export const kimiCode: HostProfile = {
  id: 'kimi-code',
  name: 'Kimi Code CLI',
  aliases: ['kimi'],
  alertHost: 'kimi-code',
  command: 'kimi',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(kimiHome(), 'config.toml'),
    activation,
    events,
    handler: () => {
      throw new Error('Kimi Code uses TOML hook tables.');
    },
    toml: {
      event: (entry) => String(entry.event),
      entry: ({ event, matcher }, command) => ({
        event,
        matcher: matcher ?? '',
        command,
        timeout: 10,
      }),
      validate: invalidHooks,
      validateEdit: safeConfig,
      versionProblem: (path) => checkedVersion(path, 'Kimi Code CLI', VERSION),
    },
  },
  steps: kimiSteps,
  prepare: observeKimi,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: true,
  signals: {
    permission: { event: 'PermissionRequest' },
    question: { event: 'PreToolUse' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  mcp: {
    path: () => join(kimiHome(), 'mcp.json'),
    entry: (command, args) => ({ command, args }),
  },
  mcpClient: (name) => name === 'kimi-code',
  skillDir: () => join(kimiHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation,
};
