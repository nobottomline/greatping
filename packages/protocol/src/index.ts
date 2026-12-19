import { z } from 'zod';
import {
  ALERT_PROBLEMS,
  type AlertHost,
  type AlertProblem,
  ATTENTION_REASONS,
  type AttentionReason,
  LIMITS,
  SILENCEABLE_REASONS,
  type SilenceableReason,
} from './constants';
import type { CeremonyApproval, CeremonyResponse } from './crypto/ceremony';
import {
  CATEGORY_HINTS,
  type CategoryHint,
  type Envelope,
  envelopeSchema,
  memberIdSchema,
  opaqueIdSchema,
} from './crypto/envelope';
import type { MemberKeys } from './crypto/keys';
import { hostIdSchema, silenceableHostIdSchema } from './host-id';

export * from './app-update';
export * from './constants';
export type { CeremonyApproval, CeremonyResponse } from './crypto/ceremony';
export {
  CATEGORY_HINTS,
  type CategoryHint,
  type Envelope,
  type EnvelopePurpose,
} from './crypto/envelope';
export { hostIdSchema, silenceableHostIdSchema } from './host-id';
export * from './links';

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

export type DevicePlatform = 'ios' | 'android';
export type DeviceType = 'phone' | 'tablet';
export type MachinePlatform = 'darwin' | 'linux' | 'win32' | 'other';

/** Coarse network location from the edge. Raw IP addresses are never stored. */
export interface Place {
  city: string | null;
  country: string | null;
  /** Network operator, e.g. "Comcast Cable" (ASN organisation). */
  network: string | null;
}

/**
 * Which alerts a device wants, independent of the computer that sends them:
 * decision: a native prompt blocks the agent; finished: the agent stopped;
 * question: an explicit GreatPing question; notice: a message.
 */
export type AlertCategory = 'decision' | 'finished' | 'question' | 'notice';
export const ALERT_CATEGORIES: readonly AlertCategory[] = [
  'decision',
  'finished',
  'question',
  'notice',
];

export function reasonCategory(reason: AttentionReason): 'decision' | 'finished' {
  return reason === 'finished' || reason === 'error' ? 'finished' : 'decision';
}

/** Whether a computer sends project labels with its alerts. */
export type ProjectLabels = 'folder' | 'hidden';

export type NotificationState = 'enabled' | 'denied' | 'unavailable' | 'unknown';

/**
 * A daily window, in minutes after local midnight, when a device is not
 * notified. `start > end` spans midnight (22:00 to 07:00). With
 * `allowDecisions`, an agent waiting for an approval or answer, and an
 * explicit question, still notify.
 */
export interface QuietHours {
  start: number;
  end: number;
  allowDecisions: boolean;
}

export interface Device {
  id: string;
  name: string;
  platform: DevicePlatform;
  type: DeviceType;
  model: string | null;
  osVersion: string | null;
  appVersion: string | null;
  /** Absent on Workers before device capability reporting. */
  openHostIds?: boolean;
  notifications: NotificationState;
  hasPushToken: boolean;
  appLock: boolean | null;
  alertCategories: AlertCategory[];
  breakThroughFocus: boolean;
  /**
   * The device rings with the urgent sound when a blocking alert stays
   * unopened (docs/urgent-alerts.md). Absent from servers before urgent alerts.
   */
  urgentAlerts?: boolean;
  /** Push notifications on this device include project labels. */
  projectsInNotifications: boolean;
  /**
   * Push notifications on this device name the computer an alert came from:
   * under the title when the account has several, and as the title of the
   * command's own alerts. Off, they never name it. Absent from servers before
   * Computer Names.
   */
  computersInNotifications?: boolean;
  /** When this device stays silent; alerts still reach its inbox. */
  quietHours: QuietHours | null;
  /**
   * Until when this device's notifications are paused; null when they are not.
   * Alerts still reach its inbox, and security notices are never paused.
   */
  alertsPausedUntil: number | null;
  /**
   * The device that paused this one from elsewhere in the account, while the
   * pause lasts; null when the device paused itself or is not paused. Absent
   * from servers before remote pauses.
   */
  alertsPausedBy?: string | null;
  /** IANA time zone the device last reported; quiet hours follow it. */
  timeZone: string | null;
  approvedByDeviceId: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  lastPlace: Place | null;
  /** When this device may remove devices and computers that joined before it. */
  seniorAt: number;
  /** This device's final ceremony tag `D` after it was linked (docs/pairing-v2.md); null before. */
  ceremonyTag: string | null;
}

/**
 * An agent host on a computer as the CLI last saw it. The computer reports this
 * about itself; it is informational and grants nothing.
 */
export interface HostIntegration {
  /** A protocol host id, e.g. "claude-code" or "qwen-code". */
  id: string;
  /**
   * Automatic alerts from the host's hooks: `ok` when installed and pointing at a
   * working GreatPing, `broken` when installed but unable to run, `off` otherwise.
   */
  hooks: 'ok' | 'broken' | 'off';
  /** Hooks also alert when the agent finishes a turn and waits for the next message. */
  finished: boolean;
  /** GreatPing's MCP tools (ask_user, notify) are registered with the host. */
  mcp: boolean;
  /** The GreatPing skill is installed for the host. */
  skill: boolean;
  /** Last time one of the host's GreatPing hooks ran on the computer. */
  lastHookAt: number | null;
  /*
   * Detail from newer CLIs; each field is absent from older ones and means
   * "unknown" then. Paths, commands and error text never travel here.
   */
  /** How GreatPing is connected: hooks in the host's settings, a host plugin, or a native adapter. */
  integration?: HostIntegrationKind | undefined;
  /**
   * Which attention alerts the installed integration raises, by reason:
   * `on`, `off` (the host could, but this installation does not) or
   * `unsupported` (the host offers no event for it).
   */
  coverage?: HostCoverage | undefined;
  /** GreatPing's MCP tools: registered and working, registered but broken, or not registered. */
  mcpState?: 'ok' | 'broken' | 'off' | undefined;
  /**
   * Turned off inside the host (Gemini CLI `/hooks`, a disabled plugin). `hooks`
   * is then `broken`, so apps that predate this field never call it working.
   */
  disabled?: boolean | undefined;
  /**
   * The last alert the integration sent: accepted by GreatPing, or why it did
   * not reach it. Acceptance is not delivery to a device.
   */
  lastAlert?: HostAlertAttempt | null | undefined;
  /**
   * The host's command or app was found on the computer. False for a host
   * GreatPing is set up for whose own program is missing (removed, or only
   * another product's folder), so devices can suggest removing the setup.
   */
  installed?: boolean | undefined;
}

export type HostIntegrationKind = 'hooks' | 'plugin' | 'adapter';
export type HostCoverageState = 'on' | 'off' | 'unsupported';
export type HostCoverage = { [R in AttentionReason]?: HostCoverageState | undefined };

export interface HostAlertAttempt {
  at: number;
  outcome: 'accepted' | 'failed';
  problem: AlertProblem | null;
}

