export interface ParsedVersion {
  core: [string, string, string];
  prerelease: string[];
  build: string | null;
}
export const MIN_CLI: string;
export const CLI_BELOW: string;
export function parseVersion(value: unknown): ParsedVersion | null;
export function compareVersions(a: ParsedVersion, b: ParsedVersion): -1 | 0 | 1;
export function atLeast(actual: unknown, minimum: string): boolean;
export function isRelease(version: unknown): boolean;
export function compatibleCli(version: unknown): boolean;
