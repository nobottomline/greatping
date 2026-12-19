import process from 'node:process';
import { spawnSync } from '../cross-spawn';

/**
 * Whether `found` is a release (no prerelease) at or after the qualified one,
 * of the same major version. Hosts with strict hook configs may refuse an
 * event name an older release does not know, so older releases and
 * prereleases are refused; later releases keep the events they had (setup
 * still validates the result where the host can). Build metadata after `+`
 * is ignored.
 */
export function atLeast(found: string, qualified: string): boolean {
  const core = found.split('+')[0] ?? '';
  if (core.includes('-')) return false;
  const [a = Number.NaN, b = Number.NaN, c = Number.NaN] = core.split('.').map(Number);
  const [x = Number.NaN, y = 0, z = 0] = qualified.split('.').map(Number);
  if (![a, b, c, x, y, z].every(Number.isInteger) || a !== x) return false;
  if (b !== y) return b > y;
  return c >= z;
}

/** Explicit setup/doctor only. Never start other CLIs in a status report or hook. */
export function checkedVersion(
  path: string | null,
  name: string,
  version: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  if (!path) return `Install ${name} ${version} or later to set up its GreatPing hooks.`;
  const result = spawnSync(path, ['--version'], {
    encoding: 'utf8',
    env: env ?? process.env,
    timeout: 5000,
    windowsHide: true,
  });
  // Do not print arbitrary host output, which could include unrelated config.
  const found = /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/.exec(
    result.status === 0 ? `${result.stdout}\n${result.stderr}` : '',
  )?.[1];
  return found && atLeast(found, version)
    ? null
    : `GreatPing hooks for ${name} require ${version} or a later ${version.split('.')[0]}.x release (${found ? `found ${found}` : 'could not confirm the installed version'}).`;
}
