import process from 'node:process';
import { parseArgs } from 'node:util';
import { HOST_IDS } from './integrations/host-ids';
import type { HostId } from './integrations/state';
import { hookFallbackExit } from './observer-exit';

/**
 * The commands an agent or a script starts on every event: each one loads
 * only what it runs. `index.ts` calls them before the full command table
 * (`cli.ts`) is loaded, so a hook never pays for the setup flows, the MCP
 * server or the terminal UI.
 */

/** What `greatping hook` accepts (its help is in `cli.ts`). */
export const HOOK_OPTIONS = {
  finished: { type: 'boolean' },
  alerts: { type: 'string' },
  batch: { type: 'boolean' },
  after: { type: 'string' },
  event: { type: 'string' },
  detached: { type: 'boolean' },
  'drain-closes': { type: 'boolean' },
} as const;

/**
 * A hook never fails its host: an option it does not know, a missing value or
 * an unknown agent only means there is nothing to handle. `args` follow the
 * word `hook`.
 */
export function parseHookArgs(args: string[]): {
  host: HostId | null;
  values: Record<string, string | boolean | undefined>;
} {
  try {
    const parsed = parseArgs({
      args: args.filter((arg) => arg !== '--no-color' && arg !== '--no-update-check'),
      options: HOOK_OPTIONS,
      allowPositionals: true,
      strict: false,
    });
    const host = parsed.positionals[0];
    return {
      host: HOST_IDS.includes(host as HostId) ? (host as HostId) : null,
      values: parsed.values as Record<string, string | boolean | undefined>,
    };
  } catch {
    return { host: null, values: {} };
  }
}

/** `greatping hook <agent> …`; `args` follow the word `hook`. Never rejects. */
export async function hookCommand(args: string[]): Promise<number> {
  const { host, values } = parseHookArgs(args);
  if (values['drain-closes']) {
    try {
      const { drainPendingCloses } = await import('./integrations/runner');
      await drainPendingCloses({ hardDeadline: true });
    } catch {
      // Deliberately silent.
    }
    return 0;
  }
  const event = typeof values.event === 'string' && /^[A-Za-z]{1,40}$/.test(values.event);
  // The agent's own no-decision code, computed synchronously before any dynamic import.
  let fallback = hookFallbackExit(args);
  try {
    const { OBSERVER_EXITS, observerExit } = await import('./integrations/observer-exit');
    if (host && event) fallback = observerExit(host, values.event as string);
    if (!host) return fallback;
    if (
      process.env.GREATPING_DISABLE &&
      process.env.GREATPING_DISABLE !== '0' &&
      (event || !Object.hasOwn(OBSERVER_EXITS, host))
    )
      return fallback;
    const { CLAUDE_ALERTS } = await import('./integrations/events');
    const { runHook } = await import('./integrations/runner');
    return await runHook(host, {
      finished: Boolean(values.finished),
      batch: Boolean(values.batch),
      detached: Boolean(values.detached),
      ...(event ? { event: values.event as string } : {}),
      ...(typeof values.after === 'string' && /^\d{1,10}$/.test(values.after)
        ? { after: Number(values.after) }
        : {}),
      ...(typeof values.alerts === 'string'
        ? {
            alerts: values.alerts
              .split(',')
              .filter((value): value is (typeof CLAUDE_ALERTS)[number] =>
                (CLAUDE_ALERTS as readonly string[]).includes(value),
              ),
          }
        : {}),
    });
  } catch {
    return fallback;
  }
}

/**
 * The exit code of a hook that could not run: the host's no-decision code for
 * its event, which only the event name on its command line can tell.
 */
export async function hookExitCode(args: string[]): Promise<number> {
  const fallback = hookFallbackExit(args);
  try {
    const { host, values } = parseHookArgs(args);
    if (!host || typeof values.event !== 'string') return fallback;
    const { observerExit } = await import('./integrations/observer-exit');
    return observerExit(host, values.event) || fallback;
  } catch {
    return fallback;
  }
}

export async function runtimeHealthCommand(): Promise<number> {
  const { loadConfig, pairingProblem } = await import('./config');
  process.stdout.write(`${JSON.stringify({ problem: pairingProblem(loadConfig()) })}\n`);
  return 0;
}

export async function adapterCapabilitiesCommand(): Promise<number> {
  const { HOOK_BATCH_CAPABILITY, NATIVE_HOST_IDS } = await import('./integrations/capabilities');
  process.stdout.write(`${[...NATIVE_HOST_IDS, HOOK_BATCH_CAPABILITY].join(',')}\n`);
  return 0;
}

export async function mcpCommand(): Promise<number> {
  const { serveMcp } = await import('./mcp');
  await serveMcp();
  return 0;
}
