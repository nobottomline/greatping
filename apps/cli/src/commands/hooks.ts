import { loadConfig } from '../config';
import { HOST_IDS, inspectHost, relevant } from '../integrations';
import { HOSTS, installHooks, uninstallHooks } from '../integrations/host-hooks';
import { launcherFor } from '../integrations/launcher';
import { nativeHost } from '../integrations/native-adapters';
import { reportMachineWithProgress } from '../report';
import { muted, print, ui } from '../ui';
import { requirePersistentSetup } from './persistent-setup';
import { hostSummary, parseHost } from './setup';
import { UsageError } from './usage';

/**
 * Hooks only, host by host. `greatping setup` is the usual way; this stays for
 * scripts and for turning finished-turn alerts on or off.
 */
export async function hooks(
  action: string | undefined,
  target: string | undefined,
  options: { finished?: boolean },
): Promise<number> {
  if (action === 'status' || action === undefined) {
    ui.heading('Hooks');
    const rows = HOST_IDS.flatMap((id): Array<[string, string]> => {
      const summary = hostSummary(id);
      return summary ? [[HOSTS[id].name, summary]] : [];
    });
    if (rows.length > 0) ui.rows(rows);
    else ui.info('No supported agent was found for this user.');
    print();
    return 0;
  }
  const only = parseHost(target, 'hooks');
  if (only && nativeHost(only))
    throw new UsageError('hooks', `Use greatping setup ${only} for its native adapter.`);
  if (action === 'install') requirePersistentSetup('setup');
  const ids = only
    ? [only]
    : HOST_IDS.filter((id) => {
        if (nativeHost(id)) return false;
        const report = inspectHost(id);
        // Installing writes the host's settings: only where the host is, or
        // to repair hooks already there; removal reaches everything set up.
        return action === 'install'
          ? report.detection.level === 'installed' || report.directHooks
          : relevant(report);
      });
  if (action === 'install') {
    if (ids.length === 0) {
      ui.info('No supported agent was found for this user.');
      return 0;
    }
    for (const id of ids) {
      const host = HOSTS[id];
      if (inspectHost(id, true).plugin.status !== 'absent') {
        ui.error(
          `${host.name} has a native plugin registration. Use greatping setup ${id} to configure it; remove the plugin through its owner before installing direct hooks.`,
        );
        return 1;
      }
    }
    for (const id of ids) {
      const host = HOSTS[id];
      const current = inspectHost(id).hooks;
      // Codex's hooks alert for finished turns and its questions together, as
      // in setup, so they always include them. Finished turns are on by
      // default for every other agent but Claude Code.
      const finished =
        id === 'codex'
          ? true
          : (options.finished ?? (current.status === 'off' ? id !== 'claude' : current.finished));
      installHooks(host, launcherFor(id), finished);
      ui.success(`${host.name} will alert your devices when it needs you.`);
      ui.next(muted(host.activation));
    }
    ui.next(muted('Alerts are generic; question text and commands stay on this computer.'));
    await reportMachineWithProgress(loadConfig());
    return 0;
  }
  if (action === 'uninstall') {
    for (const id of ids) {
      const host = HOSTS[id];
      if (uninstallHooks(host)) ui.success(`Removed the GreatPing hooks from ${host.name}.`);
      else ui.info(`No GreatPing hooks were installed in ${host.name}.`);
    }
    await reportMachineWithProgress(loadConfig());
    return 0;
  }
  throw new UsageError('hooks', `Unknown action "${action}". Use install, uninstall or status.`);
}
