import { codebuddy } from './codebuddy';
import { crush } from './crush';
import { deepseekHarness } from './deepseek-harness';
import { devin } from './devin';
import { droid } from './droid';
import type { ProfileHostId } from './ids';
import { junie } from './junie';
import { kilo } from './kilo';
import { kimiCode } from './kimi-code';
import { qoder } from './qoder';
import { traeCli } from './trae-cli';
import type { HostProfile } from './types';
import { vibe } from './vibe';
import { zcode } from './zcode';

/** Every host added through a profile, by id (hosts/ids.ts). */
const profiles = {
  codebuddy,
  junie,
  droid,
  zcode,
  'trae-cli': traeCli,
  kilo,
  'deepseek-harness': deepseekHarness,
  crush,
  qoder,
  devin,
  'kimi-code': kimiCode,
  vibe,
} satisfies Record<ProfileHostId, HostProfile>;

export const PROFILES: Record<ProfileHostId, HostProfile> = profiles;
export type NativeProfileId = {
  [Id in ProfileHostId]: (typeof profiles)[Id] extends { native: object } ? Id : never;
}[ProfileHostId];

export function profileOf(id: string): HostProfile | undefined {
  return Object.hasOwn(PROFILES, id) ? PROFILES[id as ProfileHostId] : undefined;
}

export function observerExit(host: string, event: string | undefined): 0 | 1 {
  const codes = profileOf(host)?.observerExit;
  return event && codes && Object.hasOwn(codes, event) ? (codes[event] ?? 0) : 0;
}

/** Profiles as entries of a table keyed by host id. */
export function fromProfiles<T>(pick: (profile: HostProfile) => T | undefined): Record<string, T> {
  return Object.fromEntries(
    Object.values(PROFILES).flatMap((profile) => {
      const value = pick(profile);
      return value === undefined ? [] : [[profile.id, value]];
    }),
  );
}
