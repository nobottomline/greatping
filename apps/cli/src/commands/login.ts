import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildPairDeepLink,
  CEREMONY_WAIT_MAX_SEC,
  type PairPollResponse,
  type PairStartResponse,
} from '@greatping/protocol';
import {
  type CeremonyInitiator,
  joinUserCode,
  type Manifest,
  newCodeHalf,
  splitUserCode,
  startCeremony,
  toBase64Url,
} from '@greatping/protocol/crypto';
import { ApiError, api } from '../api';
import {
  type Config,
  isPaired,
  loadConfig,
  requireServer,
  saveNewPairing,
  updateConfig,
} from '../config';
import { clock, spokenDuration } from '../duration';
import { HOST_IDS, inspectHost } from '../integrations';
import { runningFromPackageCache } from '../integrations/launcher';
import { offerSkillUpdate } from '../integrations/skills-cli';
import { confirmPendingCeremony, randomBytes } from '../keys';
import { computerName, machinePlatform } from '../machine';
import { newMachineKeys } from '../machine-keys';
import { readMachine } from '../operations';
import { CommandInterrupted, withProgress } from '../progress';
import { chooseQrMode, type QrStyle, renderQr } from '../qr';
import { currentDescription, reportMachineWithProgress } from '../report';
import { backgroundFromEnv } from '../terminal-background';
import {
  color,
  colorEnabled,
  command,
  confirm,
  countdown,
  interactive,
  listOf,
  muted,
  plain,
  print,
  strong,
  ui,
} from '../ui';
import { persistentInstall } from './persistent-setup';
import { setup } from './setup';

export async function login(options: { name?: string }): Promise<number> {
  const config = loadConfig();
  requireServer(config);
  if (isPaired(config) && config.pendingCeremonyTag) {
    if (!(await confirmPairing(config))) return 1;
    ui.success('Confirmation sent. Your phone can now verify this computer.');
    await reportMachineWithProgress(config);
    return offerSetup();
  }
  if (isPaired(config)) {
    ui.info('This computer is already paired with GreatPing.');
    if (runningFromPackageCache()) return offerSetup();
    ui.next(
      `Run ${command('greatping status')} for details or ${command('greatping logout')} to unpair.`,
    );
    return 0;
  }

  const name = (options.name?.trim() || computerName()).trim();
  const platform = machinePlatform();
  // The code's second half is this computer's secret: it is shown here and
  // typed or scanned on the phone, and never sent to the server. CPace on it
  // proves to the phone that it is this computer, with these keys, before the
  // phone signs anything (docs/pairing-v2.md).
  const keys = newMachineKeys();
  const secret = newCodeHalf(randomBytes);
  const initiator = startCeremony({
    kind: 'pair',
    session: toBase64Url(randomBytes(16)),
    secret,
    name,
    platform,
    keys: keys.public,
    random: randomBytes,
  });
  const start = await withProgress(
    'Creating a pairing code in GreatPing',
    (signal) =>
      api<PairStartResponse>(config, 'POST', '/pair/start', {
        token: null,
        body: {
          ...currentDescription(),
          machineName: name,
          platform,
          keys: keys.public,
          session: initiator.session,
          share: initiator.share,
          ceremony: 2,
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      }),
    { interrupted: 'Pairing-code request interrupted. Run greatping login to start again.' },
  ).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError') {
      ui.error(
        'GreatPing did not respond in time to create a pairing code.',
        `Check your internet connection and run ${command('greatping login')} again.`,
      );
      return null;
    }
    throw error;
  });
  if (!start) return 1;
  const code = joinUserCode(start.lookup, secret);
  // The lookup comes from the service; a code the app could never accept ends
  // here, before the user is asked to scan anything.
  if (!splitUserCode(code)) {
    ui.error(
      'GreatPing returned a pairing code this computer cannot show.',
      `Run ${command('greatping login')} again; if it keeps happening, update the CLI.`,
    );
    return 1;
  }

  showPairingCode(code, start.expiresAt);

  const result = await waitForApproval(config, start, initiator);
  if (result === 'expired') {
    ui.error('The pairing code expired.', `Run ${command('greatping login')} to get a new one.`);
    return 2;
  }
  if (result === 'mismatch') {
    ui.error(
      'The code did not match, so this computer was not paired.',
      `Check the code and run ${command('greatping login')} again.`,
    );
    return 2;
  }
  if (result === 'cancelled') {
    ui.error(
      'Pairing was cancelled on your device.',
      `Run ${command('greatping login')} to start again.`,
    );
    return 2;
  }

  const paired: Config = {
    ...config,
    machineId: result.machineId,
    machineToken: result.machineToken,
  };
  let verified: { tag: string; manifest: Manifest };
  try {
    if (
      result.machineId !== start.machineId ||
      typeof result.machineToken !== 'string' ||
      !result.machineToken
    )
      throw new Error('Pairing response did not match this computer.');
    verified = initiator.finish({
      approval: result.approval,
      manifests: result.manifests as Manifest[],
      now: Date.now(),
    });
  } catch {
    // An approval for something else than this computer: never keep it.
    await api(paired, 'DELETE', '/machine/me', { signal: AbortSignal.timeout(5000) }).catch(
      () => {},
    );
    ui.error(
      'The approval could not be verified, so this computer was not paired.',
      `Run ${command('greatping login')} again. If this repeats, contact support.`,
    );
    return 2;
  }
  Object.assign(config, paired, {
    keys: keys.secret,
    manifest: verified.manifest,
    pendingCeremonyTag: verified.tag,
  });
  if (!saveNewPairing(config)) {
    // Another `greatping login` paired this computer meanwhile: that pairing
    // stays, and this one leaves the account instead of being kept without keys.
    const withdrawn = await api(paired, 'DELETE', '/machine/me', {
      signal: AbortSignal.timeout(5000),
    }).then(
      () => true,
      // Already removed counts as withdrawn.
      (error: unknown) => error instanceof ApiError && error.status === 401,
    );
    ui.error(
      withdrawn
        ? 'Another greatping login paired this computer while this one waited, so this pairing was withdrawn.'
        : `Another greatping login paired this computer while this one waited, and this pairing could not be withdrawn: the account now lists a second “${plain(name)}” that cannot receive anything.`,
      withdrawn
        ? `Run ${command('greatping status')} to see the pairing that was kept.`
        : `Remove that computer in the GreatPing app (Settings › Computers); ${command('greatping status')} shows the pairing that was kept.`,
    );
    return 1;
  }
  if (!(await confirmPairing(config))) return 1;
  // Pairing proves trust, not delivery: `greatping test` checks each device.
  // The CLI cannot tell whose account approved; naming the account's devices
  // lets the user notice an approval that was not theirs (docs/app-links.md).
  ui.success(`Paired ${strong(`“${plain(name)}”`)}.`);
  const names = await accountDevices(config);
  if (names?.length) {
    ui.rows([['Devices on this account', names.join(', ')]]);
  } else {
    const count = result.deviceCount === 1 ? '1 device' : `${result.deviceCount} devices`;
    ui.info(
      `The account that approved it has ${count}; ${command('greatping status')} names them.`,
    );
  }
  ui.next(muted(`Not your devices? Unpair at once with ${command('greatping logout')}.`));

  await reportMachineWithProgress(config);
  const setupResult = await offerSetup();
  if (setupResult !== 0) return setupResult;
  if (!runningFromPackageCache())
    ui.next(`Send a test notification to your devices: ${command('greatping test')}`);
  print();
  return 0;
}

