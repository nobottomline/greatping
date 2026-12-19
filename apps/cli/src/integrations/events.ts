import type { AttentionReason } from '@greatping/protocol';

/**
 * What a host hook event means for GreatPing. Pure functions of the event, so
 * the mapping is testable without a host, network or files.
 *
 * Alerts say why the host waits, never what about: nothing from the prompt
 * (question, command, choices, file names) leaves the computer.
 */

export interface HookInput {
  hook_event_name?: string;
  /** Set by the CLI only for a handed-off machine report. */
  reportTicket?: string;
  session_id?: string;
  /** TRAE CLI (snake case) and ZCode (camel case): the turn's opaque id. */
  turn_id?: string;
  turnId?: string;
  correlation?: string;
  reason?: string;
  /** The session's working directory; only its project label may be sent. */
  cwd?: string;
  /** Junie's project folder; its cwd is the host's settings directory. */
  project_path?: string;
  tool_name?: string;
  tool_use_id?: string;
  /** Crush reports the user's permission decision at the click or cancellation. */
  decision?: string;
  tool_input?: unknown;
  /** Devin's per-prompt id. */
  prompt_id?: string;
  /** Qoder's MCP elicitation result. */
  mcp_server_name?: unknown;
  elicitation_id?: unknown;
  mode?: unknown;
  notification_type?: string;
  /** Mistral Vibe post_tool outcome (including an approval denial). */
  tool_status?: string;
  /**
   * A notification's text, read on this computer only to tell which dialog
   * opened (CodeBuddy names the tool there); never sent.
   */
  message?: string;
  stop_hook_active?: boolean;
  /** CodeBuddy Stop: `completed`, `failed` (an API error), `cancelled` (Esc), `interrupted`. */
  stop_reason?: string;
  /** Claude Code PostToolBatch: every tool call of the batch, denied ones included. */
  tool_calls?: Array<{ tool_name?: string; tool_use_id?: string; tool_input?: unknown }>;
  /** Claude Code Stop: work that will wake the session again. */
  background_tasks?: Array<{ type?: string; status?: string }>;
  session_crons?: unknown[];
  /** Qwen Code Stop: its scheduled prompts. */
  crons?: Array<{ enabled?: boolean }>;
  conversation_id?: string;
  /** Set by Cursor in every hook it runs, including Claude Code hooks it imports. */
  cursor_version?: string;
  /** Native adapters: the host's time of the event, which orders a thread's events. */
  at?: number;
  /** Qwen Code/ZCode (ISO 8601) and Copilot CLI (milliseconds): when the event happened. */
  timestamp?: number | string;
  workspace_roots?: string[];
  status?: string;
  /** Qwen Code and Copilot CLI: set only for an event inside a subagent. */
  agent_id?: string;
  /** Copilot CLI's camelCase payloads. */
  sessionId?: string;
  agentId?: string;
  toolName?: string;
  notificationType?: string;
  /** A waiting host's hook to its detached copy: the steps it worked out. */
  steps?: unknown;
  /** Structured dialog metadata from Gemini CLI and Qoder notifications. */
  details?: {
    type?: unknown;
    toolName?: unknown;
    toolUseId?: unknown;
    mcpServerName?: unknown;
    elicitationId?: unknown;
    mode?: unknown;
  };
  /** Antigravity's camelCase payloads. */
  conversationId?: string;
  workspacePaths?: unknown;
  hookEventName?: string;
  toolCall?: { id?: unknown; name?: unknown; args?: unknown };
  /** Antigravity PreInvocation: 0 for the first model call of an execution. */
  invocationNum?: unknown;
  /** Antigravity Stop. */
  terminationReason?: unknown;
  error?: unknown;
  fullyIdle?: unknown;
  continuationActive?: unknown;
}

export type HookStep =
  /** Open an alert for this prompt; a repeated event reuses it. */
  | { op: 'notify'; correlation: string; reason: AttentionReason }
  /** The prompt closed. */
  | { op: 'resolve'; correlation: string }
  /** Nothing earlier in the session is waiting any more. */
  | {
      op: 'resolve-session';
      /**
       * The session may have ended by itself (a `-p` or `exec` run
       * finishing), not by the user at the keyboard. If it ended within
       * moments of its turn's end and nobody is known to be at the computer,
       * that turn's finished or failed alert stays open until they are back.
       */
      unattended?: true;
      /** Only the session's prompts; its finished turn or error stays open. */
      prompts?: true;
    };

