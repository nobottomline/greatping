import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { configDir } from '../../config';
import {
  ENDED,
  EXITED,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
  STOPPED,
} from '../events';
import type { Json } from '../json-file';
import { checkedVersion } from './qualified';
import { type HostProfile, skillBeside } from './types';

const VERSION = '3.2.0';
const QUESTION = 'ui.ask_user_question';
const EVENTS = [
  'session_start',
  'notification',
  'pre_tool',
  'post_tool',
  'pre_agent',
  'session_end',
];
const KNOWN = new Set([...EVENTS, 'pre_llm', 'post_llm', 'post_agent']);

type VibeInput = HookInput & {
  parent_session_id?: unknown;
  tool_call_id?: unknown;
  /** Local observations made in the original, awaited hook. */
  ignored?: boolean;
  activeTool?: boolean;
  safeToolClose?: boolean;
};
const hasSession = (input: VibeInput) =>
  typeof input.session_id === 'string' && input.session_id.length > 0;
const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const tool = (input: VibeInput) =>
  typeof input.tool_name === 'string' && input.tool_name ? input.tool_name : null;

function vibeHome(): string {
  const home = process.env.VIBE_HOME;
  if (!home) return join(homedir(), '.vibe');
  return resolve(/^~(?:[/\\]|$)/.test(home) ? join(homedir(), home.slice(1)) : home);
}

/**
 * Notifications lack call ids, and calls within one turn can run in parallel.
 * Use the qualified tool name, but do not close its dialog on the end of a
 * different call of the same tool. The awaited pre/post hooks maintain the
 * set of calls locally; the last end, or a turn/session end, closes the alert.
 */
export function observeVibe(input: VibeInput): VibeInput {
  if (!hasSession(input)) return input;
  const event = input.hook_event_name;
  const session = input.session_id ?? '';
  const root = join(configDir(), 'hook-state', 'vibe');
  const roots = join(root, 'roots');
  const marker = join(roots, digest(session));
  if (event === 'session_start') {
    // Vibe only runs session_start for standalone sessions, including a
    // main session created by /fork that also carries parent_session_id.
    mkdirSync(roots, { recursive: true, mode: 0o700 });
    writeFileSync(marker, '', { mode: 0o600 });
    return input;
  }
  const notifications = event === 'notification';
  const isTool = event === 'pre_tool' || event === 'post_tool';
  const childPrompt =
    notifications &&
    (input.notification_type === 'approval_requested' ||
      input.notification_type === 'question_asked');
  const parent = typeof input.parent_session_id === 'string' && input.parent_session_id;
  const child = parent && !existsSync(marker);
  if (child && !isTool && !childPrompt) return { ...input, ignored: true };

  // Subagent tool calls and prompt notifications belong to the parent session.
  const owner = child ? parent : session;
  const scope = `${digest(owner)}.`;
  const dir = join(root, 'calls');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (event === 'pre_agent' || event === 'session_end') {
    for (const entry of readdirSync(dir))
      if (entry.startsWith(scope)) rmSync(join(dir, entry), { force: true });
    if (event === 'session_end') rmSync(marker, { force: true });
    return input;
  }

  const name = input.notification_type === 'question_asked' ? QUESTION : tool(input);
  if (!name) return { ...input, activeTool: false, safeToolClose: false };
  const prefix = `${scope}${digest(name)}.`;
  const active = () => readdirSync(dir).some((entry) => entry.startsWith(prefix));
  if (notifications) {
    // Vibe may start this background process after the tool has already
    // returned (in particular for headless denials). Do not reopen it.
    return { ...input, session_id: owner, activeTool: active() };
  }
  if (typeof input.tool_call_id !== 'string' || !input.tool_call_id)
    return { ...input, safeToolClose: false };
  const path = join(dir, prefix + digest(JSON.stringify([session, input.tool_call_id])));
  if (event === 'pre_tool') {
    writeFileSync(path, '', { mode: 0o600 });
    return input;
  }
  rmSync(path, { force: true });
  return { ...input, session_id: owner, safeToolClose: !active() };
}

