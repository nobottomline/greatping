import { homedir } from 'node:os';
import { join } from 'node:path';
import { lazySchemas } from '../../lazy-zod';
import { ENDED, finishedSteps, type HookInput, type HookOptions, type HookStep } from '../events';
import type { HostProfile } from './types';

const QUESTION = 'AskUserQuestion';
const session = (input: HookInput) => input.session_id;

export function zcodeSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!session(input)) return [];
  const { tool_use_id: call, tool_name: tool } = input;
  const correlation = JSON.stringify(['call', input.turnId, call]);
  switch (input.hook_event_name) {
    case 'PermissionRequest':
      return call && tool && tool !== QUESTION
        ? [{ op: 'notify', correlation, reason: 'permission' }]
        : [];
    case 'PreToolUse':
      return call && tool === QUESTION ? [{ op: 'notify', correlation, reason: 'question' }] : [];
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return call ? [{ op: 'resolve', correlation }] : [];
    case 'Stop':
      return input.stop_hook_active
        ? [ENDED]
        : finishedSteps(options, `:${input.turnId ?? input.timestamp ?? ''}`);
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    default:
      return [];
  }
}

const zcodeHome = () => join(homedir(), '.zcode');
const config = () => join(zcodeHome(), 'cli', 'config.json');

// Built when a settings file is checked, not when the host table loads: a hook
// reads the table on every event and must not load `zod` for it.
const groupSchema = lazySchemas((z) => {
  const text = z.string().min(1);
  const ms = z.number().positive().optional();
  const base = {
    command: text,
    enabled: z.boolean().optional(),
    timeoutMs: ms,
    statusMessage: text.optional(),
    onError: z.enum(['allow', 'deny']).optional(),
  };
  return z.strictObject({
    matcher: z.string().optional(),
    hooks: z
      .array(
        z.discriminatedUnion('type', [
          z.object({ ...base, type: z.literal('process'), args: z.array(z.string()).optional() }),
          z.object({
            ...base,
            type: z.literal('command'),
            shell: z.union([z.literal(true), text]).optional(),
            async: z.boolean().optional(),
            timeout: ms,
          }),
        ]),
      )
      .min(1),
  });
});

/**
 * ZCode desktop 4.1.2, agent CLI 0.18.3. The npm package named zcode is not
 * this host. Headless denies tools needing permission without PermissionRequest.
 * An approved tool or answered question closes at its result, not at the
 * click. Without a tool result (deny or cancel), Stop or the next prompt
 * closes it. No API error, interrupt or session-end event is available.
 */
export const zcode: HostProfile = {
  id: 'zcode',
  alertHost: 'zcode',
  name: 'ZCode',
  aliases: [],
  command: 'zcode-cli',
  apps: ['ZCode'],
  gui: true,
  traces: () => undefined,
  hooks: {
    settingsPath: config,
    schema: {
      path: ['hooks', 'events'],
      enabled: ['hooks', 'enabled'],
      group: (value) => groupSchema().safeParse(value).success,
      events: [
        'SessionStart',
        'UserPromptSubmit',
        'PreToolUse',
        'PermissionRequest',
        'PostToolUse',
        'PostToolUseFailure',
        'Stop',
      ],
    },
    events: [
      { event: 'PreToolUse', matcher: QUESTION },
      { event: 'PermissionRequest', matcher: '.*' },
      { event: 'PostToolUse', matcher: '.*' },
      { event: 'PostToolUseFailure', matcher: '.*' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop', sync: true },
    ],
    // Process handlers bypass the shell. GreatPing immediately hands the
    // event off, including on Stop, so host teardown cannot drop the hook.
    handler: (launcher, args) => ({
      type: 'process',
      command: launcher.command,
      args: [...launcher.args, ...args],
    }),
    activation: 'Start a new ZCode session to load the hooks.',
  },
  steps: zcodeSteps,
  session,
  cwd: (input) => input.cwd,
  time: ({ timestamp }) => {
    const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
    return Number.isFinite(at) ? at : undefined;
  },
  detached: true,
  signals: {
    question: { event: 'PreToolUse' },
    permission: { event: 'PermissionRequest' },
    finished: { event: 'Stop', gate: 'finished' },
  },
  mcp: {
    path: config,
    key: ['mcp', 'servers'],
    fallback: () => join(homedir(), '.agents', 'mcp.json'),
    entry: (command, args) => ({ command, args }),
  },
  mcpClient: (name) => /^zcode(?:[- /]|$)/i.test(name),
  skillDir: () => join(zcodeHome(), 'skills', 'greatping'),
  activation: 'start a new ZCode session',
};
