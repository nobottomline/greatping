import { runningFromPackageCache } from '../integrations/launcher';
import { command } from '../ui';
import { UsageError } from './usage';

type PersistentAction = 'setup' | 'doctor --fix';

export const persistentInstall = (action: PersistentAction): string =>
  `Run ${command('npm install -g greatping')}, then ${command(`greatping ${action}`)}.`;

/** Check before reading or changing host settings. Pairing and removal do not need a launcher. */
export function requirePersistentSetup(action: PersistentAction): void {
  if (runningFromPackageCache())
    throw new UsageError(
      null,
      'GreatPing is running from a temporary package runner cache. No settings were changed.',
      persistentInstall(action),
    );
}
