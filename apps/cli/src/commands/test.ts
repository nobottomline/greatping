import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import type { PushTestDevice, PushTestResponse } from '@greatping/protocol';
import { ApiError, api } from '../api';
import { isPaired, loadConfig } from '../config';
import { CommandInterrupted, withProgress } from '../progress';
import { color, command, muted, plain, print, ui } from '../ui';
import { UsageError } from './usage';

/** How long to wait for Apple's and Google's answers before reporting what is known. */
const WAIT_MS = 30_000;
const POLL_MS = 2_000;
const TEST_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

const MODE = { first: 'First', standard: 'Standard', backup: 'Backup', off: 'Off' } as const;

function provider(device: PushTestDevice): string {
  return device.platform === 'ios' ? 'Apple' : 'Google';
}

/** One line per device: what happened, and what to do about it. */
export function describeDevice(device: PushTestDevice): { line: string; hint?: string } {
  const name = device.mode
    ? `${plain(device.name)} ${muted(`(${MODE[device.mode]})`)}`
    : plain(device.name);
  switch (device.status) {
    case 'accepted':
      return { line: `${color.green('✔')} ${name} — accepted by ${provider(device)}` };
    case 'sending':
      return {
        line: `${color.yellow('…')} ${name} — pending, waiting for ${provider(device)}`,
      };
    case 'skipped':
      return device.reason === 'off'
        ? {
            line: `${muted('•')} ${name} — not sent: set to Off for this computer`,
            hint: 'Change it on the computer’s screen in the app if it should get alerts.',
          }
        : {
            line: `${muted('•')} ${name} — not sent: notifications are not set up on it`,
            hint: 'Open GreatPing on that device and allow notifications.',
          };
    default: {
      const detail = device.detail ? muted(` (${plain(device.detail)})`) : '';
      const hint =
        device.reason === 'device_not_registered'
          ? 'GreatPing was removed or reinstalled there; open it again to register.'
          : device.reason === 'credentials'
            ? `${provider(device)} refused GreatPing’s push credentials: a service problem, not your device. Report it to support@greatping.com.`
            : device.reason === 'rate_limited'
              ? 'The notification rate limit was reached. Try again shortly.'
              : 'Try again shortly; if it persists, report it to support@greatping.com.';
      return { line: `${color.red('✖')} ${name} — refused${detail}`, hint };
    }
  }
}

/**
 * Starts a test or reads a previous result once, reporting each device.
 * Only the device can confirm that the notification appeared.
 */
export async function test(options: {
  status?: string | undefined;
  json?: boolean;
}): Promise<number> {
  const { status } = options;
  if (status !== undefined && !TEST_ID.test(status))
    throw new UsageError('test', 'Use the test ID printed by greatping test.');
  const config = loadConfig();
  if (!isPaired(config))
    throw new UsageError(null, 'This computer is not paired.', 'Run greatping login first.');
  let last: PushTestResponse | undefined;
  const result = await withProgress(
    status ? 'Checking test notification' : 'Sending a test notification',
    async (signal, update) => {
      const read = async (id: string) => {
        const result = await api<PushTestResponse>(
          config,
          'GET',
          `/push-tests/${encodeURIComponent(id)}`,
          {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            updateLocalSettings: false,
          },
        );
        if (result.id !== id) throw new Error('GreatPing returned a different test ID.');
        return result;
      };
      if (status !== undefined) return read(status);

      let result = await api<PushTestResponse>(config, 'POST', '/machine/me/test', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (typeof result.id !== 'string' || !TEST_ID.test(result.id))
        throw new Error('GreatPing returned an invalid test ID.');
      const deadline = Date.now() + WAIT_MS;
      const id = result.id;
      last = result;
      while (result.pending && Date.now() < deadline) {
        update(`Waiting for Apple and Google ${muted('· up to 30 s')}`);
        await delay(POLL_MS, undefined, { signal });
        try {
          result = await read(id);
          last = result;
        } catch (error) {
          // The send succeeded. A transient polling failure must not lose its id.
          if (
            error instanceof ApiError &&
            (error.status === 0 ||
              error.status === 408 ||
              error.status === 429 ||
              error.status >= 500)
          )
            break;
          throw error;
        }
      }
      return result;
    },
    {
      json: Boolean(options.json),
      interrupted: status
        ? 'Status check interrupted.'
        : 'Test interrupted. A notification may already have been sent; check the app.',
    },
  ).catch((error: unknown) => {
    if (!(error instanceof CommandInterrupted) || !last) throw error;
    if (options.json) process.stdout.write(`${JSON.stringify(last)}\n`);
    throw new CommandInterrupted(
      `Test interrupted. Check it with ${command(`greatping test --status ${last.id}`)}`,
      error.exitCode,
      error.silent,
    );
  });
  const accepted = result.devices.some((device) => device.status === 'accepted');
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return accepted ? 0 : 1;
  }
  ui.heading('Test notification');
  if (result.devices.length === 0) ui.warn('No device is in this account yet.');
  for (const device of result.devices) {
    const { line, hint } = describeDevice(device);
    print(`  ${line}`);
    if (hint && device.status !== 'accepted') print(`    ${muted(hint)}`);
  }
  ui.blank();
  if (accepted)
    ui.next(
      'Check the device to see if the notification appeared. Apple and Google only confirm acceptance.',
    );
  if (result.pending)
    ui.next(`Check again in a minute with ${command(`greatping test --status ${result.id}`)}`);
  else if (!accepted && result.devices.some((device) => device.status === 'failed'))
    ui.error('No test notification was accepted.');
  else if (!accepted && result.devices.length > 0) ui.warn('All devices were skipped.');
  return accepted ? 0 : 1;
}
