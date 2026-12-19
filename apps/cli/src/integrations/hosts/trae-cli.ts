import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { lazySchemas } from '../../lazy-zod';
import {
  ENDED,
  EXITED,
  finishedSteps,
  type HookInput,
  type HookOptions,
  type HookStep,
} from '../events';
import { shellCommand } from '../shell-command';
import { type HostProfile, skillBeside } from './types';

const QUESTION = 'AskUserQuestion';

export function traeCliSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  const { tool_use_id: call, tool_name: tool } = input;
  // The approval wraps Bash arguments and the completion doesn't. Match the
  // stable call id, not arguments or the prompt-bearing session/thread names.
  const correlation = JSON.stringify(['call', input.turn_id, call]);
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
    case 'Interrupt':
      // Esc denies a permission, cancels a question, or interrupts a turn.
      return [ENDED];
    case 'Stop':
      return input.stop_hook_active ? [ENDED] : finishedSteps(options, `:${input.turn_id ?? ''}`);
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      // proc exec and the TUI's /exit report the same reason. Keep a finished
      // alert after an unattended exit, while always closing waiting prompts.
      return [EXITED];
    default:
      return [];
  }
}

const traeHome = () => process.env.TRAE_HOME || join(homedir(), '.trae');
const cliHome = () => process.env.TRAECLI_HOME || join(traeHome(), 'cli');

// TRAE also parses non-command handlers for enterprise policies. Never
// mistake one for a command or discard it when adding an observer. Built when
// a settings file is checked, not when the host table loads: a hook reads the
// table on every event and must not load `zod` for it.
const groupSchema = lazySchemas((z) =>
  z.object({
    matcher: z.string().nullish(),
    hooks: z.array(
      z.discriminatedUnion('type', [
        z.object({
          type: z.literal('command'),
          command: z.string(),
          commandWindows: z.string().nullish(),
          timeout: z.number().int().nonnegative().nullish(),
          async: z.boolean().nullish(),
          statusMessage: z.string().nullish(),
        }),
        z.object({ type: z.literal('http'), url: z.string() }),
        z.object({ type: z.literal('mcp_tool'), server: z.string() }),
        z.object({ type: z.literal('prompt') }),
        z.object({ type: z.literal('agent') }),
      ]),
    ),
  }),
);

/**
 * TRAE CLI 2.0 (traecli 0.218.0), documented for Enterprise flagship
 * customers. A local Responses provider works without an account in the
 * qualification. This is not the IDE's hooks.json and it does not import
 * Claude Code hooks. Per-attempt PostModelRequest failures aren't terminal
 * errors: a later retry may succeed, so GreatPing sends no error alert.
 */
export const traeCli: HostProfile = {
  id: 'trae-cli',
  alertHost: 'trae-cli',
  name: 'TRAE CLI',
  aliases: ['traecli'],
  command: 'traecli',
  traces: () => undefined,
  hooks: {
    settingsPath: () => join(cliHome(), 'hooks.json'),
    schema: {
      group: (value) => groupSchema().safeParse(value).success,
      events: [
        'SessionStart',
        'UserPromptSubmit',
        'PreModelRequest',
        'PostModelRequest',
        'PreToolUse',
        'PermissionRequest',
        'PostToolUse',
        'PostToolUseFailure',
        'Notification',
        'Stop',
        'Interrupt',
        'SessionEnd',
        'SubagentStart',
        'SubagentStop',
        'PreCompact',
        'PostCompact',
      ],
    },
    events: [
      { event: 'PreToolUse', matcher: QUESTION },
      { event: 'PermissionRequest', matcher: '.*' },
      { event: 'PostToolUse', matcher: '.*' },
      { event: 'PostToolUseFailure', matcher: '.*' },
      { event: 'UserPromptSubmit' },
      { event: 'Stop', sync: true },
      { event: 'Interrupt', sync: true },
      { event: 'SessionEnd', sync: true },
    ],
    handler: (launcher, args) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...args]),
    }),
    activation:
      'TRAE CLI runs new hooks only after you trust them: open TRAE CLI and review /hooks.',
  },
  steps: traeCliSteps,
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: true,
  signals: {
    question: { event: 'PreToolUse' },
    permission: { event: 'PermissionRequest' },
    finished: { event: 'Stop', gate: 'finished' },
  },
  mcp: { format: 'toml', path: () => join(traeHome(), 'traecli.toml') },
  mcpClient: (name) => /^(?:traecli|traex|trae[- ]cli)(?:[- /]|$)/i.test(name),
  skillDir: () => join(traeHome(), 'skills', 'greatping'),
  // MCP in <TRAE_HOME>/traecli.toml; hooks in <TRAE_HOME>/cli/hooks.json (TRAECLI_HOME moves only those).
  movedSkillDir: (kind, recorded) => skillBeside(recorded, kind === 'hooks' ? 1 : 0),
  activation: 'open TRAE CLI and trust the GreatPing hooks in /hooks',
};
