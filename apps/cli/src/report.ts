import type { MachineMeResponse } from '@greatping/protocol';
import { api, wideReports } from './api';
import { type Config, isPaired } from './config';
import { sealProjects, syncProjectCommands } from './content';
import { describeMachine } from './describe';
import { cachedProjectLabels, rememberProjectLabels } from './identity';
import { integrationDescription } from './integrations';
import { confirmPendingCeremony, followManifest, type ManifestState } from './keys';
import { withProgress } from './progress';
import { VERSION } from './version';

export function currentDescription(config?: Config) {
  // Without a pairing (including /pair/start) use the legacy report bounds.
  return describeMachine(
    { cliVersion: VERSION, ...integrationDescription() },
    config && wideReports(config),
  );
}

/**
 * Refreshes the description shown on devices and the computer's settings that
 * hooks apply locally (project labels). Best effort and silent.
 * `prepareMs` bounds the steps before the report itself (a hook's expedited
 * report): a slow service there cannot keep the report from going out, which
 * then has its own time.
 */
export async function reportMachine(
  config: Config,
  signal?: AbortSignal,
  options: { prepareMs?: number } = {},
): Promise<boolean> {
  if (!isPaired(config)) return false;
  let reported = false;
  const within = (ms: number, outer = signal) =>
    outer ? AbortSignal.any([outer, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  try {
    signal?.throwIfAborted();
    const prepare = options.prepareMs ? within(options.prepareMs) : signal;
    let manifest: ManifestState = { status: 'none' };
    try {
      await confirmPendingCeremony(config, prepare);
      // Report the manifest version this computer verified, so devices notice
      // a server that stopped showing it their changes.
      manifest = await followManifest(config, prepare);
      prepare?.throwIfAborted();
      // Renames and hides a device queued first, so the project list sent
      // below already carries them; otherwise the app would show the old name
      // until the next report. It follows the manifest again right before
      // taking them: a device removed meanwhile must not have its commands applied.
      await syncProjectCommands(config, within(3000, prepare)).catch(() => 0);
    } catch (error) {
      // Only running out of the preparation's time lets the report go on.
      if (!prepare?.aborted || signal?.aborted) throw error;
    }
    signal?.throwIfAborted();
    // In Folder name mode, the recent projects, sealed, so devices can list and rename them.
    const projectsEnvelope =
      manifest.status === 'current' && cachedProjectLabels() === 'folder'
        ? await sealProjects(config).catch(() => null)
        : null;
    await api(config, 'PATCH', '/machine/me', {
      body: {
        ...currentDescription(config),
        // The version the projects were sealed to: a hook running meanwhile
        // may have saved a newer one than this report followed.
        ...(manifest.status === 'current'
          ? { manifestVersion: projectsEnvelope?.manifest ?? manifest.version }
          : {}),
        ...(projectsEnvelope ? { projectsEnvelope } : {}),
      },
      signal: within(3000),
    });
    reported = true;
    const me = await api<MachineMeResponse>(config, 'GET', '/machine/me', {
      signal: within(3000),
    });
    rememberProjectLabels(me.machine.projectLabels);
  } catch {
    // The description is informational; it must never fail a command.
  }
  return reported;
}

/** Explicit CLI flows show the best-effort refresh; background hooks remain silent. */
export async function reportMachineWithProgress(config: Config): Promise<void> {
  if (!isPaired(config)) return;
  await withProgress(
    'Syncing computer settings with GreatPing',
    (signal) => reportMachine(config, signal),
    {
      interrupted:
        'Synchronization interrupted. Local settings were kept; run greatping status to refresh.',
    },
  );
}