/**
 * The pairing screen: a QR code as large as the terminal allows with the
 * typed code next to it, both visible without scrolling. A terminal too small
 * for any QR code shows the typed code alone.
 *
 * In color the code is black on white whatever the theme. Without color it
 * is drawn in the terminal's own colors: when `COLORFGBG` tells the
 * background, reverse video inks the right modules; otherwise it is drawn as
 * before (dark modules inked), which reads inverted on a dark background, so
 * the typed code comes first. The terminal is never queried: its reply would
 * have to be read from stdin and could reach the shell late.
 */
function showPairingCode(code: string, expiresAt: number): void {
  const link = buildPairDeepLink(code);
  const tty = Boolean(process.stderr.isTTY) && process.env.TERM !== 'dumb';
  const background = colorEnabled ? null : backgroundFromEnv();
  const style: QrStyle = colorEnabled ? 'color' : tty && background ? 'reverse' : 'plain';
  // An unknown background may invert a colorless code: lead with the typed code.
  const codeFirst = tty && style === 'plain';
  const terminal = tty ? { rows: process.stderr.rows, columns: process.stderr.columns } : {};
  // Lines around the code: heading (3), instruction and a blank line (2),
  // then a blank line, the typed code, a blank line and the waiting line (4).
  const roomy = chooseQrMode(link, terminal, { full: 9, compact: 9 }, { full: style !== 'plain' });
  // A short terminal still fits a compact code with one line each for the
  // title, the typed code and the waiting line.
  const tight =
    roomy === 'none' &&
    chooseQrMode(link, terminal, { full: Number.POSITIVE_INFINITY, compact: 3 }) === 'compact';
  const mode = tight ? 'compact' : roomy;
  const typed = color.bold(color.cyan(code));
  const enter = `Enter this code in the ${strong('GreatPing')} app:  ${typed}`;

  if (mode === 'none') {
    ui.heading('Pair this computer');
    print(`  ${enter}`);
    ui.text(
      muted(
        `The window is too small for a QR code. To scan one instead, enlarge it and run ${command('greatping login')} again.`,
      ),
    );
    print();
  } else {
    const qr = renderQr(link, { style, mode, background }).map((line) => `  ${line}`);
    if (codeFirst) {
      if (tight) print(`  ${color.bold('GreatPing')} ${muted('·')} ${enter}`);
      else {
        ui.heading('Pair this computer');
        print(`  ${enter}`);
        print();
        print(`  ${muted('Or scan this code; on a dark background it may not scan:')}`);
      }
      for (const line of qr) print(line);
      if (!tight) print();
    } else if (tight) {
      print(
        `  ${color.bold('GreatPing')} ${muted('·')} Scan with the GreatPing app on your phone:`,
      );
      for (const line of qr) print(line);
      print(`  Or enter this code in the app:  ${typed}`);
    } else {
      ui.heading('Pair this computer');
      print(`  Open ${strong('GreatPing')} on your phone or tablet and scan this code:`);
      print();
      for (const line of qr) print(line);
      print();
      print(`  Or enter this code in the app:  ${typed}`);
      print();
    }
  }
  // Without a spinner, say once what happens next and for how long.
  if (!interactive) {
    const remaining = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
    const seconds = remaining >= 60 ? Math.round(remaining / 60) * 60 : remaining;
    ui.info(
      `Waiting for approval in the app. The code expires in ${spokenDuration(seconds)}, at ${clock(expiresAt)}.`,
    );
  }
}

