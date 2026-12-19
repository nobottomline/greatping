import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import {
  ENDED,
  EXITED,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
  STOPPED,
  toolCorrelation,
  USER_ENDED,
  willResume,
} from '../events';
import { shellCommand } from '../shell-command';
import { type HostProfile, skillBeside } from './types';

/**
 * CodeBuddy Code (Tencent, `@tencent-ai/codebuddy-code`), qualified with
 * 2.188.1 (docs/research/host-lab-2026-12.md). Claude Code's hook schema in
 * `~/.codebuddy/settings.json`, but its own meanings:
 *
 * - `PermissionRequest` fires only for a dialog that is shown, and carries the
 *   call's `tool_use_id`, which `PostToolUse` repeats when the approved tool
 *   ends. A denial in the dialog reports nothing: its alert closes with the
 *   next message, the turn's end or the session's.
 * - Its question tool opens a dialog with only a `permission_prompt`
 *   notification naming `AskUserQuestion`; answering it reports the tool's
 *   `PostToolUse`, cancelling it nothing.
 * - `Stop` carries why the turn ended: `completed`, `failed` (an API error;
 *   its `StopFailure` means a Stop hook failed), `cancelled` (Esc).
 */
const QUESTION_TOOL = 'AskUserQuestion';
const QUESTION = 'question';

export function codebuddySteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    case 'PermissionRequest':
      if (!input.tool_name || input.tool_name === QUESTION_TOOL) return [];
      return [{ op: 'notify', correlation: callOf(input), reason: 'permission' }];
    case 'Notification':
      // The question dialog names its tool in the text, read here only.
      return input.notification_type === 'permission_prompt' &&
        typeof input.message === 'string' &&
        input.message.includes(QUESTION_TOOL)
        ? [{ op: 'notify', correlation: QUESTION, reason: 'question' }]
        : [];
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied':
      if (!input.tool_name) return [];
      return input.tool_name === QUESTION_TOOL
        ? [{ op: 'resolve', correlation: QUESTION }]
        : [{ op: 'resolve', correlation: callOf(input) }];
    case 'Stop':
      if (input.stop_hook_active || willResume(input)) return [ENDED];
      if (input.stop_reason === 'failed')
        return options.finished
          ? [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }]
          : [ENDED];
      // Esc or an SDK interrupt: the user stopped it and is at the keyboard.
      if (input.stop_reason === 'cancelled' || input.stop_reason === 'interrupted') return [ENDED];
      return finishedSteps(options);
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

/** A call by its id, which its permission and its completion both carry. */
const callOf = (input: HookInput) =>
  input.tool_use_id ? JSON.stringify(['call', input.tool_use_id]) : toolCorrelation(input);

/** CodeBuddy's user folder; WorkBuddy-branded builds and CODEBUDDY_CONFIG_DIR move it. */
export function codebuddyHome(): string {
  return process.env.CODEBUDDY_CONFIG_DIR || join(homedir(), '.codebuddy');
}

export const codebuddy: HostProfile = {
  id: 'codebuddy',
  alertHost: 'codebuddy',
  name: 'CodeBuddy Code',
  aliases: ['codebuddy-code', 'cbc'],
  command: 'codebuddy',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(codebuddyHome(), 'settings.json'),
    events: [
      { event: 'PermissionRequest', matcher: '.*' },
      { event: 'Notification', matcher: 'permission_prompt' },
      { event: 'PostToolUse', matcher: '.*' },
      { event: 'PostToolUseFailure', matcher: '.*' },
      { event: 'PermissionDenied', matcher: '.*' },
      { event: 'UserPromptSubmit' },
      // The turn's and the session's end: the host may exit right after.
      { event: 'Stop', sync: true },
      { event: 'SessionEnd', sync: true },
    ],
    // CodeBuddy runs its hooks in order and waits for each, unless `async`.
    handler: (launcher, hookArgs, sync) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...hookArgs]),
      ...(sync ? {} : { async: true }),
      timeout: 10,
    }),
    activation: 'Start a new CodeBuddy Code session to load the hooks (in a folder you trusted).',
  },
  steps: codebuddySteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: false,
  signals: {
    permission: { event: 'PermissionRequest' },
    question: { event: 'Notification' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'Stop', gate: 'finished' },
  },
  // User scope, as `codebuddy mcp add --scope user` writes it. CodeBuddy names
  // itself to an MCP server by the server's key, so its messages are told
  // apart by nothing in the client name.
  mcp: {
    path: () => join(codebuddyHome(), '.mcp.json'),
    entry: (command, args) => ({ type: 'stdio', command, args }),
  },
  skillDir: () => join(codebuddyHome(), 'skills', 'greatping'),
  movedSkillDir: (_kind, recorded) => skillBeside(recorded),
  activation: 'start a new CodeBuddy Code session in a folder you trusted',
};