/**
 * Alert kinds silenced for each host of a computer, shared by every device of
 * the account like the computer's timings. A silenced attention alert is still
 * listed, but alerts nobody; explicit questions, messages and security notices
 * are never silenced.
 */
export type SilencedAlerts = Partial<Record<string, SilenceableReason[]>>;

export interface Machine {
  id: string;
  name: string;
  platform: MachinePlatform;
  osVersion: string | null;
  arch: string | null;
  cliVersion: string | null;
  /** Host integrations installed on the computer, e.g. "claude-code". */
  integrations: string[];
  /** Per-host detail reported by newer CLIs; empty for older ones. */
  hosts: HostIntegration[];
  /**
   * Hosts installed on the computer that GreatPing is not set up for, by
   * protocol id. Kept out of `hosts`, so apps that predate it never list them.
   * Absent from servers and CLIs before it.
   */
  availableHosts?: string[];
  /**
   * Alert kinds silenced per host (`SilencedAlerts`). Always present on servers
   * that support silencing, so an app offers the switches only when it is.
   */
  silencedAlerts?: SilencedAlerts;
  pairedByDeviceId: string | null;
  createdAt: number;
  lastSeenAt: number | null;
  lastPlace: Place | null;
  /** Seconds before Standard devices are alerted; 0 alerts them immediately. */
  escalationWaitSec: number;
  /** Seconds after the escalation before a reminder; null turns reminders off. */
  reminderAfterSec: number | null;
  /** Seconds an attention alert waits while the user is at the computer; 0 sends it at once. */
  presenceDelaySec: number;
  /** Until when the computer's alerts are paused; null when they are not. */
  alertsPausedUntil: number | null;
  /** Whether the computer labels its alerts with the project's folder name. */
  projectLabels: ProjectLabels;
  lastAlertAt: number | null;
  alertsLast7Days: number;
  /** The computer's final ceremony tag `D` after pairing (docs/pairing-v2.md); null before. */
  ceremonyTag: string | null;
  /** The manifest version the computer last reported using; null if it has not. */
  manifestVersion: number | null;
  /**
   * A demo computer hosted by the service (docs/demo-computer.md). It takes no
   * place of the plan's computer limit. Absent from servers before it.
   */
  demo?: boolean;
}

/**
 * How one computer reaches one device.
 * - first: alerted immediately
 * - standard: alerted after the computer's escalation wait (or immediately without a first device)
 * - backup: alerted by the reminder, or at once when no first or standard device
 *   can take an alert that escalates (paused, quiet hours, notifications off)
 * - off: never notified; the request still appears in the inbox
 */
export const ROUTE_MODES = ['first', 'standard', 'backup', 'off'] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];

export interface Route {
  machineId: string;
  deviceId: string;
  mode: RouteMode;
}

export type AccountEventType =
  | 'account.created'
  | 'device.linked'
  | 'device.removed'
  | 'device.left'
  | 'machine.paired'
  | 'machine.removed'
  | 'machine.unpaired'
  | 'machine.renamed'
  | 'device.renamed'
  | 'routing.changed';

/**
 * Event types added after the first app builds. Builds before them crash on a
 * type they do not know, so `GET /events` lists these only to a client that
 * names them in `include` (docs/compatibility.md). A new type joins this list.
 */
export const OPT_IN_EVENT_TYPES = ['device.renamed'] as const satisfies readonly AccountEventType[];
export type OptInEventType = (typeof OPT_IN_EVENT_TYPES)[number];

/** Security activity: membership and routing changes, kept for 90 days. */
export interface AccountEvent {
  id: string;
  type: AccountEventType;
  actorDeviceId: string | null;
  actorMachineId: string | null;
  /** Name of the acting device or computer at the time of the event. */
  actorName: string | null;
  subjectId: string | null;
  subjectName: string | null;
  detail: string | null;
  place: Place | null;
  createdAt: number;
}

/** A decrypted answer (`answer` envelope payload). */
export interface Answer {
  choice?: string;
  text?: string;
}

export type RequestStatus = 'pending' | 'answered' | 'cancelled' | 'expired' | 'resolved';
export type EscalationStage = 'primary' | 'all' | 'reminder' | 'done';

export type RequestKind = 'attention' | 'ask' | 'notify';

/**
 * A project an alert belongs to: an opaque key of its root. Its label travels
 * only inside the envelope (docs/e2e-encryption.md).
 */
export interface ProjectRef {
  key: string;
}

export type PauseReason = 'computer' | 'agent';

export interface PingRequest {
  id: string;
  accountId: string;
  machineId: string;
  machineName: string;
  /**
   * attention: a native host prompt or a finished turn, observed by a hook;
   * ask: an explicit GreatPing question; notify: an explicit message.
   */
  kind: RequestKind;
  category: AlertCategory;
  host: string;
  /** Why the host needs the user; attention alerts only. */
  reason: AttentionReason | null;
  /** Opaque id of the host's chat session; one open attention alert per thread. */
  thread: string | null;
  project: ProjectRef | null;
  /** Questions: which notification buttons fit, the only plaintext about the choices. */
  hint: CategoryHint | null;
  /**
   * The content, sealed by the computer to the account's devices: the text of
   * a question or message, its choices, and the project label. Null for an
   * attention alert without a label, and once the content is erased.
   */
  envelope: Envelope | null;
  status: RequestStatus;
  stage: EscalationStage;
  /** The answer, sealed by the answering device to the computer and every device. */
  answerEnvelope: Envelope | null;
  answeredByDeviceId: string | null;
  /**
   * The device that cleared it from the inbox: a waiting alert that needed no
   * decision ends `resolved` without the computer (`canDismiss`). Absent when
   * the computer resolved it, and from servers before clearing.
   */
  dismissedByDeviceId?: string;
  createdAt: number;
  expiresAt: number;
  ackedAt: number | null;
  answeredAt: number | null;
  /** Created while the computer's alerts were paused: listed, but no device was alerted. */
  paused?: boolean;
  /**
   * Why a paused request alerted nobody: the computer's pause, or its host's
   * alert kind was silenced. Absent from servers before silencing (read it as
   * `computer`).
   */
  pauseReason?: PauseReason;
  /** When the request stopped waiting; absent while it is pending. */
  finishedAt?: number;
  /**
   * Days its text and answer are kept after it finishes, fixed when it was
   * created (`historyRetentionDays`, or `historyRetentionProDays` with Pro and
   * the account's longer history on). A plan that ends never shortens it.
   */
  retentionDays: number;
  /** The envelopes were deleted `retentionDays` after it finished; only its outcome and times remain. */
  contentErased?: boolean;
}

