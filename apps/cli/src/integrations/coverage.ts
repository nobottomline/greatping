import type { AttentionReason, HostCoverage } from '@greatping/protocol';
import type { ClaudeAlert } from './events';
import { fromProfiles } from './hosts';
import type { ProfileHostId } from './hosts/ids';
import type { HostId } from './state';

type Gate = ClaudeAlert | 'finished';
export interface Signal {
  event: string;
  gate?: Gate;
  sinceMajor?: number;
}
export type Signals = Partial<Record<AttentionReason, Signal>>;

// The events that open alerts, not the events that only close them. These
// mirror events.ts, plus the reasons OpenCode and Pi pass to nativeSteps.
// Antigravity's permission is ask_permission, not a native tool approval.
const SIGNALS: Record<HostId, Signals> = {
  ...(fromProfiles((profile) => profile.signals) as Record<ProfileHostId, Signals>),
  claude: {
    question: { event: 'PreToolUse', gate: 'questions' },
    permission: { event: 'PermissionRequest', gate: 'permissions' },
    input: { event: 'Notification', gate: 'tool-input' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  codex: {
    question: { event: 'PreToolUse', gate: 'finished' },
    finished: { event: 'Stop', gate: 'finished' },
  },
  gemini: {
    question: { event: 'Notification', gate: 'questions' },
    permission: { event: 'Notification', gate: 'permissions' },
    finished: { event: 'AfterAgent', gate: 'finished' },
  },
  qwen: {
    question: { event: 'PermissionRequest' },
    permission: { event: 'PermissionRequest' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'StopFailure', gate: 'finished' },
  },
  copilot: {
    permission: { event: 'notification' },
    input: { event: 'notification' },
    finished: { event: 'agentStop', gate: 'finished' },
  },
  antigravity: {
    question: { event: 'PreToolUse', gate: 'questions' },
    permission: { event: 'PreToolUse', gate: 'permissions' },
    finished: { event: 'Stop', gate: 'finished' },
    error: { event: 'Stop', gate: 'finished' },
  },
  opencode: {
    question: { event: 'PromptOpen' },
    permission: { event: 'PromptOpen' },
    // OpenCode 2 also forwards non-question forms as native prompt events.
    input: { event: 'form.created', sinceMajor: 2 },
    finished: { event: 'Finished', gate: 'finished' },
  },
  pi: {
    question: { event: 'PromptOpen' },
    permission: { event: 'PromptOpen' },
    input: { event: 'PromptOpen' },
    finished: { event: 'Finished', gate: 'finished' },
  },
  cursor: {
    finished: { event: 'stop', gate: 'finished' },
  },
};

const CHOICES: Partial<Record<AttentionReason, ClaudeAlert>> = {
  question: 'questions',
  permission: 'permissions',
  input: 'tool-input',
};

export function supportedPromptAlerts(id: HostId): ClaudeAlert[] {
  return (Object.keys(SIGNALS[id]) as AttentionReason[]).flatMap((reason) => {
    const choice = CHOICES[reason];
    return choice ? [choice] : [];
  });
}

export interface AlertOptions {
  alerts: readonly ClaudeAlert[];
  finished: boolean;
}

export function hostCoverage(
  id: HostId,
  optionsForEvent: (event: string) => AlertOptions | undefined,
  hostMajor?: number,
): HostCoverage {
  const coverage: HostCoverage = {};
  for (const reason of REASONS) {
    const signal = SIGNALS[id][reason];
    if (
      !signal ||
      (signal.sinceMajor && hostMajor !== undefined && hostMajor < signal.sinceMajor)
    ) {
      coverage[reason] = 'unsupported';
      continue;
    }
    if (signal.sinceMajor && hostMajor === undefined) continue;
    const options = optionsForEvent(signal.event);
    const enabled =
      options &&
      (signal.gate === 'finished'
        ? options.finished
        : !signal.gate || options.alerts.includes(signal.gate));
    coverage[reason] = enabled ? 'on' : 'off';
  }
  return coverage;
}

const WORDS = {
  question: 'questions',
  permission: 'permissions',
  input: 'tool input',
  finished: 'finished turns',
  error: 'turn errors',
} satisfies Record<AttentionReason, string>;
const REASONS = Object.keys(WORDS) as AttentionReason[];

export function coverageWords(id: HostId, coverage: HostCoverage): string[] {
  return [
    ...new Set(
      REASONS.filter((reason) => coverage[reason] === 'on').map((reason) => {
        if (id === 'pi' && CHOICES[reason]) return 'extension dialogs';
        if (reason === 'input' && id === 'copilot') return 'input forms';
        if (reason === 'input' && id === 'opencode') return 'input forms (OpenCode 2)';
        if (id === 'antigravity' && reason === 'permission') return 'permission requests';
        return WORDS[reason];
      }),
    ),
  ];
}

export function alertWords(
  id: HostId,
  alerts: ClaudeAlert[],
  finished: boolean,
  hostMajor?: number,
): string[] {
  return coverageWords(
    id,
    hostCoverage(id, () => ({ alerts, finished }), hostMajor),
  );
}