/** The end of a turn or of the session. */
export const ENDED: HookStep = { op: 'resolve-session' };

export interface HookOptions {
  /** Explicitly opt in to turn-end alerts, including SDK hosts. */
  finished: boolean;
  alerts?: ClaudeAlert[];
}

export type ClaudeAlert = 'questions' | 'permissions' | 'tool-input';
export const CLAUDE_ALERTS: ClaudeAlert[] = ['questions', 'permissions', 'tool-input'];
/** Gemini CLI asks only through tool confirmations: its question tool and approvals. */
export const GEMINI_ALERTS: ClaudeAlert[] = ['questions', 'permissions'];

/** JSON with object keys sorted, so equal inputs give one string. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
}

/** Identifies one tool call across the events that open and close its prompt. */
export function toolCorrelation(input: HookInput): string {
  // Earlier Claude Code versions sent PermissionRequest without tool_use_id, so
  // permissions correlate by tool and input, which PostToolUse repeats.
  // Questions carry a call id in every event; another hook may rewrite the
  // input between them.
  const detail =
    (input.tool_name === 'AskUserQuestion' || input.tool_name === QUESTION_TOOL) &&
    input.tool_use_id
      ? input.tool_use_id
      : canonical(input.tool_input ?? null);
  return JSON.stringify(['tool', input.tool_name, detail]);
}

const ELICITATION = 'elicitation';
/** Correlations of the alerts that report a turn's end. */
export const FINISHED = 'finished';
export const STOPPED = 'stopped';
/** A session that ended by itself. */
export const EXITED: HookStep = { op: 'resolve-session', unattended: true };
/** Claude Code's SessionEnd reasons that mean the user ended the session. */
export const USER_ENDED = ['clear', 'resume', 'logout', 'prompt_input_exit'];

/**
 * `turn`: the event's time, for hosts whose hooks run detached (Qwen Code,
 * Copilot CLI). Each turn's alert is then its own prompt to the server, so a
 * late close of an earlier turn's alert never reaches it.
 */
export function finishedSteps(options: HookOptions, turn = ''): HookStep[] {
  return options.finished
    ? [ENDED, { op: 'notify', correlation: `${FINISHED}${turn}`, reason: 'finished' }]
    : [ENDED];
}

/** The event-time suffix of a detached host's correlation, or none without a time. */
export const eventSuffix = (input: HookInput) =>
  input.timestamp === undefined ? '' : `:${input.timestamp}`;

/**
 * Background work after which Claude Code resumes the session by itself: a
 * subagent, a workflow, a cloud session, a scheduled wakeup. A background
 * shell or monitor may serve for hours (a dev server), so it does not count.
 */
export function willResume(input: HookInput): boolean {
  const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
  const crons = Array.isArray(input.session_crons) ? input.session_crons : [];
  return crons.length > 0 || tasks.some((task) => !['shell', 'monitor'].includes(task?.type ?? ''));
}

