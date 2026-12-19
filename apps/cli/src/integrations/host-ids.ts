import { PROFILE_HOST_IDS } from './hosts/ids';
import type { HostId } from './state';

export const HOST_IDS: HostId[] = [
  'claude',
  'codex',
  'antigravity',
  'gemini',
  'qwen',
  'copilot',
  'opencode',
  'pi',
  'cursor',
  ...PROFILE_HOST_IDS,
];
