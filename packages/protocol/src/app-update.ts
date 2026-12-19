/**
 * Store updates for the app (docs/store-updates.md).
 *
 * The app names its platform and native build number on every request; the
 * service answers with how much a newer store build matters for that build.
 * Thresholds are set by hand, per platform, only after the newer build is live
 * in that platform's store. Nothing here blocks the app: `required` is a
 * notice that cannot be dismissed, not a lock screen. A service that refuses
 * an operation an old build can no longer do safely says so per operation
 * (`426 client_outdated`).
 */

/** `app/<platform>/<build>`, like the CLI's `cli/<version>`. */
export const CLIENT_HEADER = 'x-greatping-client';

/** `recommended; build=<n>` or `required; build=<n>`; absent when the build is current. */
export const APP_UPDATE_HEADER = 'x-greatping-app-update';

export const APP_PLATFORMS = ['ios', 'android'] as const;
export type AppPlatform = (typeof APP_PLATFORMS)[number];

export const APP_UPDATE_LEVELS = ['recommended', 'required'] as const;
export type AppUpdateLevel = (typeof APP_UPDATE_LEVELS)[number];

export interface AppUpdate {
  level: AppUpdateLevel;
  /** The store build the threshold names: the one to update to, at least. */
  build: number;
}

/** Native build numbers are whole numbers that only grow (EAS remote versioning). */
const MAX_BUILD = 1_000_000_000;

/** A build number as configured or sent: digits only, no sign, no leading zero. */
export function parseBuild(value: string | null | undefined): number | null {
  if (!value || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
  const build = Number(value);
  return build <= MAX_BUILD ? build : null;
}

export function formatAppClient(platform: AppPlatform, build: number): string {
  return `app/${platform}/${build}`;
}

export function parseAppClient(
  value: string | null | undefined,
): { platform: AppPlatform; build: number } | null {
  const match = /^app\/(ios|android)\/([0-9]+)$/.exec(value ?? '');
  if (!match) return null;
  const build = parseBuild(match[2]);
  return build === null ? null : { platform: match[1] as AppPlatform, build };
}

export function formatAppUpdate(update: AppUpdate): string {
  return `${update.level}; build=${update.build}`;
}

export function parseAppUpdate(value: string | null | undefined): AppUpdate | null {
  const match = /^(recommended|required); build=([0-9]+)$/.exec(value ?? '');
  if (!match) return null;
  const build = parseBuild(match[2]);
  return build === null ? null : { level: match[1] as AppUpdateLevel, build };
}

/**
 * What a build should be told, given the per-platform thresholds: builds below
 * `required` get `required`, builds below `recommended` get `recommended`.
 * A threshold that is missing or not a build number is off.
 */
export function appUpdateFor(
  build: number,
  thresholds: { recommended?: number | null; required?: number | null },
): AppUpdate | null {
  const { recommended, required } = thresholds;
  if (required && build < required) {
    // A later recommended build is the better target to send someone to.
    return { level: 'required', build: Math.max(required, recommended ?? 0) };
  }
  if (recommended && build < recommended) return { level: 'recommended', build: recommended };
  return null;
}