export function claudeSteps(input: HookInput, options: HookOptions): HookStep[] {
  const event = input.hook_event_name;
  if (!input.session_id) return [];
  // Cursor runs the hooks of ~/.claude/settings.json for its own agent; its
  // turns are Cursor's (its plugin alerts for them), not Claude Code's.
  if (typeof input.cursor_version === 'string') return [];
  switch (event) {
    case 'PreToolUse':
      if (
        input.tool_name !== 'AskUserQuestion' ||
        (options.alerts && !options.alerts.includes('questions'))
      )
        return [];
      return [{ op: 'notify', correlation: toolCorrelation(input), reason: 'question' }];
    case 'PermissionRequest':
      // Auto mode decides before this event, so it is a real dialog, or in a
      // `-p` run a call nobody can answer, denied at once: the CLI holds the
      // opening briefly and PostToolBatch closes it before it is sent.
      if (options.alerts && !options.alerts.includes('permissions')) return [];
      if (!input.tool_name || input.tool_name === 'AskUserQuestion') return [];
      return [{ op: 'notify', correlation: toolCorrelation(input), reason: 'permission' }];
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied':
      return input.tool_name ? [{ op: 'resolve', correlation: toolCorrelation(input) }] : [];
    // Every call of a batch once it has resolved, including one denied in its
    // dialog (with feedback) or by a `-p` run, which no other event reports.
    case 'PostToolBatch':
      return (Array.isArray(input.tool_calls) ? input.tool_calls : [])
        .filter((call) => typeof call?.tool_name === 'string')
        .map((call) => ({ op: 'resolve' as const, correlation: toolCorrelation(call) }));
    case 'Notification':
      if (
        input.notification_type === 'elicitation_dialog' ||
        input.notification_type === 'elicitation_url_dialog'
      ) {
        if (options.alerts && !options.alerts.includes('tool-input')) return [];
        return [{ op: 'notify', correlation: ELICITATION, reason: 'input' }];
      }
      if (
        input.notification_type === 'elicitation_complete' ||
        input.notification_type === 'elicitation_response'
      ) {
        return [{ op: 'resolve', correlation: ELICITATION }];
      }
      return [];
    case 'Stop':
      // A session paused until its background work wakes it is not done:
      // it finishes again afterwards, and that one alerts.
      return input.stop_hook_active || willResume(input) ? [ENDED] : finishedSteps(options);
    // The turn ended on an API error (rate limit, billing, server): it is
    // over and the user is needed, with the finished turns' opt-in.
    case 'StopFailure':
      return options.finished
        ? [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }]
        : [ENDED];
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    // A `-p` run ends with `other` right after its last turn.
    case 'SessionEnd':
      return USER_ENDED.includes(input.reason ?? '') ? [ENDED] : [EXITED];
    default:
      return [];
  }
}

const QWEN_QUESTION_TOOL = 'ask_user_question';

/**
 * Qwen Code (`~/.qwen/settings.json`, Claude-shaped events and payloads).
 * PermissionRequest fires only for a dialog that will be shown: permission
 * rules, AUTO and YOLO modes and a `-p` run's denial all decide before it.
 * Its question tool asks through the same dialog. The request carries no
 * tool call id (qwen-code 0.28.4 sends only the tool's name and input, the
 * permission mode and suggestions): a prompt and its completion are named by
 * the call (tool and input, which PostToolBatch repeats for every call of
 * the batch, a call denied in the dialog included). Identical calls are one
 * prompt: a host's retry returns the open alert, and identical calls waiting
 * at once share one alert, which the first completion closes.
 * Events inside a subagent are left to the session (docs/agent-integrations.md).
 */
export function qwenSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id || input.agent_id) return [];
  switch (input.hook_event_name) {
    // Each event is dated by the host (`timestamp`): a completion closes only
    // the prompt asked before it, so a late copy of it never closes the
    // same call asked again after it.
    case 'PermissionRequest':
      if (!input.tool_name) return [];
      return [
        {
          op: 'notify',
          correlation: toolCorrelation(input),
          reason: input.tool_name === QWEN_QUESTION_TOOL ? 'question' : 'permission',
        },
      ];
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return input.tool_name ? [{ op: 'resolve', correlation: toolCorrelation(input) }] : [];
    case 'PostToolBatch':
      return [
        ...new Set(
          (Array.isArray(input.tool_calls) ? input.tool_calls : [])
            .filter((call) => typeof call?.tool_name === 'string')
            .map((call) => toolCorrelation(call)),
        ),
      ].map((correlation) => ({ op: 'resolve' as const, correlation }));
    case 'Stop': {
      // A running background agent or a scheduled prompt wakes the session
      // again; it finishes afterwards, and that one alerts.
      const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
      const crons = Array.isArray(input.crons) ? input.crons : [];
      const resumes =
        tasks.some((task) => task?.status === 'running') ||
        crons.some((cron) => cron?.enabled !== false);
      return input.stop_hook_active || resumes
        ? [ENDED]
        : finishedSteps(options, eventSuffix(input));
    }
    case 'StopFailure':
      return options.finished
        ? [ENDED, { op: 'notify', correlation: `${STOPPED}${eventSuffix(input)}`, reason: 'error' }]
        : [ENDED];
    // Also sent when a tool result or a hook continues the turn; nothing is
    // waiting then, so it closes nothing that is still open.
    case 'UserPromptSubmit':
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      return [ENDED];
    default:
      return [];
  }
}

