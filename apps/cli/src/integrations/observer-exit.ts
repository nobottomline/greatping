/**
 * Non-zero no-decision exit codes for hook hosts that treat exit 0 as approval
 * (Junie CLI PermissionRequest requires exit 1). Kept free of host profile
 * imports so `fast-commands.ts` can resolve exit codes without loading the
 * full profile table.
 */
export const OBSERVER_EXITS: Readonly<Record<string, Readonly<Record<string, 1>>>> = {
  junie: { PermissionRequest: 1 },
};

export function observerExit(host: string, event: string | undefined): 0 | 1 {
  const codes = Object.hasOwn(OBSERVER_EXITS, host) ? OBSERVER_EXITS[host] : undefined;
  return event && codes && Object.hasOwn(codes, event) ? (codes[event] ?? 0) : 0;
}
