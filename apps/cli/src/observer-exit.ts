/**
 * Synchronous, zero-dependency fallback exit code for `greatping hook`.
 *
 * Used when Node.js is too old or the CLI's own modules fail to load, so
 * a broken installation still returns a host's no-decision code (Junie
 * interprets exit 0 on PermissionRequest as approval and requires 1).
 */
export function hookFallbackExit(args: readonly string[]): number {
  let host: string | undefined;
  let event: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--') break;
    if (arg === '--event') {
      event = args[i + 1];
      i++;
      continue;
    }
    if (arg.startsWith('--event=')) {
      event = arg.slice('--event='.length);
      continue;
    }
    if (arg === '--host') {
      host = args[i + 1];
      i++;
      continue;
    }
    if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
      continue;
    }
    if (arg === 'junie') {
      host = 'junie';
      continue;
    }
    if (!arg.startsWith('-') && !host) {
      host = arg;
    }
  }
  return host === 'junie' && event === 'PermissionRequest' ? 1 : 0;
}