const QUESTION_TOOL = 'request_user_input';

/**
 * Codex: only the end of a turn is a reliable "the user is needed" signal.
 * Its PermissionRequest may fire before automatic review decides, so it is
 * not used (see docs/agent-integrations.md).
 */
export function codexSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    // Codex's question tool (Plan mode, or with default_mode_request_user_input)
    // waits for the user; its PostToolUse means the answer came.
    // Codex's alerts come with its finished turns, the plugin's included.
    case 'PreToolUse':
      if (input.tool_name !== QUESTION_TOOL || !options.finished) return [];
      if (options.alerts && !options.alerts.includes('questions')) return [];
      return [{ op: 'notify', correlation: toolCorrelation(input), reason: 'question' }];
    case 'PostToolUse':
      return input.tool_name === QUESTION_TOOL
        ? [{ op: 'resolve', correlation: toolCorrelation(input) }]
        : [];
    // Esc: the turn stops without Stop, a question left unanswered included.
    // What is open closes, with no sweep of the thread; Codex waits for this
    // hook, so the next turn's question comes after it.
    case 'Interrupt':
      return [{ op: 'resolve-session' }];
    case 'Stop':
      return input.stop_hook_active ? [ENDED] : finishedSteps(options);
    case 'UserPromptSubmit':
    case 'SessionStart':
      return [{ op: 'resolve-session' }];
    // Codex reports every end as `other`, an `exec` run's included.
    case 'SessionEnd':
      return [EXITED];
    default:
      return [];
  }
}

/**
 * Gemini CLI (`~/.gemini/settings.json` hooks). Gemini waits for every hook,
 * so the hook hands each event to a detached copy (runner.ts), which dates it
 * by the event's own `timestamp`.
 *
 * Its Notification reports a confirmation without the call it belongs to (no
 * call id, tool name or input), and AfterTool carries nothing of the
 * confirmation. As with Copilot CLI, each confirmation is its own prompt,
 * named by its time, and a completed call closes every prompt of the session
 * opened before it: one scheduler runs no call of a batch before every
 * confirmation of the batch is answered.
 */
export function geminiSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    // Fired before the confirmation dialog shows, in interactive sessions only:
    // a `-p` run denies instead of asking.
    case 'Notification': {
      if (input.notification_type !== 'ToolPermission') return [];
      const question = input.details?.type === 'ask_user';
      const alert: ClaudeAlert = question ? 'questions' : 'permissions';
      if (options.alerts && !options.alerts.includes(alert)) return [];
      return [
        {
          op: 'notify',
          correlation: `${CONFIRMATION}${eventSuffix(input)}`,
          reason: question ? 'question' : 'permission',
        },
      ];
    }
    // A call ran, so the confirmations before it were answered; the turn's
    // own finished alert is not a prompt and stays.
    case 'AfterTool':
      return GEMINI_PROMPTS;
    // A prompt from the user (also the continuation after a hook retried the
    // turn): nothing earlier is still waiting. A denied or cancelled
    // confirmation ends the turn without any other hook.
    case 'BeforeAgent':
      return [{ op: 'resolve-session' }];
    // Fired once per prompt, by the outermost call when no tool call is left;
    // subagents run without it. Each turn's alert is its own.
    case 'AfterAgent':
      return finishedSteps(options, eventSuffix(input));
    // Quitting (`/quit`, Ctrl+C) and a `-p` run finishing both report `exit`
    // (gemini.tsx, AppContainer.tsx), like Codex's `other`: the session may
    // have ended by itself. `/clear` and a logout are the user's own end.
    case 'SessionEnd':
      return ['clear', 'logout', 'prompt_input_exit'].includes(input.reason ?? '')
        ? [ENDED]
        : [EXITED];
    default:
      return [];
  }
}

const CONFIRMATION = 'confirmation';
/** Gemini CLI's open confirmations of a session, which it does not tell apart. */
const GEMINI_PROMPTS: HookStep[] = [{ op: 'resolve-session', prompts: true }];

