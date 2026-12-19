/** The shared grouped hook shape, before the host validates its handler types. */
export function isGroupedHook(value: unknown): value is { hooks: unknown[] } {
  if (!value || typeof value !== 'object') return false;
  const group = value as { hooks?: unknown; matcher?: unknown };
  return Array.isArray(group.hooks) && (group.matcher == null || typeof group.matcher === 'string');
}