export type PushData =
  | {
      type: 'request';
      requestId: string;
      kind: RequestKind;
      hint: CategoryHint | null;
      stage: EscalationStage;
      /**
       * What the server says about the request, so the iOS extension can check
       * it against the envelope's signed fields as the app does.
       */
      host: string;
      reason: AttentionReason | null;
      projectKey: string | null;
      createdAt: number;
      /**
       * The computer the request belongs to. Devices show the content only when
       * that computer signed it; absent from Workers before it was added, when
       * devices read the request instead (Android) or keep the generic text (iOS).
       */
      machineId?: string;
      /**
       * The computer's current name: the source of an alert from the command
       * itself (`alertSource`), and the line under the title with `showMachine`.
       * Empty for a device that turned Computer Names off.
       */
      machineName: string;
      /**
       * Whether the account has several computers, so the alert names this one
       * under its title (`describeRequest` with `withComputer`); false for a
       * device that turned Computer Names off. Absent from Workers before it
       * was added.
       */
      showMachine?: boolean;
      /** The content for this device to open; left out when the push would be too large. */
      envelope?: Envelope;
      /**
       * A ring of an urgent alert (docs/urgent-alerts.md): the device shows
       * it with the urgent sound. Absent on every other push.
       */
      urgent?: true;
      /** Which ring of the alert this is, from 0; with `urgent`. */
      ring?: number;
      /** Other blocking alerts of the account waiting unopened; with `urgent`. */
      waiting?: number;
      /** Until when the ring may sound (epoch ms); a later delivery posts no ring. With `urgent`. */
      ringUntil?: number;
    }
  | { type: 'resolved'; requestId: string; status: RequestStatus }
  /** Another device opened the request; its alert can be cleared here. */
  | { type: 'acked'; requestId: string }
  /** Security notice: the account's devices or computers changed. */
  | { type: 'security'; event: AccountEventType }
  /** The account has been inactive and is about to be deleted; opening the app keeps it. */
  | { type: 'account'; notice: 'inactive' }
  /** Another device deleted the account; this device is signed out. */
  | { type: 'account'; notice: 'deleted' }
  /** A test notification (`greatping test`, Send Test Notification); it alerts nothing else. */
  | { type: 'test'; testId: string };

export type RequestEvent =
  | { type: 'state'; request: PingRequest }
  | { type: 'acked'; request: PingRequest }
  | { type: 'answered'; request: PingRequest }
  | { type: 'cancelled'; request: PingRequest }
  | { type: 'expired'; request: PingRequest }
  | { type: 'resolved'; request: PingRequest };

/** Account data a live event can make stale on a device. */
export type LiveTopic = 'me' | 'events' | 'requests';

/**
 * Sent over the account's live WebSocket (`GET /v1/live`) to every open app of
 * the account. Events are hints, not a log: an app that reconnects refetches
 * what it may have missed, so a lost event never leaves stale data behind.
 */
export type LiveEvent =
  /** A request changed; the snapshot replaces the cached one unless that is further along. */
  | { type: 'request'; request: PingRequest }
  /** Something else changed; the app refetches these topics. */
  | { type: 'changed'; topics: LiveTopic[] };

/** Close codes of the live WebSocket after which the app must not reconnect. */
export const LIVE_CLOSE = {
  /** The device was removed from the account. */
  revoked: 4001,
  /** A newer connection of the same device took over. */
  replaced: 4002,
} as const;

/** Heartbeat of the live WebSocket; the server answers without waking up. */
export const LIVE_PING = 'ping';
export const LIVE_PONG = 'pong';

// ---------------------------------------------------------------------------
// API schemas
// ---------------------------------------------------------------------------

const deviceDescriptionSchema = {
  name: z.string().trim().min(1).max(50),
  platform: z.enum(['ios', 'android']),
  type: z.enum(['phone', 'tablet']).optional(),
  model: z.string().max(80).optional(),
  osVersion: z.string().max(40).optional(),
  appVersion: z.string().max(40).optional(),
  openHostIds: z.boolean().optional(),
};

/**
 * An Expo push token, the only kind the service sends to
 * (`ExponentPushToken[…]`). The shape and the bound keep anything else out of
 * the stored device record.
 */
const pushTokenSchema = z
  .string()
  .max(200)
  .regex(/^Expo(?:nent)?PushToken\[[\x21-\x5c\x5e-\x7e]+\]$/, 'not an Expo push token');

export const registerDeviceBodySchema = z.object({
  ...deviceDescriptionSchema,
  pushToken: pushTokenSchema.optional(),
  /** Optional account-wide product analytics; existing clients remain opted out. */
  analyticsEnabled: z.boolean().optional(),
});
export type RegisterDeviceBody = z.infer<typeof registerDeviceBodySchema>;

export interface RegisterDeviceResponse {
  accountId: string;
  deviceId: string;
  deviceToken: string;
}

/** A device updates only itself. */
export const updateDeviceBodySchema = z.object({
  name: z.string().trim().min(1).max(50).optional(),
  pushToken: pushTokenSchema.nullable().optional(),
  type: z.enum(['phone', 'tablet']).optional(),
  model: z.string().max(80).optional(),
  osVersion: z.string().max(40).optional(),
  appVersion: z.string().max(40).optional(),
  openHostIds: z.boolean().optional(),
  notifications: z.enum(['enabled', 'denied', 'unavailable', 'unknown']).optional(),
  appLock: z.boolean().optional(),
  alertCategories: z
    .array(z.enum(['decision', 'finished', 'question', 'notice']))
    .max(4)
    .optional(),
  breakThroughFocus: z.boolean().optional(),
  urgentAlerts: z.boolean().optional(),
  projectsInNotifications: z.boolean().optional(),
  computersInNotifications: z.boolean().optional(),
  quietHours: z
    .strictObject({
      start: z.number().int().min(0).max(1439),
      end: z.number().int().min(0).max(1439),
      allowDecisions: z.boolean(),
    })
    .refine((window) => window.start !== window.end, 'quiet hours need a start and a different end')
    .nullable()
    .optional(),
  /** IANA name such as "Europe/Berlin"; the server checks it is a time zone it knows. */
  timeZone: z.string().min(1).max(64).optional(),
  /** A timestamp within the pause limit, or null to resume. */
  alertsPausedUntil: z.number().int().positive().nullable().optional(),
});
export type UpdateDeviceBody = z.infer<typeof updateDeviceBodySchema>;

/**
 * Pauses or resumes the notifications of any device in the account, for
 * example a tablet left at home. It withholds no more than turning that
 * device Off for every computer, and it ends on its own. A timestamp within
 * the pause limit, or null to resume.
 */
export const pauseDeviceBodySchema = z.strictObject({
  until: z.number().int().positive().nullable(),
});
export type PauseDeviceBody = z.infer<typeof pauseDeviceBodySchema>;

export interface MeResponse {
  accountId: string;
  device: Device;
  devices: Device[];
  machines: Machine[];
  routes: Route[];
  /** The account's latest manifest version; null for an account created before keys. */
  manifestVersion: number | null;
  /**
   * The chain predates pairing v2 (docs/pairing-v2.md): clients cannot trust
   * it and the account starts over. Server data, so it only ever hides trust.
   */
  keysOutdated: boolean;
  /** Absent on older servers. No credential is ever used as an analytics identity. */
  analytics?: AccountAnalytics;
  /** The account's plan; the server enforces it. */
  plan: AccountPlan;
}

