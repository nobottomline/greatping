import { existsSync } from 'node:fs';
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
import { eachCommandCandidate, findMacApp } from '../executables';
import { isGroupedHook } from '../hook-shape';
import { type HostProfile, skillBeside } from './types';

const QUESTION_TOOL = 'AskUserQuestion';
const call = (id: string) => JSON.stringify(['call', id]);
const isId = (id: unknown): id is string => typeof id === 'string' && id.length > 0;

/** Form elicitations may not have an id. The server and mode are still present. */
function elicitation(server: unknown, mode: unknown, id: unknown): string | undefined {
  return isId(server) && (mode === 'form' || mode === 'url')
    ? JSON.stringify(['elicitation', server, mode, isId(id) ? id : null])
    : undefined;
}

export function qoderSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    case 'Notification': {
      const details = input.details;
      if (input.notification_type === 'permission_prompt') {
        // Unlike PermissionRequest, this names a dialog and carries the call
        // id. PermissionRequest also runs with no visible dialog in -p.
        if (!isId(details?.toolUseId) || !isId(details?.toolName)) return [];
        const reason = details.toolName === QUESTION_TOOL ? 'question' : 'permission';
        return [{ op: 'notify', correlation: call(details.toolUseId), reason }];
      }
      if (input.notification_type !== 'elicitation_dialog') return [];
      const correlation = elicitation(
        details?.mcpServerName,
        details?.mode,
        details?.elicitationId,
      );
      return correlation ? [{ op: 'notify', correlation, reason: 'input' }] : [];
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied':
      // Approval itself is silent: this closes at tool completion. The
      // classifier's PermissionDenied is not emitted for the user's No.
      return isId(input.tool_use_id)
        ? [{ op: 'resolve', correlation: call(input.tool_use_id) }]
        : [];
    case 'ElicitationResult': {
      const correlation = elicitation(input.mcp_server_name, input.mode, input.elicitation_id);
      return correlation ? [{ op: 'resolve', correlation }] : [];
    }
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    case 'Stop':
      if (input.agent_id) return [];
      return input.stop_hook_active ? [ENDED] : finishedSteps(options);
    case 'StopFailure':
      if (input.agent_id) return [];
      return options.finished
        ? [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }]
        : [ENDED];
    case 'QueryEnd':
      // Esc emits no Stop. An error's QueryEnd must not resolve the error
      // card StopFailure just sent. Neither event opens another alert here.
      if (input.agent_id) return [];
      if (input.reason === 'abort') return [ENDED];
      if (input.reason === 'error' || input.reason === 'end_turn')
        return [{ op: 'resolve-session', prompts: true }];
      return [];
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

const GLOBAL_COMMANDS = ['qodercli', 'qoder'];
const CHINA_COMMANDS = ['qoderclicn', 'qodercn', 'qoder-cn'];
const GLOBAL_APPS = ['Qoder', 'Qoder IDE'];
const CHINA_APPS = ['Qoder CN', 'Qoder CN IDE'];

function qoderHome(): string {
  const global = join(homedir(), '.qoder');
  const china = join(homedir(), '.qoder-cn');
  // An explicit root selects an edition, including on a computer with both.
  const override = process.env.QODER_CONFIG_DIR || process.env.QODERCN_CONFIG_DIR;
  if (override) return resolve(override);
  const executable = eachCommandCandidate([...GLOBAL_COMMANDS, ...CHINA_COMMANDS]).next().value;
  if (executable)
    return /[/\\](?:qoderclicn|qodercn|qoder-cn)(?:\.(?:cmd|exe))?$/i.test(executable)
      ? china
      : global;
  if (findMacApp(GLOBAL_APPS)) return global;
  if (findMacApp(CHINA_APPS)) return china;
  return existsSync(china) && !existsSync(global) ? china : global;
}

const settingsPath = () => join(qoderHome(), 'settings.json');

export const qoder: HostProfile = {
  id: 'qoder',
  alertHost: 'qoder',
  name: 'Qoder',
  aliases: [],
  command: 'qodercli',
  additionalCommands: ['qoder', ...CHINA_COMMANDS],
  apps: [...GLOBAL_APPS, ...CHINA_APPS],
  gui: true,
  traces: () => (existsSync(qoderHome()) ? qoderHome() : undefined),
  hooks: {
    jsonc: true,
    settingsPath,
    schema: { group: isGroupedHook },
    disabled: (settings) => {
      if (settings.disableAllHooks === true)
        return 'hooks are turned off in its settings (disableAllHooks)';
      const config = settings.hooksConfig;
      return config && typeof config === 'object' && 'enabled' in config && config.enabled === false
        ? 'hooks are turned off in its settings (hooksConfig.enabled)'
        : null;
    },
    events: [
      { event: 'SessionStart' },
      { event: 'Notification', matcher: 'permission_prompt|elicitation_dialog' },
      { event: 'PostToolUse' },
      { event: 'PostToolUseFailure' },
      { event: 'PermissionDenied' },
      { event: 'ElicitationResult' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop', sync: true },
      { event: 'StopFailure', sync: true },
      { event: 'QueryEnd', sync: true },
      { event: 'SessionEnd', sync: true },
    ],
    handler: (launcher, hookArgs, sync) => ({
      type: 'command',
      command: launcher.command,
      args: [...launcher.args, ...hookArgs],
      ...(sync ? {} : { async: true }),
      timeout: 10,
    }),
    activation:
      'Restart Qoder in a trusted folder. Interactive Qoder skips hooks in untrusted folders.',
  },
  steps: qoderSteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: false,
  signals: {
    permission: { event: 'Notification' },
    question: { event: 'Notification' },
    input: { event: 'Notification' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  mcp: {
    path: settingsPath,
    entry: (command, args) => ({ type: 'stdio', command, args }),
    jsonc: true,
    key: ['mcpServers'],
  },
  mcpClient: (name) => /\bqoder(?:cli)?(?:cn)?\b/i.test(name),
  skillDir: () => join(qoderHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation:
    'start a new Qoder session in a trusted folder (interactive hooks require workspace trust)',
};
