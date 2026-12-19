import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  ENDED,
  EXITED,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
  STOPPED,
  USER_ENDED,
} from '../events';
import { shellCommand } from '../shell-command';
import { type HostProfile, shellHookGroup, skillBeside } from './types';

const QUESTION_TOOL = 'AskUserQuestion';
const QUESTION = 'question';
const closePrompts = { op: 'resolve-session', prompts: true } as const;
// PermissionRequest and PostToolUse use different input schemas and have no
// shared call id. Match by tool name, never by question or command content.
const permission = (tool: string) => JSON.stringify(['permission', tool]);

export function junieSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    case 'PreToolUse':
      // A denial/Esc fires nothing. The next tool means the old prompt is
      // over; open a new question only for Junie's own question tool.
      return input.tool_name === QUESTION_TOOL
        ? [closePrompts, { op: 'notify', correlation: QUESTION, reason: 'question' }]
        : [closePrompts];
    case 'PermissionRequest':
      return input.tool_name && input.tool_name !== QUESTION_TOOL
        ? [{ op: 'notify', correlation: permission(input.tool_name), reason: 'permission' }]
        : [];
    case 'PostToolUse':
      return input.tool_name
        ? [
            {
              op: 'resolve',
              correlation:
                input.tool_name === QUESTION_TOOL ? QUESTION : permission(input.tool_name),
            },
          ]
        : [];
    case 'Stop':
      return input.stop_hook_active ? [ENDED] : finishedSteps(options);
    case 'StopFailure':
      return options.finished
        ? [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }]
        : [ENDED];
    case 'UserPromptSubmit':
      // Cancelling a question or interrupting a turn has no event of its own.
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

const junieHome = () =>
  process.env.JUNIE_HOME ? resolve(process.env.JUNIE_HOME) : join(homedir(), '.junie');

/** JetBrains release 26.11.4 (build 4231.3); the old npm build has no hooks. */
export const junie: HostProfile = {
  id: 'junie',
  alertHost: 'junie',
  name: 'Junie CLI',
  aliases: [],
  command: 'junie',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(junieHome(), 'config.json'),
    schema: {
      group: shellHookGroup,
      events: [
        'SessionStart',
        'ModelResolve',
        'UserPromptSubmit',
        'PreToolUse',
        'PostToolUse',
        'Stop',
        'StopFailure',
        'PermissionRequest',
        'SessionEnd',
      ],
    },
    events: [
      { event: 'PermissionRequest', matcher: '.*' },
      { event: 'PreToolUse', matcher: '.*' },
      { event: 'PostToolUse', matcher: '.*' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop' },
      { event: 'StopFailure' },
      { event: 'SessionEnd' },
    ],
    handler: (launcher, args) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...args]),
    }),
    activation:
      'Start a new Junie CLI session using the JetBrains release (not the old npm build).',
  },
  steps: junieSteps,
  session: (input) => input.session_id,
  cwd: (input) => (typeof input.project_path === 'string' ? input.project_path : undefined),
  detached: true,
  // Junie silently approves on exit 0 and denies on exit 2. Exit 1 keeps
  // its native dialog, though Junie logs a hook warning.
  observerExit: { PermissionRequest: 1 },
  signals: {
    permission: { event: 'PermissionRequest' },
    question: { event: 'PreToolUse' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  mcp: {
    key: ['mcpServers'],
    path: () => join(junieHome(), 'mcp', 'mcp.json'),
    entry: (command, args) => ({ command, args }),
  },
  skillDir: () => join(junieHome(), 'skills', 'greatping'),
  // Hooks sit in <home>/config.json, the MCP file in <home>/mcp/mcp.json.
  movedSkillDir: (kind, recorded) => skillBeside(recorded, kind === 'mcp' ? 1 : 0),
  activation: 'start a new Junie CLI session using the JetBrains release',
};