/** Native adapters strip host data before stdin; accept only lifecycle metadata. */
export function nativeSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  switch (input.hook_event_name) {
    case 'PromptOpen':
      return input.correlation && ['question', 'permission', 'input'].includes(input.reason ?? '')
        ? [
            {
              op: 'notify',
              correlation: input.correlation,
              reason: input.reason as AttentionReason,
            },
          ]
        : [];
    case 'PromptClose':
      return input.correlation ? [{ op: 'resolve', correlation: input.correlation }] : [];
    case 'Finished':
      return finishedSteps(options);
    case 'Started':
      return [{ op: 'resolve-session' }];
    case 'SessionEnd':
      return [ENDED];
    // The host exited by itself (`pi -p` quitting after its turn).
    case 'SessionExit':
      return [EXITED];
    default:
      return [];
  }
}

/** Native lifecycle adapters with a distinct terminal error signal. */
export function nativeErrorSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.session_id) return [];
  if (input.hook_event_name === 'Error')
    return [ENDED, { op: 'notify', correlation: STOPPED, reason: 'error' }];
  return nativeSteps(input, options);
}

/** Cursor has no documented native question/approval-wait event. */
export function cursorSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!input.conversation_id && !input.session_id) return [];
  switch (input.hook_event_name) {
    case 'stop':
      return input.status === 'completed' ? finishedSteps(options) : [ENDED];
    case 'beforeSubmitPrompt':
    case 'sessionStart':
      return [{ op: 'resolve-session' }];
    case 'sessionEnd':
      return [ENDED];
    default:
      return [];
  }
}

const PERMISSION = 'permission';

/** Copilot CLI's open prompts of a session, which it does not tell apart. */
const COPILOT_PROMPTS: HookStep[] = [{ op: 'resolve-session', prompts: true }];

/**
 * GitHub Copilot CLI (`~/.copilot/hooks/greatping.json`, camelCase events).
 * Its `notification` hook reports a prompt shown to the user, but without the
 * tool call it belongs to: each prompt is identified by its kind and time,
 * and the next tool result closes every prompt of the session before it, as
 * do the end of the turn and the next message. A rejected call aborts the turn without a tool result or the
 * turn's end: the next message or the session's end closes it. Subagent
 * events are left alone (see docs/agent-integrations.md).
 */
export function copilotSteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!(input.sessionId ?? input.session_id)) return [];
  if (input.agentId || input.agent_id) return [];
  switch (input.hook_event_name ?? '') {
    case 'notification':
    case 'Notification': {
      // Never in a `-p` run: it denies what would prompt.
      const type = input.notification_type ?? input.notificationType;
      // One prompt, never the next one: a late close of this one must not
      // reach a newer prompt's alert on the server.
      const at = eventSuffix(input);
      if (type === 'permission_prompt')
        return [{ op: 'notify', correlation: `${PERMISSION}${at}`, reason: 'permission' }];
      if (type === 'elicitation_dialog')
        return [{ op: 'notify', correlation: `${ELICITATION}${at}`, reason: 'input' }];
      return [];
    }
    case 'postToolUse':
    case 'postToolUseFailure':
      return COPILOT_PROMPTS;
    case 'agentStop':
      return input.stop_hook_active ? [ENDED] : finishedSteps(options, eventSuffix(input));
    case 'userPromptSubmitted':
      return [{ op: 'resolve-session' }];
    // `complete` ends a `-p` run right after its turn's agentStop, and also an
    // interactive or ACP session the user quits: like Codex's and Gemini's
    // exits, the turn's alert stays only when the session ended within moments
    // of it and nobody is at the computer. Other reasons end it as the user's.
    case 'sessionEnd':
      return input.reason === 'complete' ? [EXITED] : [ENDED];
    default:
      return [];
  }
}

/** Antigravity's tools that wait for the user, and why. */
const ANTIGRAVITY_PROMPTS: Record<string, { reason: AttentionReason; alert: ClaudeAlert }> = {
  // Its multiple-choice question; the answer, a skip or Esc runs PostToolUse.
  ask_question: { reason: 'question', alert: 'questions' },
  // A request for more scoped permissions, which the user grants or refuses.
  ask_permission: { reason: 'permission', alert: 'permissions' },
};
/** The tools Antigravity's tool hooks are registered for (host-hooks.ts). */
export const ANTIGRAVITY_PROMPT_TOOLS = Object.keys(ANTIGRAVITY_PROMPTS);

