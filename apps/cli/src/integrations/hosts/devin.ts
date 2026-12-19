import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import process from 'node:process';
import {
  ENDED,
  EXITED,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
  toolCorrelation,
  USER_ENDED,
} from '../events';
import { isGroupedHook } from '../hook-shape';
import { silentShellCommand } from '../shell-command';
import { type HostProfile, skillBeside } from './types';

const QUESTION_TOOL = 'ask_user_question';

// An unknown event invalidates the entire user hooks setting in 3000.16.11.
const DEVIN_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'Stop',
  'PostCompaction',
  'ContextInput',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'PermissionRequest',
  'Notification',
  'SubagentStop',
] as const;

function validHandler(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const handler = value as Record<string, unknown>;
  if (handler.type !== 'command' && handler.type !== 'prompt') return false;
  // These optional fields are deserialized before any Devin hook runs. One
  // malformed field disables the entire hooks setting, not just its handler.
  const optional = (key: string, kind: 'string' | 'boolean') =>
    handler[key] == null || typeof handler[key] === kind;
  const { timeout } = handler;
  return (
    ['command', 'prompt', 'shell', 'working_directory'].every((key) => optional(key, 'string')) &&
    ['show_output', 'blocking', 'fail_closed'].every((key) => optional(key, 'boolean')) &&
    (timeout == null ||
      (typeof timeout === 'number' &&
        Number.isInteger(timeout) &&
        timeout >= 0 &&
        timeout < 2 ** 64))
  );
}

function fallbackCall(input: HookInput): string {
  const toolInput = input.tool_input;
  if (input.tool_name === 'exec' && toolInput && typeof toolInput === 'object') {
    // The exec runner adds defaults such as login:true before PostToolUse.
    // PermissionRequest may only have the command, and may omit the call id.
    const { command } = toolInput as { command?: unknown };
    if (typeof command === 'string')
      return JSON.stringify(['exec', input.prompt_id ?? null, command]);
  }
  return toolCorrelation(input);
}

const callId = (input: HookInput) =>
  typeof input.tool_use_id === 'string' && input.tool_use_id
    ? JSON.stringify(['call', input.tool_use_id])
    : undefined;

export function devinSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  const question = input.tool_name === QUESTION_TOOL;
  switch (input.hook_event_name) {
    case 'PreToolUse':
      return question
        ? [{ op: 'notify', correlation: callId(input) ?? fallbackCall(input), reason: 'question' }]
        : [];
    case 'PermissionRequest':
      return input.tool_name && !question
        ? [
            {
              op: 'notify',
              correlation: callId(input) ?? fallbackCall(input),
              reason: 'permission',
            },
          ]
        : [];
    case 'PostToolUse': {
      if (!input.tool_name) return [];
      const id = callId(input);
      return [
        ...(id ? [{ op: 'resolve' as const, correlation: id }] : []),
        { op: 'resolve', correlation: fallbackCall(input) },
      ];
    }
    case 'UserPromptSubmit':
      // No dedicated user-denial, failed-turn or cancel hook. If a call never
      // reaches PostToolUse, the next prompt, Stop or session unload closes it.
      return [{ op: 'resolve-session' }];
    case 'Stop':
      return input.stop_hook_active
        ? [ENDED]
        : finishedSteps(options, input.prompt_id ? `:${input.prompt_id}` : '');
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

function devinHome(): string {
  if (process.platform === 'win32')
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'devin');
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config'), 'devin');
}

export const devin: HostProfile = {
  id: 'devin',
  alertHost: 'devin',
  name: 'Devin',
  aliases: ['devin-cli'],
  command: 'devin',
  apps: ['Devin'],
  gui: true,
  traces: () => (existsSync(devinHome()) ? devinHome() : undefined),
  hooks: {
    jsonc: true,
    settingsPath: () => join(devinHome(), 'config.json'),
    schema: {
      events: DEVIN_EVENTS,
      group: (group) => isGroupedHook(group) && group.hooks.every(validHandler),
    },
    events: [
      { event: 'SessionStart' },
      { event: 'PreToolUse', matcher: '^ask_user_question$' },
      { event: 'PermissionRequest' },
      { event: 'PostToolUse' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop' },
      { event: 'SessionEnd' },
    ],
    // Devin's shell-only synchronous hooks ignore async and skip args.
    silentShell: true,
    handler: (launcher, hookArgs) => ({
      type: 'command',
      command: silentShellCommand([launcher.command, ...launcher.args, ...hookArgs]),
      timeout: 5,
    }),
    activation: 'Start a new Devin CLI or Devin Local session in a trusted folder.',
  },
  steps: devinSteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd || process.env.DEVIN_PROJECT_DIR || process.cwd(),
  detached: true,
  signals: {
    permission: { event: 'PermissionRequest' },
    question: { event: 'PreToolUse' },
    finished: { event: 'Stop', gate: 'finished' },
  },
  mcp: {
    path: () => join(devinHome(), 'mcp_config.json'),
    entry: (command, args) => ({ command, args }),
    jsonc: true,
    key: ['mcpServers'],
  },
  mcpClient: (name) => /\bdevin\b/i.test(name),
  skillDir: () => join(devinHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation: 'start a new Devin session (restart the Devin CLI daemon if it has cached settings)',
  // Devin imports Claude settings by default, but skips GreatPing's current
  // exec-form handlers. A shell-form import gets the same payload as our own
  // hooks, and this variable is not passed to Devin's exec tool.
  marker: { handlers: ['claude'], matches: (env) => Boolean(env.DEVIN_PROJECT_DIR) },
  reads: ['claude'],
};
