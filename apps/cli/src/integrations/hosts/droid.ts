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
  USER_ENDED,
} from '../events';
import { shellCommand } from '../shell-command';
import { type HostProfile, shellHookGroup, skillBeside } from './types';

const PERMISSION = 'permission';
const QUESTION = 'question';
const QUESTION_TOOL = 'AskUser';

export function droidSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    case 'Notification':
      switch (input.notification_type) {
        case 'permission_prompt':
          return [{ op: 'notify', correlation: PERMISSION, reason: 'permission' }];
        case 'elicitation_dialog':
          // This is Droid's own AskUser tool, not MCP elicitation.
          return [{ op: 'notify', correlation: QUESTION, reason: 'question' }];
        case 'idle_prompt':
          // Interrupt while streaming or waiting on the user: no Stop.
          return [{ op: 'resolve-session', prompts: true }];
        default:
          return [];
      }
    case 'PostToolUse':
      // No call id or approval-time event. Match by session and event order
      // when the approved tool finishes or the question is answered.
      return input.tool_name
        ? [
            {
              op: 'resolve',
              correlation: input.tool_name === QUESTION_TOOL ? QUESTION : PERMISSION,
            },
          ]
        : [];
    case 'Stop':
      // A denial or cancelled question ends the turn without PostToolUse.
      // Model errors look identical to successful Stops, so no error kind.
      return input.stop_hook_active ? [ENDED] : finishedSteps(options);
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

const droidHome = () =>
  process.env.FACTORY_HOME_OVERRIDE
    ? resolve(process.env.FACTORY_HOME_OVERRIDE)
    : join(homedir(), '.factory');

/** Factory Droid 1.25.0, qualified in exec and SDK modes. */
export const droid: HostProfile = {
  id: 'droid',
  alertHost: 'droid',
  name: 'Factory Droid',
  aliases: ['factory-droid'],
  command: 'droid',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(droidHome(), 'settings.json'),
    schema: {
      group: shellHookGroup,
      events: [
        'PreToolUse',
        'PostToolUse',
        'Notification',
        'UserPromptSubmit',
        'Stop',
        'SubagentStop',
        'PreCompact',
        'SessionStart',
        'SessionEnd',
      ],
    },
    events: [
      { event: 'Notification' },
      { event: 'PostToolUse', matcher: '.*' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop' },
      { event: 'SessionEnd' },
    ],
    handler: (launcher, args) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...args]),
    }),
    activation: 'Start a new Droid session to load the hooks.',
  },
  steps: droidSteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: true,
  omitFromHandoff: ['FACTORY_API_KEY'],
  signals: {
    permission: { event: 'Notification' },
    question: { event: 'Notification' },
    finished: { event: 'Stop', gate: 'finished' },
  },
  mcp: {
    key: ['mcpServers'],
    path: () => join(droidHome(), 'mcp.json'),
    entry: (command, args) => ({ type: 'stdio', command, args }),
  },
  skillDir: () => join(droidHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation: 'start a new Droid session',
};