/**
 * How an Antigravity turn ended (`terminationReason`). Its hooks reference
 * names `ExecutorTerminationReason` values without their prefix
 * (`NO_TOOL_CALL`, `ERROR`, `USER_CANCELED`, seen from 1.5.17), while the
 * public hooks page shows lower-case words (`model_stop`, `error`); both
 * spellings are read. Any other reason (a step or token limit, a terminal
 * step, a hook ending the turn) is still the end of the turn.
 */
function antigravityEnd(input: HookInput): 'finished' | 'error' | 'cancelled' {
  const reason =
    typeof input.terminationReason === 'string'
      ? input.terminationReason
          .toUpperCase()
          .replace(/^EXECUTOR_TERMINATION_REASON_/, '')
          .replace(/[\s-]/g, '_')
      : '';
  if (reason === 'USER_CANCELED' || reason === 'USER_CANCELLED' || reason === 'CANCELED')
    return 'cancelled';
  if (reason === 'ERROR' || (typeof input.error === 'string' && input.error.trim() !== ''))
    return 'error';
  return 'finished';
}

/**
 * Google Antigravity (App, `agy` CLI and IDE; hooks of GreatPing's plugin in
 * `~/.gemini/config/plugins/greatping`). Its hooks run synchronously in the
 * agent loop, so the hook hands each event to a detached copy (runner.ts),
 * dated by when the hook process started: the payload carries no time.
 *
 * Only two tools wait for the user in a way a hook sees, its question and its
 * permission request, identified by the call id PreToolUse and PostToolUse
 * share. A tool approval the permission policy asks for fires nothing: no
 * hook reports it, so it is not alerted (docs/agent-integrations.md).
 */
export function antigravitySteps(input: HookInput, options: HookOptions): HookStep[] {
  if (!(input.conversationId ?? input.session_id)) return [];
  const tool = typeof input.toolCall?.name === 'string' ? input.toolCall.name : '';
  const prompt = Object.hasOwn(ANTIGRAVITY_PROMPTS, tool) ? ANTIGRAVITY_PROMPTS[tool] : undefined;
  // The call id PreToolUse and PostToolUse share (1.5.4 and later).
  const id = typeof input.toolCall?.id === 'string' && input.toolCall.id ? input.toolCall.id : null;
  switch (input.hook_event_name) {
    case 'PreToolUse':
      if (!prompt || (options.alerts && !options.alerts.includes(prompt.alert))) return [];
      return [
        {
          op: 'notify',
          // Without an id (before 1.5.4), each opening is its own prompt.
          correlation: JSON.stringify([
            'tool',
            tool,
            id ?? `${canonical(input.toolCall?.args ?? null)}${eventSuffix(input)}`,
          ]),
          reason: prompt.reason,
        },
      ];
    case 'PostToolUse':
      if (!prompt) return [];
      // Before 1.5.4 another hook may have rewritten the arguments in
      // between, so nothing names the call: the conversation's prompts
      // opened before this result close (one tool runs at a time).
      return id
        ? [{ op: 'resolve', correlation: JSON.stringify(['tool', tool, id]) }]
        : [{ op: 'resolve-session', prompts: true }];
    // Before every model call: nothing is waiting for the user then. The
    // first of an execution follows the user's message or a finished
    // background task; a later one may follow a Stop another hook turned
    // into a continuation (agy 1.5.17 numbers it 1), whose finished alert
    // was too early and closes here.
    case 'PreInvocation':
      return [{ op: 'resolve-session' }];
    case 'Stop': {
      // Background tasks still run: their end wakes the agent and stops it
      // again; that stop alerts. Every other stop alerts, also one ending a
      // continuation another Stop hook asked for (`continuationActive`,
      // false in 1.5.17 even then): if the turn goes on, the next model
      // call closes the alert.
      if (input.fullyIdle === false) return [ENDED];
      const end = antigravityEnd(input);
      if (end === 'cancelled' || !options.finished) return [ENDED];
      return end === 'error'
        ? [ENDED, { op: 'notify', correlation: `${STOPPED}${eventSuffix(input)}`, reason: 'error' }]
        : finishedSteps(options, eventSuffix(input));
    }
    default:
      return [];
  }
}
