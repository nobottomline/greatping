import type { MachineMeResponse } from '@greatping/protocol';
import { ApiError } from '../api';
import { type Config, isPaired, loadConfig, pairingProblem } from '../config';
import { clock } from '../duration';
import {
  HOST_IDS,
  type HostReport,
  hostIntegrations,
  inspectHosts,
  pluginDiagnostics,
  toHostIntegration,
} from '../integrations';
import { HOSTS } from '../integrations/host-hooks';
import { readMachine } from '../operations';
import { reportMachine } from '../report';
import { color, command, muted, plain, print, spinner, ui } from '../ui';
import { hostNote, hostSummary } from './setup';

export async function status(options: { json?: boolean }): Promise<number> {
  const config = loadConfig();
  // Every host is inspected once; the views below share it.
  const reports = inspectHosts(true);
  const claudeReport = reports.find((report) => report.host.id === 'claude') as HostReport;
  // Kept for scripts written against earlier versions; `integrations` has the detail.
  const claude =
    toHostIntegration(claudeReport).hooks !== 'off'
      ? 'installed'
      : claudeReport.detection.level === 'installed'
        ? 'not-installed'
        : 'not-detected';
  const integrations = hostIntegrations(true, reports);
  const plugins = pluginDiagnostics(true, reports);

  if (!isPaired(config)) {
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify({ paired: false, server: config.apiUrl, pairingProblem: pairingProblem(config), claudeHooks: claude, integrations, plugins })}\n`,
      );
    } else {
      // Agents set up before pairing are shown too; they alert once paired.
      ui.heading('Status');
      ui.rows([
        ['Pairing', `${color.yellow('not paired')} ${muted('— greatping login')}`],
        ...agentRows(reports),
      ]);
      print();
      ui.next(`Run ${command('greatping login')} to pair it with your GreatPing devices.`);
      print();
    }
    return 1;
  }

  const controller = new AbortController();
  let exitCode = 0;
  const interrupt = () => {
    exitCode = 130;
    controller.abort();
  };
  const terminate = () => {
    exitCode = 143;
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const progress = options.json ? undefined : spinner('Checking status in GreatPing');
  let me: MachineMeResponse | null = null;
  let problem: string | null = null;
  let revoked = false;
  try {
    const reported = reportMachine(config, controller.signal);
    try {
      me = await readMachine(config, controller.signal);
    } catch (error) {
      problem = error instanceof Error ? error.message : 'Could not check the pairing.';
      revoked = error instanceof ApiError && error.status === 401;
    }
    await reported;
  } finally {
    progress?.stop();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }

  if (exitCode) {
    if (!options.json) ui.warn('Status check interrupted.');
    return exitCode;
  }
  if (revoked && options.json) {
    process.stdout.write(
      `${JSON.stringify({ paired: false, revoked: true, server: config.apiUrl })}\n`,
    );
    return 1;
  }

  const reloaded = loadConfig({ protect: false });
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        paired: true,
        pairingProblem: pairingProblem(reloaded),
        server: reloaded.apiUrl,
        machine: me?.machine ?? { id: reloaded.machineId },
        devices: me?.devices.map((d) => ({ name: d.name, type: d.type, mode: d.mode })) ?? null,
        alertsPausedUntil: me?.machine.alertsPausedUntil ?? null,
        claudeHooks: claude,
        integrations,
        plugins,
        keys:
          reloaded.keys && reloaded.manifest
            ? {
                manifestVersion: reloaded.manifest.version,
                // The phone shows this computer as waiting until it has the final tag.
                confirmation: reloaded.pendingCeremonyTag ? 'pending' : 'sent',
              }
            : null,
        // Questions, messages, project names and answers are sealed end to end.
        encryption: reloaded.keys && reloaded.manifest ? 'end-to-end' : null,
        error: problem,
      })}\n`,
    );
    return problem ? 1 : 0;
  }

  ui.heading('Status');
  const label = { first: 'alerted first', standard: '', backup: 'backup', off: 'off' };
  const devices = me
    ? me.devices
        .map((d) =>
          label[d.mode] ? `${plain(d.name)} ${muted(`(${label[d.mode]})`)}` : plain(d.name),
        )
        .join(', ') || muted('none')
    : muted('unknown');
  const paused = me?.machine.alertsPausedUntil ?? null;
  const hostRows = agentRows(reports);
  ui.rows([
    ['Computer', me ? plain(me.machine.name) : muted('unknown')],
    ['Devices', devices],
    ['Keys', keysSummary(reloaded)],
    ...(paused
      ? [
          [
            'Alerts',
            `${color.yellow(`paused until ${clock(paused)}`)} ${muted('— greatping resume')}`,
          ] as [string, string],
        ]
      : []),
    ...hostRows,
  ]);
  print();
  if (problem) {
    ui.error(
      problem,
      problem.includes('no longer paired')
        ? 'Run greatping logout, then greatping login.'
        : undefined,
    );
    print();
    return 1;
  }
  return 0;
}

/** One row per agent found or set up, with a note row where the agent itself must act. */
function agentRows(reports?: HostReport[]): Array<[string, string]> {
  const byId = reports ? new Map(reports.map((report) => [report.host.id, report])) : null;
  const rows = HOST_IDS.flatMap((id): Array<[string, string]> => {
    const report = byId?.get(id);
    const summary = hostSummary(id, report);
    if (!summary) return [];
    const note = hostNote(id, report);
    return note
      ? [
          [HOSTS[id].name, summary],
          ['', note],
        ]
      : [[HOSTS[id].name, summary]];
  });
  return rows.length ? rows : [['Agents', muted('none found — greatping setup')]];
}

/** Whether this computer holds keys its devices vouched for (docs/device-keys.md). */
function keysSummary(config: Config): string {
  if (!config.keys || !config.manifest)
    return `${color.yellow('none')} ${muted('— paired with an earlier version; greatping logout, then greatping login')}`;
  const verified = `verified, alert content encrypted to your devices ${muted(`(account manifest v${config.manifest.version})`)}`;
  return config.pendingCeremonyTag
    ? `${verified} ${color.yellow('· confirmation not sent to your phone yet')} ${muted('— greatping login')}`
    : verified;
}
