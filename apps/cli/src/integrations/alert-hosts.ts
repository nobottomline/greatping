import type { AlertHost } from '@greatping/protocol';
import { profileOf } from './hosts';
import type { BuiltinHostId, HostId } from './state';

const HOSTS: Record<BuiltinHostId, AlertHost> = {
  claude: 'claude-code',
  codex: 'codex',
  gemini: 'gemini-cli',
  qwen: 'qwen-code',
  copilot: 'copilot',
  antigravity: 'antigravity',
  opencode: 'opencode',
  pi: 'pi',
  cursor: 'cursor',
};

/**
 * The alert host a host's alerts and MCP messages go out as. An account with
 * a device that cannot open a host beyond the baseline ones gets them as
 * `other` instead (`412 host_not_ready`; docs/harness-support.md).
 */
export function alertHostOf(host: HostId): AlertHost {
  return (profileOf(host)?.alertHost as AlertHost | undefined) ?? HOSTS[host as BuiltinHostId];
}
