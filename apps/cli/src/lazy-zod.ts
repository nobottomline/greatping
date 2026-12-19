import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
let loaded: typeof import('zod') | undefined;

/**
 * `zod`, loaded on first use. An agent hook starts a process for every event
 * and most of them end before they read a file that needs a schema: the
 * package is a large part of what a hook would otherwise load. Whoever
 * validates calls this where it validates, never at the top of a module.
 */
export const zod = (): typeof import('zod') => (loaded ??= load('zod') as typeof import('zod'));

/**
 * Schemas built on first use: `schemas(z => …)` returns a getter that loads
 * `zod` and builds them the first time it is called, and only then.
 */
export function lazySchemas<T extends object>(build: (z: typeof import('zod').z) => T): () => T {
  let built: T | undefined;
  return () => (built ??= build(zod().z));
}
