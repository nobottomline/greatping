/**
 * Hosts added through a profile (hosts/<id>.ts) rather than a hand-written
 * entry in every table. Adding one: its id here, its profile file, and its
 * line in hosts/index.ts (docs/harness-support.md, "Host profile registry").
 */
export const PROFILE_HOST_IDS = [
  'codebuddy',
  'junie',
  'droid',
  'zcode',
  'trae-cli',
  'kilo',
  'deepseek-harness',
  'crush',
  'qoder',
  'devin',
  'kimi-code',
  'vibe',
] as const;
export type ProfileHostId = (typeof PROFILE_HOST_IDS)[number];

export function isProfileHost(value: string): value is ProfileHostId {
  return (PROFILE_HOST_IDS as readonly string[]).includes(value);
}