/** The device names of the account this computer joined, or null when they cannot be read now. */
async function accountDevices(config: Config): Promise<string[] | null> {
  try {
    const me = await withProgress('Reading the account’s devices', (signal) =>
      readMachine(config, AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    );
    return me.devices.map((device) => plain(device.name));
  } catch (error) {
    if (error instanceof CommandInterrupted) throw error;
    return null;
  }
}

/** A saved pairing survives lost M5 responses and interruption without reporting completion. */
async function confirmPairing(config: Config): Promise<boolean> {
  if (!config.pendingCeremonyTag) return true;
  try {
    await withProgress(
      'Confirming pairing with GreatPing',
      (signal) => confirmPendingCeremony(config, signal),
      {
        interrupted:
          'Pairing confirmation interrupted. Pairing was saved locally; run greatping login to retry.',
      },
    );
    return true;
  } catch (error) {
    if (error instanceof CommandInterrupted) throw error;
    if (error instanceof ApiError && error.status === 401) {
      ui.warn('This computer is no longer paired with GreatPing.');
      ui.next(
        `Run ${command('greatping logout')}, then ${command('greatping login')} to pair again.`,
      );
      return false;
    }
    ui.warn('Pairing is saved locally, but confirmation is pending.');
    ui.next(`Run ${command('greatping login')} to retry the confirmation.`);
    return false;
  }
}

/** A poll failure that may pass; an answer the service gave on purpose does not. */
function transientPollError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status === 429 || error.status >= 500;
}

type Approval =
  | Extract<PairPollResponse, { status: 'approved' }>
  | 'expired'
  | 'mismatch'
  | 'cancelled';

/**
 * Polls until a device approves. When a device answers, this computer proves
 * it knows the code (M3) exactly once: a second, different answer ends the
 * pairing rather than giving anyone another guess.
 */
