import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import {
  ENDED,
  EXITED,
  eventSuffix,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
  STOPPED,
  toolCorrelation,
} from '../events';
import { shellCommand } from '../shell-command';
import { atLeast } from './qualified';
import type { HostProfile } from './types';

const QUALIFIED = '0.104.0';
const QUESTION_TOOL = 'question';
const QUESTION_MATCHER = '^question$';

export function crushSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  const call = input.tool_use_id && JSON.stringify(['call', input.tool_use_id]);
  // LSP approvals omit the call ID. The permission service sends the same
  // tool and parameters on both events; the runner hashes this locally.
  const permission = call || (input.tool_name && toolCorrelation(input));
  switch (input.hook_event_name) {
    case 'PermissionRequest':
      return permission && input.tool_name && input.tool_name !== QUESTION_TOOL
        ? [{ op: 'notify', correlation: permission, reason: 'permission' }]
        : [];
    case 'PermissionResult':
      return permission &&
        input.tool_name !== QUESTION_TOOL &&
        ['granted', 'denied', 'cancelled'].includes(input.decision ?? '')
        ? [{ op: 'resolve', correlation: permission }]
        : [];
    // The question tool has no permission dialog or other opening signal.
    case 'PreToolUse':
      return call && input.tool_name === QUESTION_TOOL
        ? [{ op: 'notify', correlation: call, reason: 'question' }]
        : [];
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return call && input.tool_name === QUESTION_TOOL
        ? [{ op: 'resolve', correlation: call }]
        : [];
    case 'TurnStart':
      return [{ op: 'resolve-session' }];
    case 'TurnEnd':
      return finishedSteps(options, eventSuffix(input));
    case 'StopFailure':
      return options.finished
        ? [ENDED, { op: 'notify', correlation: `${STOPPED}${eventSuffix(input)}`, reason: 'error' }]
        : [ENDED];
    case 'Interrupt':
      return [ENDED];
    case 'SessionEnd':
      // Both a user quitting and `crush run` exiting report reason "exit".
      return [EXITED];
    default:
      return [];
  }
}

const configHome = () => process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
const crushHome = () => resolve(process.env.CRUSH_GLOBAL_CONFIG || join(configHome(), 'crush'));
const crushrc = () => join(crushHome(), 'crushrc');
// Crush's embedded shell is POSIX even though the normal Windows launcher is not.
const shellWord = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

function versionProblem(command: string | null): string | null {
  if (process.platform === 'win32') return 'Crush hooks are not qualified on Windows.';
  if (!command) return null; // Prepare safely before the host is installed.
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 10000 });
  const version =
    result.status === 0 && /\bversion v?(\d+\.\d+\.\d+(?:[+.-]\S+)?)\b/.exec(result.stdout)?.[1];
  return version && atLeast(version, QUALIFIED)
    ? null
    : `Crush hooks require v${QUALIFIED} or later; ${version ? `installed v${version}` : 'the installed version could not be confirmed'}.`;
}

export const crush: HostProfile = {
  id: 'crush',
  alertHost: 'crush',
  name: 'Charm Crush',
  aliases: [],
  command: 'crush',
  traces: () => [crushrc(), join(crushHome(), 'crush.json')].find((path) => existsSync(path)),
  hooks: {
    settingsPath: crushrc,
    script: {
      versionProblem,
      // Guard at load too: an older Crush may reject an unrecognized event,
      // so a downgrade below the qualified release skips GreatPing's hooks.
      // Later 0.x releases keep them (Crush updates weekly).
      render: (hooks) =>
        [
          `greatping_crush=\${CRUSH_VERSION#v}; greatping_core=\${greatping_crush%%+*}; greatping_minor=\${greatping_core#0.}; greatping_minor=\${greatping_minor%%.*}`,
          // The same rule as setup (qualified.ts): a 0.x release, no
          // prerelease, at or after the qualified minor (its patch is 0).
          `if [ "\${greatping_core%%.*}" = 0 ] && [ "\${greatping_core#*-}" = "$greatping_core" ] && [ "$greatping_minor" -ge ${QUALIFIED.split('.')[1]} ] 2>/dev/null; then`,
          ...hooks.map(
            ({ event, matcher, handler }) =>
              `  hook add ${shellWord(event)} --name greatping${matcher ? ` --matcher ${shellWord(matcher)}` : ''} --command ${shellWord(`${handler.command} >/dev/null 2>&1 || true`)} --timeout ${handler.timeout}`,
          ),
          'fi',
        ].join('\n'),
    },
    events: [
      { event: 'PermissionRequest' },
      { event: 'PermissionResult' },
      { event: 'PreToolUse', matcher: QUESTION_MATCHER },
      { event: 'PostToolUse', matcher: QUESTION_MATCHER },
      { event: 'PostToolUseFailure', matcher: QUESTION_MATCHER },
      { event: 'TurnStart' },
      { event: 'TurnEnd' },
      { event: 'StopFailure' },
      { event: 'Interrupt' },
      { event: 'SessionEnd' },
    ],
    handler: (launcher, hookArgs) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...hookArgs]),
      // Crush caps the total SessionEnd budget at two seconds. All hooks
      // hand off network work; a missing launcher returns silently too.
      timeout: 2,
    }),
    activation: 'Restart Charm Crush and its server to load the hooks.',
  },
  steps: crushSteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: true,
  signals: {
    permission: { event: 'PermissionRequest' },
    question: { event: 'PreToolUse' },
    finished: { event: 'TurnEnd', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  // Crush loads the user JSON alongside crushrc. Use the structured format
  // for MCP to preserve existing entries without running shell config.
  mcp: {
    path: () => join(crushHome(), 'crush.json'),
    key: ['mcp'],
    entry: (command, args) => ({ type: 'stdio', command, args }),
  },
  mcpClient: (name) => name === 'crush',
  skillDir: () =>
    resolve(process.env.CRUSH_SKILLS_DIR || join(configHome(), 'crush', 'skills'), 'greatping'),
  activation: 'restart Charm Crush and its server',
};
