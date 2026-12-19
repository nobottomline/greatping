/**
 * Constants shared by the wire schemas and the crypto module, kept apart so
 * `crypto/` can use them without importing the schemas that import it.
 *
 * This file imports nothing, and `@greatping/protocol/constants` exposes it
 * alone: a program that must start fast (the CLI's agent hooks) reads limits,
 * header names and host ids from here without loading the schemas, `zod` or
 * the cryptography the package root pulls in. Keep it free of both.
 */

export const PROTOCOL_VERSION = '0.1.0';

/** The hosted service; the CLI and store builds use only this origin. */
export const SERVICE_ORIGIN = 'https://api.greatping.com';

/**
 * Sent with every request a computer creates: how many project commands wait
 * for it, so it fetches them at once instead of with its next hourly report.
 */
export const PROJECT_COMMANDS_HEADER = 'x-greatping-project-commands';

/**
 * Sent with every request a computer creates: its current project-label mode,
 * so a change made on a device reaches the computer with its next alert
 * instead of its next hourly report.
 */
export const PROJECT_LABELS_HEADER = 'x-greatping-project-labels';

/** Machine responses use '1' when all current devices support open ids, otherwise '0'. */
export const HOSTS_READY_HEADER = 'x-greatping-hosts-ready';
export const HOST_NOT_READY_CODE = 'host_not_ready';

export const LIMITS = {
  reportHostsMax: 64,
  silencedHostsMax: 64,
  pairingTtlSec: 15 * 60,
  linkTtlSec: 10 * 60,
  timeoutDefaultSec: 30 * 60,
  attentionTimeoutSec: 7 * 24 * 3600,
  titleMaxLength: 100,
  bodyMaxLength: 1000,
  choicesMax: 8,
  choiceMaxLength: 80,
  answerTextMaxLength: 2000,
  /** A device younger than this may only remove devices and computers added after it. */
  removalCoolingOffSec: 72 * 3600,
  /** Members of one account's manifest; far above any personal setup. */
  manifestMembersMax: 100,
  /** Maximum versions returned by one paginated `GET /v1/manifests?limit=` page. */
  manifestPageMax: 100,
  escalationWaitDefaultSec: 90,
  escalationWaitMaxSec: 3600,
  reminderDefaultSec: 5 * 60,
  reminderMaxSec: 6 * 3600,
  eventRetentionDays: 90,
  /** A finished request keeps its text and answer this long, then only its outcome remains. */
  historyRetentionDays: 7,
  /** The same with GreatPing Pro and the account's longer history turned on. */
  historyRetentionProDays: 30,
  /** While the user is at the computer, an attention alert waits this long before it is sent. */
  presenceDelayDefaultSec: 30,
  presenceDelayMaxSec: 600,
  /** Longest pause of a computer's alerts. */
  pauseMaxSec: 7 * 24 * 3600,
  projectLabelMaxLength: 60,
  /** Maximum live commands per computer, also the read and acknowledgement bound. */
  projectCommandsMax: 50,
  /**
   * A computer's activity summary counts alerts created this many days back.
   * Request rows are kept 30 days after they finish, so every alert in the
   * window is still there; never raise it past that.
   */
  activityDays: 30,
  /** The summary names a typical wait only from this many measured decisions. */
  activityMinWaits: 3,
  /**
   * Urgent alerts (docs/urgent-alerts.md): rings after the first, every
   * `urgentRepeatSec`, while a blocking alert stays unopened.
   */
  urgentRepeats: 2,
  urgentRepeatSec: 120,
  /** An account's device rings at most once in this span, whichever alert asks. */
  urgentGapSec: 90,
  /** Rings an account may make in one hour-long window. */
  urgentPerWindow: 6,
  urgentWindowSec: 3600,
  /** A ring the push service could not hand over in this time is dropped, not rung late. */
  urgentTtlSec: 60,
} as const;

export const USER_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * A typed code in any case with any separators, reduced to its symbols. Links
 * are stricter on purpose (`parseCodeLink` takes exact shapes only).
 */
export function normalizeUserCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** The common ids on distributed builds with closed host lists. */
export const BASELINE_HOSTS = [
  'claude-code',
  'codex',
  'cursor',
  'opencode',
  'pi',
  'gemini-cli',
  'cli',
  'other',
] as const;
const baselineHosts: ReadonlySet<string> = new Set(BASELINE_HOSTS);

export function isBaselineHost(id: string): boolean {
  return baselineHosts.has(id);
}

/** Catalog of hosts with known names, not an allowlist for the wire. */
export const ALERT_HOSTS = [
  'claude-code',
  'codex',
  'cursor',
  'opencode',
  'pi',
  'gemini-cli',
  'qwen-code',
  'copilot',
  'antigravity',
  'devin',
  'kimi-code',
  'qoder',
  'codebuddy',
  'trae',
  'kilo',
  'deepseek-harness',
  'vibe',
  'crush',
  'junie',
  'droid',
  'zcode',
  'trae-cli',
  'cli',
  'other',
] as const;
export type AlertHost = (typeof ALERT_HOSTS)[number];

/**
 * Catalog entries for agents, excluding the GreatPing CLI and the catch-all.
 * Silencing also accepts valid agent ids that aren't in this catalog.
 */
export const NATIVE_HOSTS = ALERT_HOSTS.filter(
  (host): host is Exclude<AlertHost, 'cli' | 'other'> => host !== 'cli' && host !== 'other',
);
export type NativeHost = (typeof NATIVE_HOSTS)[number];

/**
 * Why a native host needs the user. permission, question and input block the
 * agent until the user acts at the computer; finished and error mean it stopped
 * and waits for the next message.
 */
export const ATTENTION_REASONS = ['permission', 'question', 'input', 'finished', 'error'] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];

/**
 * The alert kinds a device can silence for one host of a computer. `finished`
 * covers `error` too: both mean the agent stopped and waits for the next message.
 */
export const SILENCEABLE_REASONS = ['permission', 'question', 'input', 'finished'] as const;
export type SilenceableReason = (typeof SILENCEABLE_REASONS)[number];

/** The silenceable kind an attention reason belongs to. */
export function silenceableReason(reason: AttentionReason): SilenceableReason {
  return reason === 'error' ? 'finished' : reason;
}

/**
 * Why the last alert a host's integration sent did not reach GreatPing, as the
 * computer recorded it. Never a server message or a payload.
 */
export const ALERT_PROBLEMS = [
  'unpaired',
  'environment_mismatch',
  'revoked',
  'network',
  'timeout',
  'rate_limited',
  'service',
  'rejected',
  'local',
] as const;
export type AlertProblem = (typeof ALERT_PROBLEMS)[number];

/**
 * Computer timings a free account may choose (docs/monetization.md). Any value
 * within the protocol's limits needs GreatPing Pro; without it, a stored value
 * that is not one of these applies as the non-zero preset.
 */
export const FREE_TIMINGS = {
  escalationWaitSec: [0, LIMITS.escalationWaitDefaultSec],
  reminderAfterSec: [null, LIMITS.reminderDefaultSec],
  presenceDelaySec: [0, LIMITS.presenceDelayDefaultSec],
} as const;
