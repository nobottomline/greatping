import type { HookInput } from './events';
import { coversHookEvent, HOSTS, inspectHooks } from './host-hooks';
import type { HostId } from './state';

/**
 * Whether GreatPing's own hooks for `host` are installed and would run: then
 * an event of that host arriving through another host's hooks is a copy, and
 * its own hooks alert for it (attribution.ts). Installed but broken, switched
 * off in the host, or unreadable does not count, so no alert is lost.
 */
export function coversHost(host: HostId, input: HookInput): boolean {
  const hooks = HOSTS[host];
  if (!hooks || hooks.native) return false;
  try {
    const state = inspectHooks(hooks);
    return (
      (state.status === 'ok' || (state.status === 'outdated' && !!state.tie)) &&
      !state.disabled &&
      !state.unreadable &&
      !state.modified &&
      coversHookEvent(hooks, input)
    );
  } catch {
    return false;
  }
}