export function vibeSteps(input: VibeInput, options: HookOptions): HookStep[] {
  if (!hasSession(input) || input.ignored) return [];
  const name = tool(input);
  const correlation = (name: string) => JSON.stringify(['vibe-tool', name]);
  switch (input.hook_event_name) {
    case 'notification':
      switch (input.notification_type) {
        case 'approval_requested':
          return input.activeTool && name && name !== QUESTION
            ? [{ op: 'notify', correlation: correlation(name), reason: 'permission' }]
            : [];
        case 'question_asked':
          return input.activeTool
            ? [{ op: 'notify', correlation: correlation(QUESTION), reason: 'question' }]
            : [];
        case 'turn_completed':
          return finishedSteps(options);
        case 'turn_failed':
          return options.finished
            ? [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }]
            : [ENDED];
        default:
          return [];
      }
    case 'post_tool':
      // 3.2.0 calls this on denial/Esc too. Approval has no event until
      // the tool ends. A native interrupt can be silent until the next turn.
      return name && input.safeToolClose && ['success', 'failure'].includes(input.tool_status ?? '')
        ? [{ op: 'resolve', correlation: correlation(name) }]
        : [];
    case 'pre_agent':
      return [{ op: 'resolve-session' }];
    case 'session_end':
      return [input.reason === 'clear' ? ENDED : EXITED];
    default:
      return [];
  }
}

function invalidHooks(entries: Json[]): string | null {
  const names = new Set();
  for (const [index, entry] of entries.entries()) {
    if (
      typeof entry.name !== 'string' ||
      !entry.name ||
      names.has(entry.name) ||
      typeof entry.type !== 'string' ||
      !KNOWN.has(entry.type) ||
      typeof entry.command !== 'string' ||
      !entry.command.trim() ||
      ('match' in entry && typeof entry.match !== 'string') ||
      ('timeout' in entry &&
        (typeof entry.timeout !== 'number' ||
          !Number.isFinite(entry.timeout) ||
          entry.timeout <= 0)) ||
      ('strict' in entry && typeof entry.strict !== 'boolean')
    )
      return `hook ${index + 1} is invalid or repeats a name in Mistral Vibe ${VERSION}.`;
    names.add(entry.name);
  }
  return null;
}

const activation = 'Start a new Mistral Vibe session to load the hooks.';
export const vibe: HostProfile = {
  id: 'vibe',
  name: 'Mistral Vibe',
  aliases: ['mistral-vibe'],
  alertHost: 'vibe',
  command: 'vibe',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(vibeHome(), 'hooks.toml'),
    activation,
    events: EVENTS.map((event) => ({ event })),
    handler: () => {
      throw new Error('Mistral Vibe uses TOML hook tables.');
    },
    toml: {
      event: (entry) => String(entry.type),
      entry: ({ event }, command) => ({
        name: `greatping-${event}`,
        type: event,
        command,
        timeout: 10,
      }),
      validate: invalidHooks,
      versionProblem: (path) =>
        checkedVersion(path, 'Mistral Vibe', VERSION, {
          ...process.env,
          VIBE_TEST_DISABLE_KEYRING: '1',
          PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
        }),
    },
  },
  steps: vibeSteps,
  prepare: observeVibe,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: true,
  signals: {
    permission: { event: 'notification' },
    question: { event: 'notification' },
    finished: { event: 'notification', gate: 'finished' },
    error: { event: 'notification', gate: 'finished' },
  },
  mcp: {
    format: 'toml-array',
    path: () => join(vibeHome(), 'config.toml'),
    key: 'mcp_servers',
    name: (value) =>
      value
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .replace(/^[_-]+|[_-]+$/g, '')
        .slice(0, 256),
    entry: (command, args) => ({
      name: 'greatping',
      transport: 'stdio',
      command: [command],
      args,
      env: { GREATPING_MCP_HOST: 'vibe' },
    }),
  },
  skillDir: () => join(vibeHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation,
};