async function waitForApproval(
  config: Config,
  start: PairStartResponse,
  initiator: CeremonyInitiator,
): Promise<Approval> {
  let answered = false;
  const label = () =>
    answered
      ? `Code entered on a device; waiting for approval ${muted(`· expires in ${countdown(start.expiresAt)}`)}`
      : `Waiting for approval ${muted(`· expires in ${countdown(start.expiresAt)}`)}`;
  return withProgress(
    label(),
    async (signal, update): Promise<Approval> => {
      const ticker = setInterval(() => update(label()), 1000);
      // The server holds each poll until a device moved (`?wait=`); one that
      // came back sooner with nothing new (an older server, an error) waits
      // out the interval before the next.
      let nextPollAt = Date.now();
      try {
        while (Date.now() < start.expiresAt) {
          const pause = Math.min(nextPollAt, start.expiresAt) - Date.now();
          if (pause > 0) await delay(pause, undefined, { signal });
          if (Date.now() >= start.expiresAt) break;
          const waitSec = Math.min(
            CEREMONY_WAIT_MAX_SEC,
            Math.floor((start.expiresAt - Date.now()) / 1000),
          );
          nextPollAt = Date.now() + start.pollIntervalSec * 1000;
          const timeout = (waitMs = 0) =>
            AbortSignal.any([
              signal,
              AbortSignal.timeout(
                Math.max(1, Math.min(8000 + waitMs, start.expiresAt - Date.now())),
              ),
            ]);
          let poll: PairPollResponse;
          try {
            const query = waitSec > 0 ? `?wait=${waitSec}` : '';
            poll = await api<PairPollResponse>(config, 'GET', `/pair/${start.pairingId}${query}`, {
              token: start.pollSecret,
              signal: timeout(waitSec * 1000),
            });
          } catch (error) {
            signal.throwIfAborted();
            // Network trouble, a deadline, a rate limit or a service failure
            // passes: keep polling until the code expires. Any other answer
            // is final; a session the service no longer knows has expired.
            if (transientPollError(error)) continue;
            if (error instanceof ApiError && [401, 404, 410].includes(error.status))
              return 'expired';
            throw error;
          }
          if (poll.status === 'approved') return poll;
          if (poll.status === 'expired') return 'expired';
          if (poll.status === 'aborted')
            return poll.reason === 'mismatch' ? 'mismatch' : 'cancelled';
          if (poll.status !== 'responded') continue;
          let tag: string;
          try {
            tag = initiator.answer(start.machineId, poll.response);
          } catch {
            return 'mismatch';
          }
          if (!answered && !interactive) ui.info('Code entered on a device; waiting for approval.');
          answered = true;
          update(label());
          if (poll.confirmed) continue;
          try {
            await api(config, 'POST', `/pair/${start.pairingId}/confirm`, {
              token: start.pollSecret,
              body: { tag },
              signal: timeout(),
            });
            // Sent: the next poll waits for the approval.
            nextPollAt = Date.now();
          } catch {
            signal.throwIfAborted();
            // Sent again with the same tag on the next poll.
          }
        }
        return 'expired';
      } finally {
        clearInterval(ticker);
      }
    },
    { interrupted: 'Pairing cancelled. Run greatping login to start again.' },
  );
}

/** Offers to set up agents that are here but not alerting yet. */
async function offerSetup(): Promise<number> {
  if (runningFromPackageCache()) {
    ui.info('Pairing is saved. Automatic alerts need a permanent GreatPing installation.');
    ui.next(persistentInstall('setup'));
    return 0;
  }
  const pending = HOST_IDS.map((id) => inspectHost(id, true)).filter((report) =>
    !report.plugin.present
      ? report.detection.level === 'installed' && report.hooks.status !== 'ok'
      : !['ready', 'disabled'].includes(report.plugin.status) || report.conflicts.length > 0,
  );
  if (pending.length === 0) return offerSkillUpdate();
  const names = listOf(pending.map((report) => report.host.name));
  // Never change another tool's settings without asking.
  if (!interactive) {
    ui.next(`Connect ${names} to GreatPing: ${command('greatping setup')}`);
    return 0;
  }
  print();
  ui.next(`Next, choose which agents can alert you. ${muted('Esc skips this step.')}`);
  return setup(undefined, { skill: true, remove: false, yes: false, afterLogin: true });
}

export async function logout(options: { yes?: boolean }): Promise<number> {
  const config = loadConfig();
  if (!isPaired(config)) {
    ui.info('This computer is not paired.');
    return 0;
  }
  // At a terminal, Enter keeps the pairing. Without one (a script, CI) logout
  // unpairs without asking, as it always has.
  if (
    !options.yes &&
    interactive &&
    !(await confirm('Unpair this computer? It will stop alerting your devices.', false))
  ) {
    ui.info('Still paired.');
    return process.exitCode === 130 ? 130 : 0;
  }
  const revoked = await withProgress(
    'Unpairing this computer from GreatPing',
    async (signal) => {
      let revoked = true;
      try {
        await api(config, 'DELETE', '/machine/me', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
      } catch (error) {
        // The local credential is removed either way; the server copy is revoked
        // when reachable, or can be removed in the app. One already revoked is gone.
        revoked = error instanceof ApiError && error.status === 401;
      }
      // Cancellation keeps the local credential for a safe retry.
      signal.throwIfAborted();
      updateConfig(config, () => ({ apiUrl: config.apiUrl }));
      return revoked;
    },
    {
      interrupted:
        'Unpairing interrupted. The local pairing was kept; run greatping status or retry logout.',
    },
  );
  ui.success('Unpaired. This computer no longer sends alerts.');
  if (!revoked) {
    ui.warn('GreatPing could not be reached to revoke this computer’s access.');
    ui.next('Remove this computer in the GreatPing app as well.');
  }
  return 0;
}
