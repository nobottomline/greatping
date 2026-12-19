/**
 * Zero-dependency capability constants printed by `greatping adapter-capabilities`,
 * kept separate from `native-adapters.ts` and `runner.ts` so probing never loads
 * `zod`, `jsonc-parser`, `smol-toml`, or the full host profile table.
 */
export const BUILTIN_NATIVE_HOSTS = ['opencode', 'pi', 'cursor'] as const;
export const PROFILE_NATIVE_HOSTS = ['kilo', 'deepseek-harness'] as const;
export const NATIVE_HOST_IDS = [...BUILTIN_NATIVE_HOSTS, ...PROFILE_NATIVE_HOSTS] as const;

/** Native adapters hand over their remaining events this way when the host stops. */
export const HOOK_BATCH_CAPABILITY = 'hook-batch';