/** The account's plan (docs/monetization.md). Server data; the server enforces it. */
export interface AccountPlan {
  /** Last broker check applied to this account. Absent before the first check or on older services. */
  billingRevision?: number;
  tier: 'free' | 'pro';
  /** 'store': a subscription or purchase; 'grant': given by GreatPing. Null while free. */
  source: 'store' | 'grant' | null;
  /** When Pro ends; null while free or when it does not end. */
  expiresAt: number | null;
  /** Computers the account may have; null when it has no limit. */
  computerLimit: number | null;
  /** Whether this service sells Pro at all; when false, the app offers no purchase. */
  purchasable: boolean;
  /** Whether computer timings may take any value; otherwise only `FREE_TIMINGS` apply. */
  customTimings: boolean;
  /** Whether the account may keep history for `historyRetentionProDays`. */
  longHistory: boolean;
  /** Days new alerts keep their text: the account's choice where `longHistory` allows it. */
  historyDays: number;
}

/** `PATCH /v1/account/history`: how long new alerts keep their text and answers. */
export const historyPreferenceSchema = z
  .object({ days: z.union([z.literal(7), z.literal(30)]) })
  .strict();
export type HistoryPreference = z.infer<typeof historyPreferenceSchema>;

/** `POST /v1/billing/sync`: the account's store identity and its plan after a check. */
export interface BillingSyncResponse {
  /** The account's pseudonym at the store broker, never the account id. */
  billingId: string;
  plan: AccountPlan;
  /** False when the broker could not be asked; the server keeps trying and the plan may still change. */
  checked: boolean;
}

export interface AccountAnalytics {
  enabled: boolean;
  distinctId: string | null;
}

export const analyticsPreferencesSchema = z.object({ enabled: z.boolean() }).strict();

export interface ListEventsResponse {
  events: AccountEvent[];
}

/** Computer settings a device can change. */
export const updateMachineBodySchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  escalationWaitSec: z.number().int().min(0).max(LIMITS.escalationWaitMaxSec).optional(),
  reminderAfterSec: z.number().int().min(60).max(LIMITS.reminderMaxSec).nullable().optional(),
  presenceDelaySec: z.number().int().min(0).max(LIMITS.presenceDelayMaxSec).optional(),
  /** A timestamp within the pause limit, or null to resume. */
  alertsPausedUntil: z.number().int().positive().nullable().optional(),
  projectLabels: z.enum(['folder', 'hidden']).optional(),
});
export type UpdateMachineBody = z.infer<typeof updateMachineBodySchema>;

/**
 * A device silences or restores one alert kind of one host on a computer
 * (`PUT /machines/:id/silenced-alerts`). One switch per call, so two devices
 * changing different switches never overwrite each other.
 */
export const silenceAlertBodySchema = z.object({
  host: silenceableHostIdSchema,
  reason: z.enum(SILENCEABLE_REASONS),
  silenced: z.boolean(),
});
export type SilenceAlertBody = z.infer<typeof silenceAlertBodySchema>;

/**
 * A computer's recent projects as it last reported them: a `projects`
 * envelope the devices open (folder names, names set from a device, hidden).
 * The server only stores it.
 */
export interface ListMachineProjectsResponse {
  envelope: Envelope | null;
  reportedAt: number | null;
}

/** One agent's share of a computer's activity summary. */
export interface MachineActivityHost {
  /** Protocol host id, e.g. "claude-code"; `other` for unnamed tools. */
  host: string;
  alerts: number;
  /** Alerts that needed a decision (`needsDecision`): permissions, questions, input, GreatPing questions. */
  decisions: number;
}

/**
 * What a computer's alerts amounted to over the last `LIMITS.activityDays`
 * days, built from routing metadata only (docs/activity-summary.md). Every
 * alert created in the window counts, whatever its state; a removed alert
 * row cannot be in it, because rows outlive the window.
 */
export interface MachineActivity {
  /** Alerts created at or after this time are counted. */
  since: number;
  days: number;
  alerts: number;
  /** Alerts that needed a decision. */
  decisions: number;
  /** Alerts no device was notified of: the computer was paused or the agent's kind silenced. */
  quiet: number;
  /**
   * Median milliseconds from a decision's creation until it ended by an
   * answer or the agent moving on (`answered`, `resolved`); null below
   * `LIMITS.activityMinWaits` such decisions.
   */
  typicalWaitMs: number | null;
  /** Per agent, most alerts first; agents without alerts in the window are left out. */
  hosts: MachineActivityHost[];
}

/**
 * A device renames or hides a project: a `project` envelope queued for the
 * computer, which applies it to its own settings (docs/e2e-encryption.md).
 */
export const projectCommandBodySchema = z.strictObject({ envelope: envelopeSchema });
export type ProjectCommandBody = z.infer<typeof projectCommandBodySchema>;

/** A queue row is distinct from the signed envelope, which may be submitted twice. */
const projectCommandId = z.string().regex(/^pc_[a-z0-9]{20}$/);
export const projectCommandBatchSchema = z.strictObject({
  commands: z
    .array(
      z.strictObject({
        id: projectCommandId,
        envelope: envelopeSchema.refine((envelope) => envelope.purpose === 'project'),
      }),
    )
    .max(LIMITS.projectCommandsMax)
    .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length),
});
export type ProjectCommandBatch = z.infer<typeof projectCommandBatchSchema>;

export const ackProjectCommandsBodySchema = z.strictObject({
  ids: z.array(projectCommandId).min(1).max(LIMITS.projectCommandsMax),
});
export type AckProjectCommandsBody = z.infer<typeof ackProjectCommandsBodySchema>;

/** Legacy POST /take returns bare envelopes and consumes them in the same call. */
export interface ProjectCommandsResponse {
  commands: Envelope[];
}

export const updateRouteBodySchema = z.object({
  mode: z.enum(ROUTE_MODES),
});
export type UpdateRouteBody = z.infer<typeof updateRouteBodySchema>;

export interface UpdateRouteResponse {
  routes: Route[];
}

// A value a later CLI adds to one of these enums drops only that field, never the report.
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const coverageState = z.enum(['on', 'off', 'unsupported']);

