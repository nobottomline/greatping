import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { configDir } from '../config';
import type { HookInput } from './events';
import { PROFILES } from './hosts';
import { type HostId, writeAtomic } from './state';

/**
 * Which agent an event really belongs to. Several hosts run the hooks
 * GreatPing installs for another host, for their own agent: Copilot CLI and
 * Cursor run `~/.claude/settings.json` hooks with Claude Code's names, and
 * so do others (docs/harness-support.md, "Blocker 2"). Agents that drive a
 * real `claude` (Hermes, OpenClaw) answer its prompts themselves. Each such
 * run is recognized by a marker the host sets for the hooks it starts, and
 * handled by one rule:
 *
 * - the real host's own integration covers the event: drop it, its own
 *   hooks alert;
 * - the real host's profile reads this handler's events: move the event to
 *   that host, so it alerts under the right name;
 * - otherwise, for a known foreign host: drop, as before;
 * - an autonomous driver: drop the event; it reports results and asks for
 *   approvals in its own chat, and nobody at the phone can answer its
 *   prompts;
 * - no marker: keep. An audience is never inferred from the Agent SDK or
 *   `CLAUDE_CODE_ENTRYPOINT`: GUIs run Claude through the SDK with the user
 *   present.
 *
 * A marker counts only if the host sets it for its hooks and not for the
 * commands its agent runs, so a `claude` started in that host's terminal
 * keeps its alerts.
 */

export type Env = Record<string, string | undefined>;

interface Rule {
  /** The real host (a HostId once GreatPing integrates it) or a driver's name. */
  host: string;
  /** Autonomous agents that drive coding agents and answer their prompts. */
  driver?: true;
  /** Handlers whose installed hooks this host runs. */
  handlers: readonly HostId[];
  matches(env: Env, input: HookInput): boolean;
}

const present = (value: string | undefined) => value !== undefined && value !== '';

/**
 * Known markers, each confirmed on a real install (docs/research). Order
 * matters only where two could match one event; none do today.
 */
export const RULES: readonly Rule[] = [
  // Hosts added through a profile, by the marker each sets for its hooks only.
  ...Object.values(PROFILES).flatMap((profile) =>
    profile.marker
      ? [
          {
            host: profile.id,
            handlers: profile.marker.handlers as readonly HostId[],
            matches: profile.marker.matches,
          },
        ]
      : [],
  ),
  // Copilot CLI sets it for every hook it starts, not for its shell commands;
  // it sets no COPILOT_HOOK_DIR for settings-file hooks.
  { host: 'copilot', handlers: ['claude'], matches: (env) => present(env.COPILOT_HOOK_DEPTH) },
  // Cursor sends it in every hook payload, imported Claude Code hooks included.
  {
    host: 'cursor',
    handlers: ['claude'],
    matches: (_env, input) => typeof input.cursor_version === 'string',
  },
  // OpenClaw's exec tool (its coding-agent skill starting `claude` or `codex`
  // in a shell or tmux) sets this for the commands it runs; its TUI's local
  // commands, which a person types, carry `tui-local` instead.
  {
    host: 'openclaw',
    driver: true,
    handlers: ['claude', 'codex'],
    matches: (env) => env.OPENCLAW_SHELL === 'exec',
  },
  // Hermes Agent mirrors a messaging session into the environment of the
  // commands it runs for it: the person is in the chat, not at this
  // computer. Its classic CLI sets no such variable, so runs started there
  // keep their alerts (users silence them with GREATPING_DISABLE=1).
  {
    host: 'hermes',
    driver: true,
    handlers: ['claude', 'codex'],
    matches: (env) => present(env.HERMES_SESSION_PLATFORM),
  },
];

export type Attribution =
  | { action: 'keep' }
  | { action: 'drop'; host: string; rule: DropRule }
  | { action: 'move'; host: HostId };

/** `moved`: handled through the real host's profile, recorded so doctor can say why. */
export type DropRule = 'covered' | 'foreign' | 'driver' | 'moved';

export interface AttributionContext {
  /** Whether the host's own GreatPing integration works and matches this event. */
  covers(host: HostId, input: HookInput): boolean;
  /** Whether GreatPing's handler for `host` reads events in `handler`'s format. */
  reads(host: string, handler: HostId): host is HostId;
}

/** Who an event that `handler`'s hook received belongs to, and what to do with it. */
export function attribute(
  handler: HostId,
  input: HookInput,
  context: AttributionContext,
  env: Env = process.env,
  rules: readonly Rule[] = RULES,
): Attribution {
  const rule = rules.find((item) => item.handlers.includes(handler) && item.matches(env, input));
  if (!rule) return { action: 'keep' };
  if (rule.driver) return { action: 'drop', host: rule.host, rule: 'driver' };
  if (context.reads(rule.host, handler)) {
    return context.covers(rule.host, input)
      ? { action: 'drop', host: rule.host, rule: 'covered' }
      : { action: 'move', host: rule.host };
  }
  return { action: 'drop', host: rule.host, rule: 'foreign' };
}

/**
 * The last drops per handler, host and rule, for `doctor` to explain why a
 * host's imported hooks alerted nothing. Names and times only.
 */
export interface DropRecord {
  handler: HostId;
  host: string;
  rule: DropRule;
  at: number;
  count: number;
}

// `.seen`: kept by pruning, like the hosts' heartbeats (state.ts).
const dropsPath = () => join(configDir(), 'hook-state', 'attribution.seen');
const MAX_RECORDS = 32;

export function readDrops(): DropRecord[] {
  try {
    const value = JSON.parse(readFileSync(dropsPath(), 'utf8')) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter(
      (item): item is DropRecord =>
        item &&
        typeof item === 'object' &&
        typeof item.handler === 'string' &&
        typeof item.host === 'string' &&
        ['covered', 'foreign', 'driver', 'moved'].includes(item.rule) &&
        Number.isSafeInteger(item.at) &&
        Number.isSafeInteger(item.count),
    );
  } catch {
    return [];
  }
}

/** Records a drop; best effort, never fails a hook. */
export function recordDrop(handler: HostId, host: string, rule: DropRule, now = Date.now()): void {
  try {
    const records = readDrops();
    const existing = records.find(
      (item) => item.handler === handler && item.host === host && item.rule === rule,
    );
    if (existing) {
      existing.at = now;
      existing.count = Math.min(existing.count + 1, Number.MAX_SAFE_INTEGER);
    } else records.push({ handler, host, rule, at: now, count: 1 });
    records.sort((a, b) => b.at - a.at);
    mkdirSync(join(configDir(), 'hook-state'), { recursive: true, mode: 0o700 });
    writeAtomic(dropsPath(), JSON.stringify(records.slice(0, MAX_RECORDS)));
  } catch {
    // Diagnostics only.
  }
}
