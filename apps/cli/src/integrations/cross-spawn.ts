import { createRequire } from 'node:module';

type Sync = typeof import('cross-spawn').sync;

const load = createRequire(import.meta.url);

/**
 * `cross-spawn`'s synchronous spawn (it resolves Windows `.cmd` shims), loaded
 * on first use. Setup and doctor start host programs; a hook never does, and
 * should not pay for the package.
 */
export const spawnSync = ((...args: Parameters<Sync>) =>
  (load('cross-spawn') as typeof import('cross-spawn')).sync(...args)) as Sync;