export const hostIntegrationSchema = z.object({
  id: hostIdSchema,
  hooks: z.enum(['ok', 'broken', 'off']),
  finished: z.boolean(),
  mcp: z.boolean(),
  skill: z.boolean(),
  lastHookAt: z.number().int().nonnegative().nullable(),
  integration: lenient(z.enum(['hooks', 'plugin', 'adapter'])),
  coverage: lenient(
    z.object({
      permission: lenient(coverageState),
      question: lenient(coverageState),
      input: lenient(coverageState),
      finished: lenient(coverageState),
      error: lenient(coverageState),
    }),
  ),
  mcpState: lenient(z.enum(['ok', 'broken', 'off'])),
  disabled: lenient(z.boolean()),
  installed: lenient(z.boolean()),
  lastAlert: z
    .object({
      at: z.number().int().nonnegative(),
      outcome: z.enum(['accepted', 'failed']),
      problem: z.enum(ALERT_PROBLEMS).nullable(),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

const machineDescriptionSchema = {
  osVersion: z.string().max(60).optional(),
  arch: z.string().max(20).optional(),
  cliVersion: z.string().max(40).optional(),
  integrations: z.array(z.string().max(40)).max(LIMITS.reportHostsMax).optional(),
  /** Always the full list of configured hosts when present. */
  hosts: z.array(hostIntegrationSchema).max(LIMITS.reportHostsMax).optional(),
  /** Installed hosts GreatPing is not set up for, by protocol id; sent with `hosts`. */
  availableHosts: z.array(hostIdSchema).max(LIMITS.reportHostsMax).optional(),
};

/** A computer reports its own description; it cannot change routing or its name. */
export const reportMachineBodySchema = z.object({
  ...machineDescriptionSchema,
  /** The manifest version the computer verified and uses. */
  manifestVersion: z.number().int().positive().optional(),
  /** Its recent projects, sealed to the account's devices; replaces the previous report. */
  projectsEnvelope: envelopeSchema.optional(),
});
export type ReportMachineBody = z.infer<typeof reportMachineBodySchema>;

/**
 * A computer may pause or resume its own alerts. Pausing only withholds what the
 * computer sends, which it could always do by not sending, so it grants nothing.
 */
export const pauseMachineBodySchema = z.object({
  until: z.number().int().positive().nullable(),
});
export type PauseMachineBody = z.infer<typeof pauseMachineBodySchema>;

export interface PauseMachineResponse {
  alertsPausedUntil: number | null;
}

/**
 * A computer chooses whether it labels its alerts with project folder names.
 * It only decides what it sends itself, so, like a pause, it grants nothing.
 */
export const projectLabelsBodySchema = z.strictObject({
  mode: z.enum(['folder', 'hidden']),
});
export type ProjectLabelsBody = z.infer<typeof projectLabelsBodySchema>;

export interface ProjectLabelsResponse {
  projectLabels: ProjectLabels;
}

// ---------------------------------------------------------------------------
// Keys, the account manifest and the pairing ceremony (docs/device-keys.md).
// These schemas bound shape and size at the API; `verifyNext` and the ceremony
// functions in `@greatping/protocol/crypto` decide what is valid.
// ---------------------------------------------------------------------------

const base64url = (bytes: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));
const publicKeySchema = z.strictObject({
  alg: z.string().max(20),
  key: z.string().max(200),
});
export const memberKeysSchema = z.strictObject({ sign: publicKeySchema, enc: publicKeySchema });

export const manifestSchema = z.strictObject({
  account: memberIdSchema,
  version: z.number().int().positive(),
  previous: z.string().max(100),
  change: z.strictObject({
    op: z.enum(['genesis', 'add', 'remove', 'rotate']),
    target: memberIdSchema,
  }),
  members: z
    .array(
      z.strictObject({
        kind: z.enum(['device', 'computer']),
        id: memberIdSchema,
        sign: publicKeySchema,
        enc: publicKeySchema,
        addedAt: z.number().int().nonnegative(),
        addedBy: memberIdSchema.nullable(),
      }),
    )
    .min(1)
    .max(LIMITS.manifestMembersMax),
  signer: memberIdSchema,
  createdAt: z.number().int().nonnegative(),
  signature: z.string().max(200),
});
export type ManifestPayload = z.infer<typeof manifestSchema>;

/** A CPace public share (32 bytes) and a confirmation tag (64 bytes), base64url. */
const shareSchema = base64url(32);
const tagSchema = base64url(64);
/** The CPace session id (16 random bytes) the initiator draws, as the share depends on it. */
const sessionSchema = base64url(16);

/**
 * Pairing and linking v2 (docs/pairing-v2.md). The approving device answers
 * with its share (M2); the initiator proves it knows the code with `Ta` (M3);
 * only then does the device sign the version adding it and approve with `A`
 * (M4); the initiator accepts with `D` (M5).
 */

/** M2: the approving device answers the session of a lookup. */
export const ceremonyRespondBodySchema = z.strictObject({
  lookup: z.string().max(20),
  share: shareSchema,
});
export type CeremonyRespondBody = z.infer<typeof ceremonyRespondBodySchema>;

/** M3 (`Ta`, by the initiator with its poll secret) and M5 (`D`, with its new token). */
export const ceremonyConfirmBodySchema = z.strictObject({ tag: tagSchema });
export type CeremonyConfirmBody = z.infer<typeof ceremonyConfirmBodySchema>;

/** M4: the version adding the initiator and its approval tag. */
export const ceremonyApproveBodySchema = z.strictObject({
  lookup: z.string().max(20),
  manifest: manifestSchema,
  tag: tagSchema,
});
export type CeremonyApproveBody = z.infer<typeof ceremonyApproveBodySchema>;

/** The approving device ends a session: the tag did not match, or the user cancelled. */
export const ceremonyAbortBodySchema = z.strictObject({
  lookup: z.string().max(20),
  reason: z.enum(['mismatch', 'cancelled']),
});
export type CeremonyAbortBody = z.infer<typeof ceremonyAbortBodySchema>;
export type CeremonyAbortReason = CeremonyAbortBody['reason'];

/**
 * What the answering device reads while it waits for `Ta`, and after its
 * approval for the initiator's final tag `D` (`done`, once the initiator
 * posted it).
 */
export type CeremonyProgressResponse =
  | { status: 'waiting' }
  | { status: 'answered'; tag: string; done?: string }
  | { status: 'ended' };

/**
 * Ceremony polls (the initiator's `GET /pair/:id` and `GET /device-links/:id`,
 * the answering device's `progress`) accept `?wait=<seconds>` up to this: the
 * server answers as soon as the other side moved, or with the unchanged state
 * when the wait ends. A client gives the request this long plus a margin. A
 * server that predates it answers at once, so clients keep their interval
 * between polls that came back unchanged quickly.
 */
export const CEREMONY_WAIT_MAX_SEC = 25;

/** A new manifest version that changes no membership by itself (genesis, rotation, cleanup). */
export const postManifestBodySchema = z.strictObject({ manifest: manifestSchema });
export type PostManifestBody = z.infer<typeof postManifestBodySchema>;

export interface ManifestsResponse {
  /** Versions after the requested one, oldest first. */
  manifests: ManifestPayload[];
  /** Present when the caller requested a page with `limit`: true if newer versions follow. */
  hasMore?: boolean;
}

/** Removing a member of a keyed account comes with the version that removes it. */
export const removeMemberBodySchema = z.strictObject({ manifest: manifestSchema });
export type RemoveMemberBody = z.infer<typeof removeMemberBodySchema>;

export const pairStartBodySchema = z.object({
  machineName: z.string().trim().min(1).max(100),
  platform: z.enum(['darwin', 'linux', 'win32', 'other']),
  ...machineDescriptionSchema,
  /** The computer's public keys and its CPace share; the secret half never leaves it. */
  keys: memberKeysSchema,
  session: sessionSchema,
  share: shareSchema,
  ceremony: z.literal(2),
});
export type PairStartBody = z.infer<typeof pairStartBodySchema>;

/** A code for the hosted demo computer (docs/demo-computer.md). */
export interface DemoPairResponse {
  /** The full code to enter or scan, as `greatping login` would show it. */
  code: string;
  /** The code as a site link, for a QR code. */
  link: string;
  expiresAt: number;
}

export interface PairStartResponse {
  pairingId: string;
  pollSecret: string;
  /** The first half of the code; the computer adds its secret half. */
  lookup: string;
  /** The id the computer will have, named by the approving device's manifest version. */
  machineId: string;
  expiresAt: number;
  pollIntervalSec: number;
}

export type PairPollResponse =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'aborted'; reason: CeremonyAbortReason }
  | {
      /** A device answered; the computer sends `Ta` unless it already did. */
      status: 'responded';
      response: CeremonyResponse;
      confirmed: boolean;
    }
  | {
      status: 'approved';
      machineId: string;
      machineToken: string;
      accountId: string;
      deviceCount: number;
      approval: CeremonyApproval;
      /** The account's manifest chain from genesis. */
      manifests: ManifestPayload[];
    };

export interface PairApproveResponse {
  machineName: string;
  platform: MachinePlatform;
}

/** What the approving device sees before it trusts a computer. */
export interface PairPreviewResponse {
  machineName: string;
  platform: MachinePlatform;
  osVersion: string | null;
  arch: string | null;
  cliVersion: string | null;
  /** Where the pairing was started from. */
  place: Place | null;
  createdAt: number;
  expiresAt: number;
  machineId: string;
  keys: MemberKeys;
  /** CPace session id and share, as the computer sent them. */
  session: string;
  share: string;
  /** A computer hosted by GreatPing for trying the app (docs/demo-computer.md). */
  demo?: boolean;
}

// Device linking: a new phone shows a code, a trusted phone scans and approves it.

export const linkStartBodySchema = z.object({
  ...deviceDescriptionSchema,
  keys: memberKeysSchema,
  session: sessionSchema,
  share: shareSchema,
  ceremony: z.literal(2),
});
export type LinkStartBody = z.infer<typeof linkStartBodySchema>;

export interface LinkStartResponse {
  linkId: string;
  pollSecret: string;
  lookup: string;
  /** The id this device will have once approved. */
  deviceId: string;
  expiresAt: number;
  pollIntervalSec: number;
}

export type LinkPollResponse =
  | { status: 'pending' }
  | { status: 'expired' }
  | { status: 'aborted'; reason: CeremonyAbortReason }
  | { status: 'responded'; response: CeremonyResponse; confirmed: boolean }
  | {
      status: 'approved';
      accountId: string;
      deviceId: string;
      deviceToken: string;
      approval: CeremonyApproval;
      manifests: ManifestPayload[];
    };

export interface LinkPreviewResponse {
  deviceName: string;
  platform: DevicePlatform;
  type: DeviceType;
  model: string | null;
  osVersion: string | null;
  appVersion: string | null;
  place: Place | null;
  createdAt: number;
  expiresAt: number;
  deviceId: string;
  keys: MemberKeys;
  /** CPace session id and share, as the new device sent them. */
  session: string;
  share: string;
}

export interface LinkApproveResponse {
  deviceName: string;
  platform: DevicePlatform;
}

/** A computer learns only the names and routing of the devices it alerts. */
export interface MachineMeResponse {
  accountId: string;
  machine: {
    id: string;
    name: string;
    platform: MachinePlatform;
    alertsPausedUntil: number | null;
    presenceDelaySec: number;
    /** The computer sends project labels only in `folder` mode. */
    projectLabels: ProjectLabels;
  };
  devices: Array<{ id: string; name: string; type: DeviceType; mode: RouteMode }>;
}

/**
 * A host's own time of an event, in ms on the computer's clock. The server
 * compares it only with other such times of the same computer, never with
 * its own clock.
 */
const hostTime = z.number().int().min(1).max(8.64e15);
export const createRequestBodySchema = z.discriminatedUnion('kind', [
  /**
   * A native prompt or finished turn observed by a hook. The server keeps one
   * open alert per thread: the same correlation returns the open alert, a new
   * one resolves the previous alert of the thread.
   */
  z.strictObject({
    kind: z.literal('attention'),
    host: hostIdSchema,
    reason: z.enum(ATTENTION_REASONS),
    thread: opaqueIdSchema,
    /** Identifies one prompt within the thread across retries and integrations. */
    correlation: opaqueIdSchema,
    projectKey: opaqueIdSchema.optional(),
    /** Only with a project label (Folder name mode): the label is its whole content. */
    envelope: envelopeSchema.optional(),
    timeoutSec: z.number().int().min(10).max(LIMITS.attentionTimeoutSec).optional(),
    /**
     * The computer's presence hint: true when nobody has used it for a while,
     * so the alert skips the presence delay.
     */
    away: z.boolean().optional(),
    /**
     * When the host reported the prompt. With it, alerts are ordered by the
     * host's time, not by arrival: a closing dated after it ends it however
     * late it arrives, and an older prompt of the thread never replaces a
     * newer one's alert.
     */
    at: hostTime.optional(),
  }),
  z.strictObject({
    kind: z.literal('ask'),
    host: hostIdSchema,
    thread: opaqueIdSchema.optional(),
    projectKey: opaqueIdSchema.optional(),
    /** Identifies one question across client retries and cancel-by-key. */
    idempotencyKey: opaqueIdSchema.optional(),
    hint: z.enum(CATEGORY_HINTS),
    envelope: envelopeSchema,
    timeoutSec: z.number().int().min(10).max(LIMITS.attentionTimeoutSec).optional(),
    ackTimeoutSec: z.number().int().min(10).max(3600).optional(),
  }),
  z.strictObject({
    kind: z.literal('notify'),
    host: hostIdSchema,
    thread: opaqueIdSchema.optional(),
    projectKey: opaqueIdSchema.optional(),
    envelope: envelopeSchema,
    timeoutSec: z.number().int().min(10).max(LIMITS.attentionTimeoutSec).optional(),
  }),
]);
export type CreateRequestBody = z.infer<typeof createRequestBodySchema>;

/**
 * Closes attention alerts of a thread: one prompt, or every open one without a
 * correlation. With `before` (the host's time of the closing event), only
 * alerts the host reported before that time close, and the closing is kept
 * for a day, so an alert of an earlier prompt that arrives later ends at
 * once instead of alerting. An alert reported at the very same time stays:
 * one event may close the turn and report its end.
 */
export const resolveRequestBodySchema = z
  .strictObject({
    host: hostIdSchema,
    thread: opaqueIdSchema,
    correlation: opaqueIdSchema.optional(),
    before: hostTime.optional(),
    /**
     * Without a correlation: only the thread's prompts (permission, question,
     * input), not a turn's finished or error alert. A tool result ends the
     * prompts, and a session that ended by itself ends them at once but a
     * turn's alert only when the turn ended a few seconds before it.
     */
    prompts: z.literal(true).optional(),
    /**
     * For delayed retries: require a valid `before` bound (refusing missing or
     * far-future timestamps instead of stripping the bound) and close only
     * alerts whose recorded host time is strictly before `before`.
     */
    strictBefore: z.boolean().optional(),
  })
  // `prompts` scopes a thread's closing; a prompt's own closing has none.
  .refine((body) => !(body.prompts && body.correlation))
  // `strictBefore` requires a `before` bound.
  .refine((body) => !(body.strictBefore && body.before === undefined));
export type ResolveRequestBody = z.infer<typeof resolveRequestBodySchema>;

export interface ResolveRequestResponse {
  /** Open alerts this call closed. */
  resolved: number;
}

/** Cancels an explicit question created with `idempotencyKey` (`POST /v1/requests/cancel-by-key`). */
export const cancelByKeyBodySchema = z.strictObject({
  idempotencyKey: opaqueIdSchema,
});
export type CancelByKeyBody = z.infer<typeof cancelByKeyBodySchema>;

/**
 * Clears the waiting requests a device sees that need no decision
 * (`canDismiss`), of one computer or all of them, created at or before
 * `before` (a `createdAt` the device has listed), so an alert that arrives
 * while the person decides is kept. Each call ends a bounded batch, newest
 * first; pass the response's `next` as `after` until it is null.
 */
export const dismissRequestsBodySchema = z.strictObject({
  before: z.number().int().nonnegative(),
  machineId: z.string().min(1).max(64).optional(),
  /** `next` of the previous call: continue after the requests it read. */
  after: z
    .string()
    .regex(/^\d{1,16}\.[A-Za-z0-9_]{1,64}$/)
    .optional(),
});
export type DismissRequestsBody = z.infer<typeof dismissRequestsBodySchema>;

export interface DismissRequestsResponse {
  /** Requests this device has cleared among those the call read. */
  cleared: string[];
  /** Pass as `after` to continue; null when nothing older matches. */
  next: string | null;
}

/**
 * Clears every waiting alert that needs no decision (`canDismiss`) created at
 * or before `before`, of one computer or all (`POST /v1/requests/clear`). The
 * service accepts it at once and clears in the background, so it finishes
 * even if the app closes; meanwhile the inbox lists no alert it covers.
 */
export const clearRequestsBodySchema = z.strictObject({
  before: z.number().int().nonnegative(),
  machineId: z.string().min(1).max(64).optional(),
});
export type ClearRequestsBody = z.infer<typeof clearRequestsBodySchema>;

export interface ClearRequestsResponse {
  clearing: { id: string; before: number; machineId: string | null };
}

/**
 * How a test notification fared on one device. `sending`: Expo accepted it and
 * has not heard back from Apple or Google yet; `accepted`: Apple or Google
 * accepted it for the device (not proof that it was displayed); `failed`: they
 * or Expo refused it; `skipped`: not sent, see `reason`.
 */
export type PushTestStatus = 'sending' | 'accepted' | 'failed' | 'skipped';

export interface PushTestDevice {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  /** The device's route from the testing computer; null for a test from a device. */
  mode: RouteMode | null;
  status: PushTestStatus;
  /** Why it was skipped or failed, as a stable code. */
  reason?:
    | 'off'
    | 'no_token'
    | 'device_not_registered'
    | 'credentials'
    | 'rate_limited'
    | 'provider_error';
  /** The push service's own error code, for support (e.g. "InvalidCredentials"). */
  detail?: string;
}

export interface PushTestResponse {
  id: string;
  createdAt: number;
  devices: PushTestDevice[];
  /** True while a device is still `sending`; ask again in a few seconds. */
  pending: boolean;
}

export interface ListRequestsResponse {
  requests: PingRequest[];
  /** Pass as `before` to get the next, older page; null on the last page. */
  nextCursor?: string | null;
  /** How many requests match in total; on the first page of the history only. */
  total?: number;
}

/** An answer, sealed by the device (`answer` envelope); the server only relays it. */
export const answerSchema = z.strictObject({ envelope: envelopeSchema });
export type AnswerBody = z.infer<typeof answerSchema>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export const HOST_NAMES: Record<AlertHost, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  pi: 'Pi',
  'gemini-cli': 'Gemini CLI',
  'qwen-code': 'Qwen Code',
  copilot: 'GitHub Copilot',
  antigravity: 'Antigravity',
  devin: 'Devin',
  'kimi-code': 'Kimi Code',
  qoder: 'Qoder',
  codebuddy: 'CodeBuddy',
  trae: 'TRAE',
  kilo: 'Kilo Code',
  'deepseek-harness': 'DeepSeek Harness',
  vibe: 'Mistral Vibe',
  crush: 'Crush',
  junie: 'Junie',
  droid: 'Factory Droid',
  zcode: 'ZCode',
  'trae-cli': 'TRAE CLI',
  cli: 'Terminal',
  other: 'Agent',
};

/** Only catalog entries are names. Unknown ids never supply display text. */
export function hostName(id: string): string {
  return HOST_NAMES[catalogHost(id)];
}

export function catalogHost(id: string): AlertHost {
  return Object.hasOwn(HOST_NAMES, id) ? (id as AlertHost) : 'other';
}

/** What an attention alert says; the server and the app render the same words. */
export const REASON_TEXT: Record<AttentionReason, string> = {
  permission: 'Needs your approval',
  question: 'Has a question for you',
  input: 'Needs your input',
  finished: 'Finished its turn',
  error: 'Stopped with an error',
};

/**
 * Whether a waiting request blocks someone: a native prompt the agent waits on,
 * or an explicit question. The inbox lists these first ("Needs a decision"),
 * then finished turns and notices.
 */
export function needsDecision(req: Pick<PingRequest, 'category'>): boolean {
  return req.category === 'decision' || req.category === 'question';
}

/**
 * Whether a device may clear a waiting request from the inbox: a finished
 * turn, an error or a message waits for nobody, so clearing it ends it for
 * every device. A decision or question stays until it is handled, since the
 * agent or the command is still blocked on it.
 */
export function canDismiss(req: Pick<PingRequest, 'category' | 'status'>): boolean {
  return req.status === 'pending' && !needsDecision(req);
}

/**
 * What a device read from a request's envelope that changes how it is shown.
 * Without it (not opened, not addressed, or nothing sealed) an alert shows only
 * what the server knows.
 */
export interface RequestContent {
  title?: string;
  body?: string;
  projectLabel?: string;
}

/** Where an alert comes from: "Codex · billing-api", or the computer for the command itself. */
export function alertSource(
  req: Pick<PingRequest, 'host' | 'machineName'>,
  projectLabel?: string | null,
): string {
  // The GreatPing command itself has no agent name; the computer is the source,
  // or "Terminal" without a name (a device that hides computer names gets none).
  // A host this build does not know yet (from a newer CLI) is named generically.
  const origin = req.host === 'cli' ? req.machineName || HOST_NAMES.cli : hostName(req.host);
  return projectLabel ? `${origin} · ${projectLabel}` : origin;
}

/**
 * Title and body of an alert. With the opened content: "Codex · billing-api"
 * and what it needs, or the question or message an agent sent. Without it, the
 * generic text the server can render, which never contains content. Without
 * `withProject`, the label is left out (devices that hide project names in
 * notifications). With `withComputer` (the account has several computers), the
 * computer's name is the subtitle, a line of its own that the system truncates,
 * so a long name never pushes the agent, project or question title out; the
 * command's own alerts are then titled "Terminal" like any other source.
 */
export function describeRequest(
  req: Pick<PingRequest, 'kind' | 'host' | 'reason' | 'machineName'>,
  content?: RequestContent | null,
  options: { withProject?: boolean; withComputer?: boolean } = {},
): { title: string; body: string; subtitle?: string } {
  const label = options.withProject !== false ? content?.projectLabel : undefined;
  // One line: a name with a line break or a tab must not reshape the alert.
  const computer = options.withComputer ? req.machineName.replace(/\s+/g, ' ').trim() : '';
  const source =
    computer && req.host === 'cli'
      ? [HOST_NAMES.cli, label].filter(Boolean).join(' · ')
      : alertSource(req, label);
  const text = (title: string, body: string) =>
    computer ? { title, subtitle: computer, body } : { title, body };
  if (req.kind === 'attention') {
    return text(source, req.reason ? REASON_TEXT[req.reason] : 'Needs your attention');
  }
  if (content?.body) return text(content.title ?? source, content.body);
  return text(source, req.kind === 'ask' ? 'Has a question for you' : 'Sent you a message');
}

/**
 * The line an urgent ring adds about the account's other blocking alerts
 * (docs/urgent-alerts.md), or null when none wait.
 */
export function waitingLine(waiting: number | undefined): string | null {
  if (!waiting || waiting < 1 || !Number.isSafeInteger(waiting)) return null;
  return waiting === 1 ? '1 more decision is waiting' : `${waiting} more decisions are waiting`;
}

/**
 * Which buttons fit a question, computed by the computer from its choices
 * (the server cannot read them): Yes and No for "Yes"/"No" in any spelling,
 * and a Reply field when the question accepts the user's own words.
 */
export function categoryHint(choices: readonly string[], allowText: boolean): CategoryHint {
  if (choices.length === 0) return 'text';
  const lower = choices.map((choice) => choice.trim().toLowerCase());
  const yesNo = lower.length === 2 && lower.includes('yes') && lower.includes('no');
  if (yesNo) return allowText ? 'yes_no_text' : 'yes_no';
  return allowText ? 'choices_text' : 'choices';
}

const CATEGORY_IDS: Record<CategoryHint, string> = {
  text: 'ASK_TEXT',
  yes_no: 'ASK_YES_NO',
  yes_no_text: 'ASK_YES_NO_TEXT',
  choices: 'ASK_CHOICES',
  choices_text: 'ASK_CHOICES_TEXT',
};

/**
 * The notification's category (its buttons). Other choices than Yes and No
 * cannot be buttons (iOS registers button titles in advance), so a tap opens
 * them in the app.
 */
export function pickNotificationCategory(req: Pick<PingRequest, 'kind' | 'hint'>): string {
  if (req.kind !== 'ask') return 'NOTIFY';
  return CATEGORY_IDS[req.hint ?? 'text'];
}

/**
 * Support diagnostics: what the service knows about delivery,
 * built for the user to read and send themselves. Members are named
 * by references valid only inside one report (`D1`, `C1`, `R1`), never
 * by ids or names; no content, keys, tokens, project or thread keys,
 * locations or time zones appear in it.
 */
export interface DiagnosticsDevice {
  ref: string;
  /** The device that asked for the report. */
  self: boolean;
  platform: DevicePlatform;
  type: DeviceType;
  osVersion: string | null;
  appVersion: string | null;
  notifications: Device['notifications'];
  pushToken: boolean;
  alertCategories: AlertCategory[];
  breakThroughFocus: boolean;
  /** Urgent alerts are on; absent from servers before them. */
  urgentAlerts?: boolean;
  paused: boolean;
  /** `now` when its quiet hours apply at the time of the report. */
  quietHours: 'off' | 'on' | 'now';
  quietAllowDecisions: boolean;
  lastSeenAt: number | null;
  /** The latest push GreatPing sent it: 'accepted' or the push service's code. */
  lastPush: { at: number; result: string } | null;
  /** The latest delivery receipt: 'delivered' (Apple or Google took it) or a code. */
  lastReceipt: { at: number; result: string } | null;
}

export interface DiagnosticsTimings {
  escalationWaitSec: number;
  reminderAfterSec: number | null;
  presenceDelaySec: number;
}

export interface DiagnosticsComputer {
  ref: string;
  /** The computer that asked for the report (`greatping doctor --report`). */
  self: boolean;
  platform: MachinePlatform;
  osVersion: string | null;
  arch: string | null;
  cliVersion: string | null;
  hosts: Array<Pick<HostIntegration, 'id' | 'hooks' | 'finished' | 'mcp' | 'skill' | 'lastHookAt'>>;
  lastSeenAt: number | null;
  lastAlertAt: number | null;
  paused: boolean;
  /** As set, and as new alerts use them (they differ when Pro ended). */
  timings: { stored: DiagnosticsTimings; effective: DiagnosticsTimings };
  projectLabels: ProjectLabels;
  /** Each device's mode for this computer, by device reference. */
  routes: Record<string, RouteMode>;
}

export interface DiagnosticsRequest {
  ref: string;
  computer: string;
  kind: RequestKind;
  host: AlertHost;
  reason: AttentionReason | null;
  status: RequestStatus;
  stage: EscalationStage;
  paused: boolean;
  /** Why a paused request alerted nobody; absent from servers before silencing. */
  pauseReason?: PauseReason;
  createdAt: number;
  /** Opened on a device; not proof that a notification was shown. */
  ackedAt: number | null;
  answeredAt: number | null;
  finishedAt: number | null;
}

export interface DiagnosticsPushTest {
  at: number;
  results: Array<{
    device: string;
    status: PushTestStatus;
    reason: PushTestDevice['reason'] | null;
  }>;
}

export interface DiagnosticsReport {
  schemaVersion: 1;
  scope: 'account' | 'computer';
  generatedAt: number;
  plan: Pick<AccountPlan, 'tier' | 'computerLimit' | 'customTimings' | 'historyDays'>;
  devices: DiagnosticsDevice[];
  computers: DiagnosticsComputer[];
  /** The latest requests, newest first. */
  requests: DiagnosticsRequest[];
  /**
   * Test notifications of the last day, newest first, as recorded when each
   * ran: a delivery receipt that arrived later does not change them.
   */
  pushTests: DiagnosticsPushTest[];
  /** Some members or requests were left out to keep the report short. */
  truncated: boolean;
}
