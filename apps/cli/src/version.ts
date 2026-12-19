import { createRequire } from 'node:module';
import { atLeast, isRelease } from '../../../plugins/shared/semver.mjs';

// package.json ships with the npm package and sits one level above both
// src/ (development) and dist/ (published), so this resolves in either.
const pkg = createRequire(import.meta.url)('../package.json') as {
  version: string;
  engines: { node: string };
};

export const VERSION = pkg.version;
export const MIN_NODE_VERSION = pkg.engines.node.replace(/^>=/, '');

/** Keep hook launchers and the CLI's startup check aligned with the npm contract: a Node release. */
export function supportsNodeVersion(version: string): boolean {
  return isRelease(version) && atLeast(version, MIN_NODE_VERSION);
}
