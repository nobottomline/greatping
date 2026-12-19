import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import {
  parseWindowsShellCommand,
  windowsShellCommand,
} from '../../../../plugins/shared/windows-command.mjs';
import { withConfigLock } from '../config';
import {
  antigravityPlugin,
  antigravityTrace,
  pluginDisabled,
  pluginFile,
  pluginProblem,
  writePlugin,
} from './antigravity';
import { type AlertOptions, supportedPromptAlerts } from './coverage';
import { type Detection, detectHost, findHostCommand } from './detection';
import {
  ANTIGRAVITY_PROMPT_TOOLS,
  CLAUDE_ALERTS,
  type ClaudeAlert,
  GEMINI_ALERTS,
  type HookInput,
} from './events';
import { fromProfiles, observerExit } from './hosts';
import type { ProfileHostId } from './hosts/ids';
import type { HostProfile } from './hosts/types';
import {
  ConcurrentChange,
  type HookGroup,
  type HookHandler,
  hookGroups,
  type Json,
  readJson,
  readJsonSnapshot,
  type Snapshot,
  snapshot,
  unchanged,
  writeJson,
  writeText,
} from './json-file';
import { JsoncText } from './jsonc-edit';
import {
  cacheProblem,
  guiHost,
  guiPathProblem,
  type Launcher,
  type LauncherTie,
  launcherFor,
  launcherProblem,
  launcherTie,
  legacyWindowsCommand,
  parseShellCommand,
  runningFromPackageCache,
  sameLauncher,
  shellCommand,
  unsafeLauncher,
  windowsFailOpen,
} from './launcher';
import { codexHome, copilotHome, geminiDir, geminiSettings, PACKAGE_SCRIPT, qwenHome } from './mcp';
import { nativeHome, nativeRegistrationPath } from './native-adapters';
import { fingerprint, forgetAsset, type OwnedAsset, ownedAssets, recordAsset } from './ownership';
import { claudeHome } from './plugins';
import {
  dropScript,
  insertScriptBlock,
  removeScriptBlock,
  scriptBlock,
  scriptSnapshot,
  splitScript,
  validateScript,
} from './script-block';
import { silentInvocation, silentShellCommand } from './shell-command';
import type { HostId } from './state';
import { TomlTables } from './toml-edit';

/**
 * GreatPing's hooks in an agent host's settings. The host's own file is the
 * source of truth: GreatPing finds its entries by their `greatping hook <host>`
 * invocation and never touches anything else.
 */

interface HookEvent {
  event: string;
  matcher?: string;
  /**
   * Run in the foreground. Hooks are asynchronous so a slow network never
   * delays the agent, except where the host may exit right after the event
   * and drop a background hook (Codex exec and single-turn Claude SDK runs).
   */
  sync?: boolean;
}

export interface HostHooks {
  id: HostId;
  /**
   * The host reads comments and trailing commas in its settings (Gemini CLI,
   * Qwen Code): they are read the same way and GreatPing edits only its own
   * hook events, keeping the rest of the text.
   */
  jsonc?: true;
  /**
   * Schema-checked grouped settings. Refuse unknown events when a host would
   * ignore the whole setting. The event map can live below the usual hooks key,
   * with a separate switch that setup may initialize but never override.
   */
  schema?: {
    path?: string[];
    events?: readonly string[];
    enabled?: string[];
    group(value: unknown): boolean;
  };
  /** A top-level array of TOML hook tables, with the host's field names and schema. */
  toml?: {
    event(entry: Json): string;
    entry(event: HookEvent, command: string): Json;
    validate(entries: Json[]): string | null;
    /** A reason this installed version cannot safely load these event names. */
    versionProblem?(command: string | null): string | null;
    /** Optional native schema check of the candidate text, before replacing the file. */
    validateEdit?(text: string, command: string | null): void;
  };
  native?: boolean;
  name: string;
  settingsPath(): string;
  /**
   * The settings file is GreatPing's own (a hook file among the host's, as
   * Copilot CLI loads every `hooks/*.json`): its entries are handlers with
   * their matcher, written whole, and recorded with a fingerprint so a file
   * someone changed is never overwritten or deleted.
   */
  ownedFile?: { wrap(hooks: Record<string, HookHandler[]>): Json };
  /**
   * The settings path is a plugin folder GreatPing owns whole (Antigravity):
   * its `hooks.json` holds one named group of events, written with the
   * folder and recorded with the folder's fingerprint.
   */
  plugin?: true;
  /** A shell config with a GreatPing-owned block, leaving the rest of the file untouched. */
  script?: {
    render(hooks: (HookEvent & { handler: HookHandler })[]): string;
    /** Why the installed host cannot load this generation's events, if it cannot. */
    versionProblem?(command: string | null): string | null;
  };
  /** Installed software, local traces only, or neither. */
  detect(): Detection;
  events: HookEvent[];
  /** The host only accepts shell strings. Install them with a silent, fail-open wrapper. */
  silentShell?: true;
  /** Why an installed hook is disabled by this host's settings, if it is. */
  disabled?(settings: Json): string | null;
  /** Alert types the user can choose one by one (`--alerts`); all by default. */
  alerts?: ClaudeAlert[];
  handler(launcher: Launcher, hookArgs: string[], sync: boolean): HookHandler;
  /** What the user must do before new hooks run, if anything. */
  activation: string;
}

const CLAUDE_EVENTS: HookEvent[] = [
  // A native question: the AskUserQuestion tool is about to ask.
  { event: 'PreToolUse', matcher: 'AskUserQuestion' },
  // A permission dialog, unless auto mode decides without the user.
  { event: 'PermissionRequest', matcher: '.*' },
  // An MCP server asks for input in a dialog, and that dialog closing.
  {
    event: 'Notification',
    matcher: 'elicitation_dialog|elicitation_url_dialog|elicitation_complete|elicitation_response',
  },
  // The prompt closed: the tool ran, failed or was denied.
  { event: 'PostToolUse', matcher: '.*' },
  { event: 'PostToolUseFailure', matcher: '.*' },
  { event: 'PermissionDenied', matcher: '.*' },
  // Every call of a batch resolved, denials in a dialog or a `-p` run included.
  { event: 'PostToolBatch' },
  // The user is back or the turn is over: nothing from before is still waiting.
  { event: 'UserPromptSubmit' },
  { event: 'Stop', sync: true },
  // The turn ended on an API error.
  { event: 'StopFailure', sync: true },
  { event: 'SessionEnd', sync: true },
];

const CODEX_EVENTS: HookEvent[] = [
  // Its question tool asking, and answered.
  { event: 'PreToolUse', matcher: 'request_user_input' },
  { event: 'PostToolUse', matcher: 'request_user_input' },
  // Esc ends the turn without Stop. Codex waits for it (at most 3 s), so the
  // next turn, and any question it asks, comes after this hook is done.
  { event: 'Interrupt', sync: true },
  { event: 'Stop', sync: true },
  { event: 'UserPromptSubmit' },
  { event: 'SessionStart' },
  { event: 'SessionEnd', sync: true },
];

// Gemini CLI awaits every hook and has no asynchronous handlers; the CLI
// returns at once and hands network work to a detached process (runner.ts).
const GEMINI_EVENTS: HookEvent[] = [
  // A confirmation (approval or its question tool) is about to show.
  { event: 'Notification' },
  // A call ran: the confirmations of its batch were answered.
  { event: 'AfterTool' },
  // The user sent a prompt: nothing from before is still waiting.
  { event: 'BeforeAgent' },
  // The turn is over and Gemini waits for the next prompt.
  { event: 'AfterAgent' },
  { event: 'SessionEnd' },
];

/**
 * Gemini runs a hook with `bash -c` (PowerShell on Windows) and reads its
 * output, stdout or else stderr, as a decision; an exit code other than 0 or 1
 * denies the event, which for BeforeAgent blocks the user's prompt. A launcher
 * that disappeared must therefore fail silently and successfully. On Windows
 * Gemini runs `<command>; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`
 * through PowerShell: the call operator starts a quoted program path, `*>
 * $null` drops every output stream, the catch swallows a program that cannot
 * start, and the exit code Gemini then checks is reset to 0.
 */
const FAIL_OPEN = ['>/dev/null', '2>&1', '||', 'true'];
function geminiCommand(parts: string[]): string {
  if (process.platform === 'win32') return windowsFailOpen(shellCommand(parts));
  return `${shellCommand(parts)} ${FAIL_OPEN.join(' ')}`;
}

/**
 * Files Gemini CLI keeps in ~/.gemini. The folder alone says nothing since
 * Antigravity keeps its own data and customizations there too.
 */
const GEMINI_FILES = [
  'settings.json',
  'installation_id',
  'google_accounts.json',
  'oauth_creds.json',
  'trustedFolders.json',
  'projects.json',
  'state.json',
];
const geminiTrace = () =>
  GEMINI_FILES.map((name) => join(geminiDir(), name)).find((path) => existsSync(path));
const existing = (path: string) => (existsSync(path) ? path : undefined);

/**
 * Qwen Code: Claude-shaped events and settings, shell-string commands only.
 * Asynchronous hooks feed their output into the next model request, so the
 * hook prints nothing; it hands each event to a detached copy of itself and
 * returns at once (runner.ts). Stop and SessionEnd are synchronous: Qwen
 * kills still-running hooks when it exits after a `-p` turn.
 */
const QWEN_EVENTS: HookEvent[] = [
  // An approval or question dialog is about to show.
  { event: 'PermissionRequest' },
  // The prompt closed: the tool ran or failed; the batch resolved, denials included.
  { event: 'PostToolUse' },
  { event: 'PostToolUseFailure' },
  { event: 'PostToolBatch' },
  { event: 'UserPromptSubmit' },
  { event: 'Stop', sync: true },
  // The turn ended on an API error; Qwen does not wait for this one.
  { event: 'StopFailure' },
  { event: 'SessionEnd', sync: true },
];

/**
 * Copilot CLI events, camelCase: their payloads carry no event name, so each
 * handler names its event with `--event`. Never `preToolUse` (a hook that
 * fails denies the call) or `permissionRequest` (it runs before the rules
 * engine, for calls nobody is asked about).
 */
const COPILOT_EVENTS: HookEvent[] = [
  // A prompt shown to the user: a permission, or a form (an MCP elicitation).
  // `-p` reports one too and denies it at once; the 1.5 s hold drops it.
  { event: 'notification', matcher: 'permission_prompt|elicitation_dialog' },
  // A tool ran: the prompt before it was answered.
  { event: 'postToolUse' },
  { event: 'postToolUseFailure' },
  { event: 'userPromptSubmitted' },
  { event: 'agentStop' },
  { event: 'sessionEnd' },
];

/**
 * Antigravity runs every hook synchronously inside its agent loop, with a
 * 30 s default timeout; the CLI hands each event to a detached copy of
 * itself and returns at once (runner.ts). Only its question and permission
 * tools wait for the user in a way a hook sees; nothing reports a tool
 * approval (docs/agent-integrations.md).
 */
const ANTIGRAVITY_TOOLS = ANTIGRAVITY_PROMPT_TOOLS.join('|');
const ANTIGRAVITY_EVENTS: HookEvent[] = [
  // Its question or permission tool is about to ask.
  { event: 'PreToolUse', matcher: ANTIGRAVITY_TOOLS },
  // That tool returned: answered, skipped or refused.
  { event: 'PostToolUse', matcher: ANTIGRAVITY_TOOLS },
  // Before each model call; the first of an execution follows the user's message.
  { event: 'PreInvocation' },
  // The execution loop ended: the turn is over.
  { event: 'Stop' },
];

/**
 * Antigravity reads a PreToolUse hook's output as its decision: `{}` denies
 * the call, and so do a failing command (exit code other than 0), output
 * that is not JSON and a hook it kills at its timeout. Empty output with exit
 * code 0 leaves the call to the next hook and the permission policy, as no
 * hook would (checked with agy 1.5.17; scripts/verify-antigravity.mjs).
 *
 * So the command prints nothing and always exits 0 within about 4 s, even
 * when the launcher is gone or hangs before Node can start its own deadline,
 * in uninterruptible I/O included. On macOS and Linux (`sh -c`) it runs
 * GreatPing in the background with the hook's input (an asynchronous command
 * gets /dev/null as stdin, hence fd 3), in a process group of its own where
 * the shell allows it (`set -m`; dash without a terminal does not), and
 * polls it instead of waiting: past the deadline it kills the group and the
 * launcher's whole process tree (found through `pgrep -P`, children before
 * their parent, for shells without a group of its own) and returns without
 * waiting for them.
 * GreatPing's own hook returns within a Node start, so events still reach
 * their detached copies in the order Antigravity runs them. On Windows
 * (cmd.exe, which gets the string exactly as written) the PowerShell
 * launcher is followed by `& exit /b 0` and is not bounded: a hang there
 * meets the timeout, which fails that one call (Windows is not qualified).
 */
const ANTIGRAVITY_WRAP = {
  head: 'exec 3<&0; set -m 2>/dev/null; ',
  tail: ' <&3 >/dev/null 2>&1 3<&- & p=$!; exec 3<&-; set +m 2>/dev/null; k() { for c in $(pgrep -P "$1" 2>/dev/null); do k "$c"; done; kill -9 "$1" 2>/dev/null; }; d=$(($(date +%s) + 4)); while kill -0 $p 2>/dev/null; do if [ "$(date +%s)" -ge "$d" ]; then kill -9 -$p 2>/dev/null; k $p; break; fi; sleep 0.05 2>/dev/null || sleep 1; done; exit 0',
};
/** Forms earlier builds of this integration wrote on macOS and Linux, rewritten by setup. */
const ANTIGRAVITY_EARLIER = [
  {
    head: 'exec 3<&0; set -m 2>/dev/null; ',
    tail: ' <&3 >/dev/null 2>&1 3<&- & p=$!; exec 3<&-; set +m 2>/dev/null; d=$(($(date +%s) + 4)); while kill -0 $p 2>/dev/null; do if [ "$(date +%s)" -ge "$d" ]; then pkill -9 -P $p 2>/dev/null; kill -9 -$p 2>/dev/null || kill -9 $p 2>/dev/null; break; fi; sleep 0.05 2>/dev/null || sleep 1; done; exit 0',
  },
  {
    head: 'exec 3<&0; ',
    tail: ' <&3 >/dev/null 2>&1 3<&- & p=$!; exec 3<&-; (sleep 4; kill -9 $p) >/dev/null 2>&1 & w=$!; wait $p; kill $w 2>/dev/null; exit 0',
  },
  { head: '', tail: ' >/dev/null 2>&1 || true' },
];
const ANTIGRAVITY_WINDOWS = { head: '', tail: ' >NUL 2>&1 & exit /b 0' };
function antigravityCommand(parts: string[]): string {
  const { head, tail } = process.platform === 'win32' ? ANTIGRAVITY_WINDOWS : ANTIGRAVITY_WRAP;
  return `${head}${shellCommand(parts)}${tail}`;
}
/** The invocation inside an Antigravity command string, or null in no form GreatPing writes. */
function antigravityInvocation(command: string): string | null {
  for (const { head, tail } of [ANTIGRAVITY_WRAP, ANTIGRAVITY_WINDOWS, ...ANTIGRAVITY_EARLIER])
    if (command.startsWith(head) && command.endsWith(tail))
      return command.slice(head.length, command.length - tail.length);
  return null;
}

function nativeDescriptor(id: 'opencode' | 'pi' | 'cursor'): HostHooks {
  return {
    id,
    native: true,
    name: id === 'cursor' ? 'Cursor IDE' : id === 'pi' ? 'Pi' : 'OpenCode',
    settingsPath: () =>
      join(
        nativeHome(id),
        id === 'cursor' ? 'hooks.json' : id === 'pi' ? 'settings.json' : 'opencode.json',
      ),
    detect: () => detectHost(id, () => existing(nativeHome(id))),
    events: [],
    handler: () => {
      throw new Error('Use the native adapter through greatping setup.');
    },
    activation:
      id === 'cursor'
        ? 'Reload Cursor IDE, then check GreatPing in Customize; allow local plugins if asked.'
        : id === 'pi'
          ? 'Restart Pi to load the GreatPing extension.'
          : // OpenCode 2 runs plugins in its background service.
            'Restart OpenCode to load the GreatPing adapter (OpenCode 2: opencode service restart).',
  };
}

export const HOSTS: Record<HostId, HostHooks> = {
  ...(fromProfiles(profileHooks) as Record<ProfileHostId, HostHooks>),
  cursor: nativeDescriptor('cursor'),
  opencode: nativeDescriptor('opencode'),
  pi: nativeDescriptor('pi'),
  qwen: {
    id: 'qwen',
    name: 'Qwen Code',
    jsonc: true,
    settingsPath: () => join(qwenHome(), 'settings.json'),
    detect: () => detectHost('qwen', () => existing(qwenHome())),
    events: QWEN_EVENTS,
    handler: (launcher, hookArgs, sync) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...hookArgs]),
      ...(sync ? {} : { async: true }),
      // Seconds.
      timeout: 10,
    }),
    activation: 'Restart Qwen Code (or reopen /hooks) to load the hooks.',
  },
  copilot: {
    id: 'copilot',
    name: 'Copilot CLI',
    // Copilot CLI loads every hooks/*.json; this one is GreatPing's alone.
    settingsPath: () => join(copilotHome(), 'hooks', 'greatping.json'),
    ownedFile: { wrap: (hooks) => ({ version: 1, hooks }) },
    detect: () =>
      detectHost(
        'copilot',
        () =>
          existing(copilotHome()) ??
          existing(join(homedir(), 'Library', 'Caches', 'copilot', 'pkg')),
      ),
    events: COPILOT_EVENTS,
    // Copilot CLI waits for these hooks; the CLI hands each event to a
    // detached copy of itself and returns at once (runner.ts).
    handler: (launcher, hookArgs) => {
      const command = copilotCommand([launcher.command, ...launcher.args, ...hookArgs]);
      return {
        type: 'command',
        ...(process.platform === 'win32' ? { powershell: command } : { bash: command }),
        timeoutSec: 10,
      };
    },
    activation: 'Start a new Copilot CLI session to load the hooks.',
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    alerts: CLAUDE_ALERTS,
    settingsPath: () => join(claudeHome(), 'settings.json'),
    // A fresh installation may not have created its settings directory yet.
    detect: () => detectHost('claude', () => existing(claudeHome())),
    events: CLAUDE_EVENTS,
    // Exec form: no shell, so paths with spaces need no quoting. Attention
    // hooks are async; Stop and SessionEnd finish before host teardown.
    handler: (launcher, hookArgs, sync) => ({
      type: 'command',
      command: launcher.command,
      args: [...launcher.args, ...hookArgs],
      ...(sync ? {} : { async: true }),
      timeout: 10,
    }),
    activation: 'Start a new Claude Code session to load the hooks.',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    settingsPath: () => join(codexHome(), 'hooks.json'),
    detect: () => detectHost('codex', () => existing(codexHome())),
    events: CODEX_EVENTS,
    handler: (launcher, hookArgs, sync) => ({
      type: 'command',
      command: shellCommand([launcher.command, ...launcher.args, ...hookArgs]),
      ...(sync ? {} : { async: true }),
      // Codex clamps SessionEnd hooks to 3 seconds.
      timeout: 10,
    }),
    activation: 'Codex runs new hooks only after you trust them: open Codex and review /hooks.',
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    // GreatPing's own plugin folder in ~/.gemini/config/plugins, which the
    // App, the CLI and the IDE all load.
    settingsPath: antigravityPlugin,
    plugin: true,
    detect: () => detectHost('antigravity', antigravityTrace),
    events: ANTIGRAVITY_EVENTS,
    handler: (launcher, hookArgs) => ({
      type: 'command',
      command: antigravityCommand([launcher.command, ...launcher.args, ...hookArgs]),
      // Seconds. The hook returns at once; this only bounds a stuck one.
      timeout: 10,
    }),
    activation:
      'Start a new Antigravity CLI session, or restart the Antigravity App, to load the GreatPing plugin.',
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    jsonc: true,
    settingsPath: geminiSettings,
    detect: () => detectHost('gemini', geminiTrace),
    events: GEMINI_EVENTS,
    alerts: GEMINI_ALERTS,
    // The name is what /hooks lists and turns on or off for every event at once.
    handler: (launcher, hookArgs) => ({
      type: 'command',
      name: 'greatping',
      description: 'Alerts your phone through GreatPing when Gemini CLI needs you',
      command: geminiCommand([launcher.command, ...launcher.args, ...hookArgs]),
      // Milliseconds. The hook returns at once; this only bounds a stuck one.
      timeout: 5000,
    }),
    activation: 'Start a new Gemini CLI session; Gemini runs hooks only in trusted folders.',
  },
};

/** A profile host's hooks, set up directly like Qwen Code's. */
function profileHooks(profile: HostProfile): HostHooks {
  const detect = () => detectHost(profile.id, profile.traces);
  if (profile.native) {
    return {
      id: profile.id,
      name: profile.name,
      native: true,
      settingsPath: () => nativeRegistrationPath(profile.id) ?? '',
      detect,
      events: [],
      handler: () => {
        throw new Error('Use the native adapter through greatping setup.');
      },
      activation: profile.activation,
    };
  }
  return {
    ...profile.hooks,
    id: profile.id,
    name: profile.name,
    detect,
  };
}

/**
 * What a directly set-up host's hooks alert on besides finished turns, where
 * the host offers no choice; Claude Code's alert types are chosen.
 */
export const HOST_ALERTS: Partial<Record<HostId, ClaudeAlert[]>> = {
  codex: supportedPromptAlerts('codex'),
  qwen: supportedPromptAlerts('qwen'),
  copilot: supportedPromptAlerts('copilot'),
  antigravity: supportedPromptAlerts('antigravity'),
  ...fromProfiles((profile) => supportedPromptAlerts(profile.id)),
};

interface OwnHandler {
  command: string;
  args: string[];
  finished: boolean;
  alerts: ClaudeAlert[];
  /** Whether the handler names its alerts (`--alerts`) rather than all by default. */
  explicit: boolean;
  async: boolean;
  /** Why the command must be rewritten although it runs, if it must. */
  unsafe: string | null;
  /** The shell string as installed, for hosts that run one. */
  installed: string | null;
  /** An event bound to an invocation that must return a nonzero code. */
  observerEvent?: string;
}

const observerEnd = () =>
  process.platform === 'win32' ? ' >NUL 2>&1 & exit /b 1' : ' >/dev/null 2>&1; exit 1';

/**
 * The installation journal, read (and validated) the first time it is asked
 * for and no more: a pass over a host's handlers compares each with it, and
 * most return before they need it.
 */
function journalOnce(): () => OwnedAsset[] {
  let assets: OwnedAsset[] | undefined;
  return () => (assets ??= ownedAssets());
}

/** GreatPing's invocation in a handler, or null for anyone else's handler. */
function ownHandler(
  host: HostId,
  handler: unknown,
  path?: string,
  journal: () => OwnedAsset[] = ownedAssets,
): OwnHandler | null {
  if (!handler || typeof handler !== 'object') return null;
  const fields = handler as {
    command?: unknown;
    args?: unknown;
    bash?: unknown;
    powershell?: unknown;
  };
  // Copilot CLI runs `bash` on macOS and Linux and `powershell` on Windows.
  const command = [
    fields.command,
    process.platform === 'win32' ? fields.powershell : fields.bash,
  ].find((value): value is string => typeof value === 'string');
  const args = fields.args;
  if (command === undefined || (HOSTS[host].toml && Array.isArray(args))) return null;
  // Antigravity's fail-open ending is part of the form GreatPing writes.
  const silent = HOSTS[host].silentShell;
  if (silent && (handler as HookHandler).type !== 'command') return null;
  const observerSuffix = observerEnd();
  const guarded = !Array.isArray(args) && command.endsWith(observerSuffix);
  const shell = HOSTS[host].toml
    ? tomlInvocation(command)
    : host === 'antigravity'
      ? antigravityInvocation(command)
      : silent && !Array.isArray(args)
        ? (silentInvocation(command) ?? command)
        : guarded
          ? command.slice(0, -observerSuffix.length)
          : command;
  if (shell === null) return null;
  const parts = Array.isArray(args)
    ? [shell, ...args.filter((arg): arg is string => typeof arg === 'string')]
    : parseShellCommand(shell);
  // Gemini's fail-open ending is part of the form GreatPing writes, not of
  // the invocation.
  const core =
    host === 'gemini' && parts.slice(-FAIL_OPEN.length).join(' ') === FAIL_OPEN.join(' ')
      ? parts.slice(0, -FAIL_OPEN.length)
      : parts;
  const at = core.indexOf('hook');
  if (at < 0 || core[at + 1] !== host) return null;
  // GreatPing's handler is exactly a form it writes: the launcher, `hook
  // <host>` and only its own flags. A longer shell line that contains one
  // (`… && audit`, `…; other`, a pipe, extra arguments) is the user's own.
  const tail = core.slice(at + 2);
  if (!ownTail(tail)) return null;
  const eventFlag = core.indexOf('--event', at + 2);
  const event = eventFlag < 0 ? undefined : core[eventFlag + 1];
  if (guarded && !observerExit(host, event)) return null;
  const toml = HOSTS[host].toml;
  if (toml) {
    const entry = handler as Json;
    if (tail.length > 1 || (tail.length === 1 && tail[0] !== '--finished')) return null;
    // The launcher can also be copied into a user's differently scoped rule.
    // Only the table shape we write, including its matcher/name, is ours.
    if (
      !HOSTS[host].events.some((event) => {
        const expected = Object.entries(toml.entry(event, command));
        return (
          Object.keys(entry).length === expected.length &&
          expected.every(([key, value]) => entry[key] === value)
        );
      })
    )
      return null;
  }
  const [executable = '', ...rest] = core;
  // A shell line starting with a variable assignment runs something else.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(executable)) return null;
  let earlier: string | null = null;
  if (!Array.isArray(args)) {
    const form = writtenForm(host, guarded ? shell : command, core);
    if (form === null) return null;
    earlier = form;
  }
  const recorded = journal().some(
    (asset) =>
      asset.kind === 'hooks' &&
      asset.host === host &&
      (!HOSTS[host].toml || asset.path === path) &&
      asset.launcher?.command === executable &&
      asset.launcher.args.length === at - 1 &&
      asset.launcher.args.every((arg, index) => core[index + 1] === arg),
  );
  // Claude Code and Codex hooks of earlier releases carry no journal entry;
  // Gemini CLI's never existed without one, so only an unmistakable launcher
  // (the greatping command, or Node running the published package) counts.
  const recognizable =
    host === 'gemini' || host === 'antigravity' || HOSTS[host].schema
      ? (at === 1 && /^greatping(?:\.(?:cmd|exe))?$/.test(basename(executable))) ||
        (at === 2 &&
          /^node(?:\.exe)?$/.test(basename(executable)) &&
          PACKAGE_SCRIPT.test(core[1] ?? ''))
      : /^greatping(?:\.(?:cmd|exe))?$/.test(basename(executable)) ||
        parts.slice(1, at).some((part) => /(?:^|[/\\])greatping(?:[/\\]|$)/.test(part));
  if (!recorded && (HOSTS[host].toml || !recognizable)) return null;
  const choices = HOSTS[host].alerts ?? CLAUDE_ALERTS;
  const alertFlag = core.indexOf('--alerts', at + 2);
  // A set, in the host's order: repeats and order in the flag do not matter.
  const listed = (core[alertFlag + 1] ?? '').split(',');
  const alerts = alertFlag < 0 ? choices : choices.filter((choice) => listed.includes(choice));
  return {
    command: executable,
    args: rest.slice(0, at - 1),
    finished: core.slice(at + 2).includes('--finished'),
    explicit: alertFlag >= 0,
    alerts,
    async: (handler as HookHandler).async === true,
    unsafe:
      (silent && Array.isArray(args) ? 'this host does not accept exec-form hooks' : null) ||
      unsafeLauncher(silent || guarded ? shell : command, executable) ||
      earlier,
    installed: Array.isArray(args) ? null : command,
    ...(guarded && event !== undefined ? { observerEvent: event } : {}),
  };
}

/** Flags GreatPing writes after `hook <host>`: alone, or with one value. */
const OWN_FLAGS = new Set(['--finished']);
const OWN_OPTIONS = new Set(['--alerts', '--event']);

function ownTail(tail: string[]): boolean {
  for (let index = 0; index < tail.length; index++) {
    const part = tail[index] ?? '';
    if (OWN_FLAGS.has(part)) continue;
    const value = tail[index + 1];
    if (OWN_OPTIONS.has(part) && value !== undefined && /^[\w,.-]+$/.test(value)) {
      index++;
      continue;
    }
    return false;
  }
  return true;
}

const WINDOWS_FAIL_OPEN = /^try \{ & (.+) \*> \$null \} catch \{\}; \$global:LASTEXITCODE = 0$/;

/**
 * Whether `command` is a shell string GreatPing writes for `core` (the parsed
 * invocation): `''` for the current form, a reason to rewrite it for an
 * earlier GreatPing form, or null for anything else.
 */
function writtenForm(host: HostId, command: string, core: string[]): string | null {
  const plain = shellCommand(core);
  const windows = process.platform === 'win32';
  const olderWindows = (inner: string | null) =>
    inner !== null && inner !== plain && parseWindowsShellCommand(inner) !== null
      ? 'written by an older GreatPing'
      : null;
  if (HOSTS[host].silentShell) {
    if (command === silentShellCommand(core)) return '';
    if (command === plain) return 'missing the silent, fail-open wrapper';
    return windows ? olderWindows(silentInvocation(command) ?? command) : null;
  }
  if (HOSTS[host].toml) {
    if (tomlCommand(core) === command) return '';
    const tail = tomlTail();
    return windows && command.endsWith(tail) ? olderWindows(command.slice(0, -tail.length)) : null;
  }
  switch (host) {
    case 'gemini': {
      if (command === geminiCommand(core)) return '';
      if ((!windows && command === plain) || (windows && command === `& ${plain}`))
        return 'a missing launcher would make Gemini CLI deny events';
      if (!windows) return null;
      const inner =
        WINDOWS_FAIL_OPEN.exec(command)?.[1] ??
        (command.startsWith('& ') ? command.slice(2) : null);
      return olderWindows(inner);
    }
    case 'antigravity':
      // Inside GreatPing's own plugin folder: any other form is an earlier one.
      return command === antigravityCommand(core) ? '' : 'written in an earlier form';
    case 'copilot': {
      if (command === copilotCommand(core)) return '';
      if (!windows) return null;
      if (command === plain)
        return 'PowerShell cannot start a quoted program path without the call operator';
      const inner = command.startsWith('& ') ? command.slice(2) : command;
      return olderWindows(inner);
    }
    default:
      if (command === plain) return '';
      // A Windows form GreatPing encoded (its argv round-trips exactly):
      // the current PowerShell form is ok (including when inspected on another
      // platform), while an older spelling (legacyLiteral or bare powershell.exe)
      // is recognized and flagged for repair.
      if (parseWindowsShellCommand(command) !== null)
        return command === windowsShellCommand(core) ? '' : 'written by an older GreatPing';
      // GreatPing 0.5.2 wrote Windows hooks for cmd.exe directly.
      return command === legacyWindowsCommand(core) ? 'written by an older GreatPing' : null;
  }
}

const tomlTail = () =>
  process.platform === 'win32' ? ' >NUL 2>&1 & exit /b 0' : ' >/dev/null 2>&1 || true';

function tomlInvocation(command: string): string {
  const tail = tomlTail();
  return command.endsWith(tail) ? command.slice(0, -tail.length) : command;
}

function tomlCommand(parts: string[]): string {
  return `${shellCommand(parts)}${tomlTail()}`;
}

/** Copilot CLI runs `powershell` hooks through PowerShell, which needs the call operator. */
function copilotCommand(parts: string[]): string {
  const command = shellCommand(parts);
  return process.platform === 'win32' ? `& ${command}` : command;
}

/**
 * The handlers of one event: inside matcher groups, or the entries themselves
 * (Copilot CLI; Antigravity's events without a matcher).
 */
function handlersOf(host: HostHooks, entries: unknown): unknown[] {
  const list = Array.isArray(entries) ? entries : [];
  return host.ownedFile
    ? list
    : list.flatMap((group) =>
        Array.isArray(group?.hooks) ? group.hooks : host.plugin ? [group] : [],
      );
}

/** The events of GreatPing's named group in its Antigravity plugin's hooks.json. */
function pluginGroups(file: Json | null): Record<string, HookGroup[]> {
  const group = file?.greatping;
  return group && typeof group === 'object' && !Array.isArray(group)
    ? (group as Record<string, HookGroup[]>)
    : {};
}

/** `fingerprint` of a single file holding `text`: its empty relative path, then its bytes. */
const textFingerprint = (text: string) =>
  createHash('sha256').update('\0').update(text).digest('hex');

const changedOwnFile = (path: string) =>
  `${path} was changed after GreatPing wrote it, or GreatPing did not write it; it is left as it is. Remove or rename it, then run setup again.`;

/**
 * Why GreatPing's own hook file must be left as it is: it exists but is not
 * a plain file holding exactly what GreatPing wrote and recorded. `text` is
 * the content to judge, from the snapshot a write is checked against.
 */
function ownedFileProblem(path: string, text?: string | null, recorded = path): string | null {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) return changedOwnFile(recorded);
  const asset = ownedAssets().find((item) => item.kind === 'hooks' && item.path === recorded);
  const actual = text === undefined || text === null ? fingerprint(path) : textFingerprint(text);
  return asset?.fingerprint && actual === asset.fingerprint ? null : changedOwnFile(recorded);
}

function isOwnGroup(host: HostId, group: unknown, journal = journalOnce()): boolean {
  const handlers = (group as HookGroup | null)?.hooks;
  return (
    Array.isArray(handlers) &&
    handlers.some((handler) => ownHandler(host, handler, undefined, journal))
  );
}

function removeOwnHandlers(host: HostId, groups: HookGroup[]): HookGroup[] {
  const journal = journalOnce();
  return groups.flatMap((group) => {
    if (!isOwnGroup(host, group, journal)) return [group];
    const hooks = group.hooks.filter((handler) => !ownHandler(host, handler, undefined, journal));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
}

export function selectedAlerts(host: HostHooks): ClaudeAlert[] {
  const all = host.alerts ?? CLAUDE_ALERTS;
  if (host.plugin || host.script) return [...all];
  let groups: Record<string, HookGroup[]>;
  try {
    if (host.schema) {
      const { document, path } = strictDocument(host);
      groups = strictGroups(host, document, path);
    } else groups = settingsGroups(host);
  } catch {
    return [...all];
  }
  return decidingHandler(host, groups)?.alerts ?? [...all];
}

/**
 * The GreatPing handler whose flags state the installed choice of alerts and
 * of finished turns, independent of the file's key order: one in an event
 * every selection installs, in the host's order; else one with an explicit
 * `--alerts`, in the host's then alphabetical order of events.
 */
function decidingHandler(
  host: HostHooks,
  groups: Record<string, HookGroup[]>,
  ownByEvent?: Map<string, OwnHandler[]>,
): OwnHandler | undefined {
  const always = new Set(selectedEvents(host, []).map(({ event }) => event));
  const order = [
    ...new Set([...host.events.map(({ event }) => event), ...Object.keys(groups).sort()]),
  ];
  const path = ownByEvent ? undefined : host.settingsPath();
  const journal = ownByEvent ? undefined : journalOnce();
  const owned = order.flatMap((event) =>
    (
      ownByEvent?.get(event) ??
      (ownByEvent
        ? []
        : handlersOf(host, groups[event])
            .map((handler) => ownHandler(host.id, handler, path, journal))
            .filter((own): own is OwnHandler => own !== null))
    ).map((own) => ({ event, own })),
  );
  return (
    owned.find(({ event }) => always.has(event)) ??
    owned.find(({ own }) => own.explicit) ??
    owned[0]
  )?.own;
}

function selectedEvents(host: HostHooks, alerts: ClaudeAlert[]): HookEvent[] {
  // Gemini's Notification only opens prompts; AfterTool and the turn events close them.
  if (host.id === 'gemini')
    return host.events.filter(({ event }) => event !== 'Notification' || alerts.length > 0);
  if (host.id !== 'claude') return host.events;
  return host.events.filter(({ event }) =>
    event === 'PreToolUse'
      ? alerts.includes('questions')
      : event === 'PermissionRequest'
        ? alerts.includes('permissions')
        : true,
  ); // Notification also closes tool dialogs; keep its cleanup events.
}

export interface HooksState {
  /** off: not installed; ok: complete and runnable; broken: cannot run; outdated: events missing. */
  status: 'off' | 'ok' | 'broken' | 'outdated';
  finished: boolean;
  problem: string | null;
  /** Options of the recognized handler for each installed alert event. */
  signals?: Record<string, AlertOptions>;
  /** The installed invocation, for a probe run. */
  invocation: { command: string; args: string[]; observerEvent?: string } | null;
  /** The settings file exists but cannot be read in the host's format; setup must not write it. */
  unreadable?: boolean;
  /** GreatPing's own hook file was changed or is not GreatPing's; setup must not write it. */
  modified?: boolean;
  /** The host itself keeps installed hooks from running; only the user can change that. */
  disabled?: string;
  /** Gemini CLI, Antigravity: the command string as installed, which doctor runs as the host does. */
  installed?: string;
  /** Outdated because a handler's command or script is tied to a version or a cache. */
  tie?: LauncherTie;
  /** With `tie`: every launcher GreatPing's handlers run, for the repair that would replace them. */
  launchers?: Launcher[];
}

/** Why Gemini CLI does not run GreatPing's hooks although they are installed. */
function switchedOff(host: HostHooks, settings: Json): string | null {
  if (host.disabled) return host.disabled(settings);
  if (host.id !== 'gemini') return null;
  const config = settings.hooksConfig as { enabled?: unknown; disabled?: unknown } | undefined;
  if (!config || typeof config !== 'object') return null;
  if (config.enabled === false) return 'hooks are turned off in its settings (hooksConfig.enabled)';
  if (Array.isArray(config.disabled) && config.disabled.includes('greatping'))
    return 'GreatPing is turned off in /hooks';
  return null;
}

const strictPath = (host: HostHooks) => host.schema?.path ?? ['hooks'];

function strictGroups(
  host: HostHooks,
  document: JsoncText,
  path: string,
): Record<string, HookGroup[]> {
  const at = strictPath(host);
  const invalid = () =>
    new Error(`${path} does not match ${host.name}'s hook schema; GreatPing left it as it is.`);
  document.assertUnique(at);
  for (let depth = 1; depth <= at.length; depth++) {
    const value = document.get(at.slice(0, depth));
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))
      throw invalid();
  }
  const enabled = host.schema?.enabled;
  if (enabled) {
    document.assertUnique(enabled);
    const value = document.get(enabled);
    if (value !== undefined && typeof value !== 'boolean') throw invalid();
  }
  const groups = (document.get(at) ?? {}) as Record<string, HookGroup[]>;
  for (const [event, entries] of Object.entries(groups)) {
    if (host.schema?.events && !host.schema.events.includes(event)) throw invalid();
    document.assertUnique([...at, event]);
    if (!Array.isArray(entries) || entries.some((group) => !host.schema?.group(group)))
      throw invalid();
  }
  return groups;
}

function strictDocument(
  host: HostHooks,
  path = host.settingsPath(),
): { document: JsoncText; read: Snapshot; path: string } {
  const { snapshot: read } = readJsonSnapshot(path, { jsonc: host.jsonc === true });
  return { document: new JsoncText(read.text, path, true), read, path };
}

export function inspectHooks(host: HostHooks): HooksState {
  if (host.native) return { status: 'off', finished: false, problem: null, invocation: null };
  const state = readHooks(host);
  if (state.status === 'off' || state.unreadable || host.script || host.toml) return state;
  let disabled: string | null = null;
  try {
    if (host.schema?.enabled) {
      if (strictDocument(host).document.get(host.schema.enabled) !== true)
        disabled = `hooks are turned off in its settings (${host.schema.enabled.join('.')})`;
    } else if (host.plugin) disabled = pluginDisabled();
    else
      disabled = switchedOff(host, readJson(host.settingsPath(), { jsonc: host.jsonc === true }));
  } catch {
    // Read a moment ago; a file changing now is reported by the next check.
  }
  return disabled ? { ...state, disabled } : state;
}

/** Whether the installed config has an own handler that matches this imported event. */
export function coversHookEvent(host: HostHooks, input: HookInput): boolean {
  const event = input.hook_event_name;
  if (!event || !host.events.some((item) => item.event === event)) return false;
  const groups = (() => {
    if (!host.schema)
      return hookGroups(readJson(host.settingsPath(), { jsonc: host.jsonc === true }));
    const { document, path } = strictDocument(host);
    return strictGroups(host, document, path);
  })()[event];
  return (
    Array.isArray(groups) &&
    groups.some((group) => {
      if (!isOwnGroup(host.id, group)) return false;
      if (!group.matcher) return true;
      if (typeof group.matcher !== 'string') return false;
      try {
        return new RegExp(group.matcher).test(input.tool_name ?? '');
      } catch {
        return false;
      }
    })
  );
}

function readHooks(host: HostHooks): HooksState {
  if (host.script) return inspectScriptHooks(host);
  const path = host.settingsPath();
  let groups: Record<string, HookGroup[]>;
  try {
    const problem = host.plugin
      ? pluginProblem(path)
      : host.ownedFile
        ? ownedFileProblem(path)
        : null;
    if (problem)
      return { status: 'broken', finished: false, problem, invocation: null, modified: true };
    if (host.schema) {
      const { document } = strictDocument(host, path);
      groups = strictGroups(host, document, path);
    } else {
      groups = host.plugin
        ? pluginGroups(pluginFile(path, 'hooks.json'))
        : settingsGroups(host, path);
    }
  } catch (error) {
    return {
      status: 'broken',
      finished: false,
      problem: error instanceof Error ? error.message : 'Unreadable settings.',
      invocation: null,
      unreadable: true,
    };
  }
  const journal = journalOnce();
  const ownByEvent = new Map<string, OwnHandler[]>();
  for (const event of Object.keys(groups)) {
    const handlers = handlersOf(host, groups[event])
      .map((handler) => ownHandler(host.id, handler, path, journal))
      .filter((handler): handler is OwnHandler => handler !== null);
    if (handlers.length > 0) ownByEvent.set(event, handlers);
  }
  // One read decides the choice of alerts and of finished turns.
  const deciding = decidingHandler(host, groups, ownByEvent);
  const events = selectedEvents(host, deciding?.alerts ?? [...(host.alerts ?? CLAUDE_ALERTS)]);
  const foundByEvent = events.map(({ event }) => ownByEvent.get(event) ?? []);
  const found = foundByEvent.map((list) => list[0]);
  // Every GreatPing handler in the file, in any event: several in one event,
  // and leftovers in events no selected alert uses, which a repair removes.
  const all = [...ownByEvent.values()].flat();
  const selected = new Set(events.map(({ event }) => event));
  const leftover = [...ownByEvent.keys()].find((event) => !selected.has(event));
  const leftoverProblem = leftover
    ? `a GreatPing hook is left in ${leftover}, which no selected alert uses`
    : null;
  const first = found.find((handler) => handler !== undefined);
  if (!first) {
    const stray = deciding ?? all[0];
    return stray && leftoverProblem
      ? {
          status: 'outdated',
          finished: stray.finished,
          problem: leftoverProblem,
          invocation: { command: stray.command, args: stray.args },
        }
      : { status: 'off', finished: false, problem: null, invocation: null };
  }
  const probe = foundByEvent.flat().find((handler) => handler.observerEvent !== undefined) ?? first;
  const invocation = {
    command: probe.command,
    args: probe.args,
    ...(probe.observerEvent ? { observerEvent: probe.observerEvent } : {}),
  };
  const signals: Record<string, AlertOptions> = {};
  for (const [index, { event }] of events.entries()) {
    const own = found[index];
    if (own) signals[event] = { alerts: own.alerts, finished: own.finished };
  }
  // Finished turns as the handler that states the choice has them: a repair
  // keeps that, never another handler's flag.
  const finished = (deciding ?? first).finished;
  const installed = { invocation, finished, signals };
  // Gemini and Antigravity run the command string through a shell; doctor
  // checks that form too.
  const shell =
    (host.id === 'gemini' || host.id === 'antigravity') && first.installed
      ? { installed: first.installed }
      : {};
  const launchers: Launcher[] = [];
  const seenLaunchers = new Set<string>();
  for (const handler of all) {
    const key = JSON.stringify([handler.command, ...handler.args]);
    if (seenLaunchers.has(key)) continue;
    seenLaunchers.add(key);
    launchers.push({ command: handler.command, args: handler.args });
  }
  const ties = launchers.map((launcher) => launcherTie(launcher.command, launcher.args));
  const cached = ties.find((tie) => tie?.kind === 'cache');
  const problem = launchers
    .map((launcher) => launcherProblem(launcher.command, launcher.args))
    .find((each) => each !== null);
  if (cached)
    return {
      status: problem ? 'broken' : 'outdated',
      ...installed,
      problem: cacheProblem(cached),
      tie: cached,
      launchers,
      ...shell,
    };
  const unsafe = all.find((handler) => handler.unsafe)?.unsafe;
  if (unsafe) return { status: 'outdated', ...installed, problem: unsafe, ...shell };
  if (problem) return { status: 'broken', ...installed, problem, ...shell };
  // An app started from the Dock runs it with launchd's PATH.
  const gui = guiHost(host.id)
    ? launchers
        .map((launcher) => guiPathProblem(launcher.command, launcher.args))
        .find((each) => each !== null)
    : null;
  if (gui) return { status: 'outdated', ...installed, problem: gui, ...shell };
  if (leftoverProblem)
    return { status: 'outdated', ...installed, problem: leftoverProblem, ...shell };
  if (new Set(all.map((handler) => `${handler.alerts.join(',')} ${handler.finished}`)).size > 1)
    return {
      status: 'outdated',
      ...installed,
      problem: "GreatPing's hooks disagree on which alerts they send",
      ...shell,
    };
  if (
    foundByEvent.some((list, index) => {
      const event = events[index];
      return (
        list.length !== 1 ||
        list.some(
          (handler) =>
            (event?.sync && handler.async) ||
            (observerExit(host.id, event?.event) && handler.observerEvent !== event?.event),
        )
      );
    })
  ) {
    return {
      status: 'outdated',
      ...installed,
      problem: 'installed by an older GreatPing',
      ...shell,
    };
  }
  // Works today, but stops when that Node version or GreatPing build goes.
  const tie = ties.find((each): each is LauncherTie => each !== null);
  if (tie)
    return {
      status: 'outdated',
      ...installed,
      problem: tieProblem(tie),
      tie,
      launchers,
      ...shell,
    };
  return { status: 'ok', ...installed, problem: null, ...shell };
}

/** What a tie means, naming the tied command or script. */
export function tieProblem(tie: LauncherTie): string {
  switch (tie.kind) {
    case 'cache':
      return cacheProblem(tie);
    case 'build':
      return `tied to one GreatPing build (${tie.path})`;
    default:
      return `tied to one Node version (${tie.path})`;
  }
}

/**
 * Hooks tied to one Node version or one GreatPing build, when a repair would
 * install the same launcher: report advice instead of a no-op repair.
 */
export function pinnedLauncher(
  hooks: {
    status: string;
    tie?: LauncherTie;
    launchers?: Launcher[];
    invocation: Launcher | null;
  },
  best: Launcher,
): { row: 'Node' | 'Launcher'; advice: string } | null {
  const { tie, invocation } = hooks;
  // A repair writes `best` into every handler: advice only when that changes none.
  const launchers = hooks.launchers ?? (invocation ? [invocation] : []);
  if (
    hooks.status !== 'outdated' ||
    !tie ||
    tie.kind === 'cache' ||
    !launchers.length ||
    !launchers.every((launcher) => sameLauncher(launcher, best))
  )
    return null;
  switch (tie.kind) {
    case 'build':
      return {
        row: 'Launcher',
        advice:
          'tied to this GreatPing build; install GreatPing where its path names no version, then run greatping setup again',
      };
    default:
      return tie.command
        ? {
            row: 'Node',
            advice: `tied to ${tie.version ? `Node ${tie.version}` : 'this Node version'}; run greatping setup again after upgrading Node, or install Node system-wide`,
          }
        : {
            row: 'Launcher',
            advice: `GreatPing is installed with ${tie.version ? `Node ${tie.version}` : 'one Node version'}, and goes with it; install GreatPing with a Node that is not managed per version, then run greatping setup again`,
          };
  }
}

/**
 * Whether hooks reported outdated are current in practice: tied to the only
 * launcher there is, so a repair would write them unchanged. The tie is
 * checked first, so other computers never pay launcherFor's Node probes.
 */
export function pinnedHooksAdvice(id: HostId, hooks: HooksState) {
  if (!hooks.tie || hooks.tie.kind === 'cache' || runningFromPackageCache()) return null;
  try {
    return pinnedLauncher(hooks, launcherFor(id));
  } catch {
    // Read-only status still reports the installed launcher's problem.
    return null;
  }
}

export function pinnedHooks(id: HostId, hooks: HooksState): boolean {
  return pinnedHooksAdvice(id, hooks) !== null;
}

/** Normalizes observer-only hooks even if the bundled CLI cannot start. */
function hookGroup(
  host: HostHooks,
  launcher: Launcher,
  args: string[],
  { event, matcher, sync }: HookEvent,
): HookGroup {
  const guarded = observerExit(host.id, event) !== 0;
  const handler = host.handler(
    launcher,
    guarded ? [...args, '--event', event] : args,
    sync === true,
  );
  return {
    ...(matcher ? { matcher } : {}),
    hooks: [guarded ? { ...handler, command: `${handler.command}${observerEnd()}` } : handler],
  };
}

/** Installs or repairs the host's hooks; repeatable and preserves other hooks. */
export function installHooks(
  host: HostHooks,
  launcher: Launcher,
  finished: boolean,
  alerts?: ClaudeAlert[],
): void {
  if (host.native) throw new Error('Use greatping setup for native adapters.');
  const path = host.settingsPath();
  if (host.toml) {
    installTomlHooks(host, host.toml, launcher, finished, alerts);
    return;
  }
  if (host.ownedFile) {
    installOwnedFile(host, launcher, finished);
    return;
  }
  if (host.plugin) {
    installPluginHooks(host, launcher, finished);
    return;
  }
  if (host.schema) {
    installStrictHooks(host, launcher, finished, alerts);
    return;
  }
  if (host.script) {
    installScriptHooks(host, launcher, finished);
    return;
  }
  const { value: settings, snapshot } = readJsonSnapshot(path, { jsonc: host.jsonc === true });
  const before = hookGroups(settings);
  const selected = alerts ??
    decidingHandler(host, before)?.alerts ?? [...(host.alerts ?? CLAUDE_ALERTS)];
  const hookArgs = [
    'hook',
    host.id,
    ...(finished ? ['--finished'] : []),
    ...(host.alerts && selected.length !== host.alerts.length
      ? ['--alerts', selected.join(',') || 'none']
      : []),
  ];
  const newGroup = ({ matcher, sync }: { matcher?: string; sync?: boolean }) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [host.handler(launcher, hookArgs, sync === true)],
  });
  let text: string | null = null;
  let groups: Record<string, HookGroup[]> = {};
  if (host.jsonc) {
    // Settings the host reads with comments: GreatPing's handlers go and
    // come as written, the user's own handlers and comments stay byte for
    // byte. Its earlier handlers are found by the earlier record, so before
    // the new launcher is recorded.
    const document = new JsoncText(snapshot.text, path);
    removeOwnText(document, host.id);
    for (const entry of selectedEvents(host, selected)) {
      const existing = document.get(['hooks', entry.event]);
      if (Array.isArray(existing)) document.push(['hooks', entry.event], newGroup(entry));
      else if (existing === undefined) document.set(['hooks', entry.event], [newGroup(entry)]);
      else throw new Error(`${path} contains an invalid hook group; GreatPing left it as it is.`);
    }
    text = document.toString();
  } else {
    groups = { ...before };
    for (const existing of Object.keys(groups)) {
      const kept = removeOwnHandlers(
        host.id,
        Array.isArray(groups[existing]) ? groups[existing] : [],
      );
      if (kept.length > 0) groups[existing] = kept;
      else delete groups[existing];
    }
    for (const entry of selectedEvents(host, selected))
      groups[entry.event] = [...(groups[entry.event] ?? []), newGroup(entry)];
  }
  // Record the exact invocation before installing it, so custom development
  // launchers are recognised without mistaking another tool’s hook for ours.
  recordAndWrite(path, { kind: 'hooks', path, host: host.id, launcher }, () => {
    if (text !== null) writeText(path, text, { expected: snapshot });
    else writeJson(path, { ...settings, hooks: groups }, { expected: snapshot });
  });
}

/**
 * Records a hooks file's entry, then writes the file. If nothing was written
 * (the host changed the file meanwhile, say), the record goes back to what
 * it was: the hooks installed keep the launcher they run, so they are still
 * recognized and a later setup replaces them instead of adding more. Under
 * the journal's lock, so the record put back is never an older one than a
 * concurrent setup saved in between.
 */
function recordAndWrite(path: string, asset: OwnedAsset, write: () => void): void {
  withConfigLock(
    () => {
      const owned = ownedAssets().find((entry) => entry.kind === 'hooks' && entry.path === path);
      recordAsset(asset);
      try {
        write();
      } catch (error) {
        if (owned) recordAsset(owned);
        else forgetAsset('hooks', path);
        throw error;
      }
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}

function tomlGroups(
  format: NonNullable<HostHooks['toml']>,
  entries: Json[],
): Record<string, HookGroup[]> {
  const groups: Record<string, HookGroup[]> = Object.create(null) as Record<string, HookGroup[]>;
  for (const entry of entries) {
    const event = format.event(entry);
    const list = groups[event] ?? [];
    list.push({ hooks: [entry as unknown as HookHandler] });
    groups[event] = list;
  }
  return groups;
}

function checkedTomlEntries(
  host: HostHooks,
  document: TomlTables,
  path = host.settingsPath(),
): Json[] {
  const entries = document.entries();
  const problem = host.toml?.validate(entries);
  if (problem) throw new Error(`${path}: ${problem}`);
  return entries;
}

function settingsGroups(host: HostHooks, path = host.settingsPath()): Record<string, HookGroup[]> {
  if (!host.toml) return hookGroups(readJson(path, { jsonc: host.jsonc === true }));
  const document = new TomlTables(snapshot(path).text, path, 'hooks');
  return tomlGroups(host.toml, checkedTomlEntries(host, document, path));
}

function installTomlHooks(
  host: HostHooks,
  format: NonNullable<HostHooks['toml']>,
  launcher: Launcher,
  finished: boolean,
  alerts?: ClaudeAlert[],
): void {
  const commandPath =
    format.versionProblem || format.validateEdit ? findHostCommand(host.id) : null;
  const version = format.versionProblem?.(commandPath);
  if (version) throw new Error(version);
  const path = host.settingsPath();
  const read = snapshot(path);
  const document = new TomlTables(read.text, path, 'hooks');
  const groups = tomlGroups(format, checkedTomlEntries(host, document));
  const selected = alerts ??
    decidingHandler(host, groups)?.alerts ?? [...(host.alerts ?? CLAUDE_ALERTS)];
  const args = ['hook', host.id, ...(finished ? ['--finished'] : [])];
  const journal = journalOnce();
  document.remove((entry) => ownHandler(host.id, entry, path, journal) !== null);
  const command = tomlCommand([launcher.command, ...launcher.args, ...args]);
  document.append(selectedEvents(host, selected).map((event) => format.entry(event, command)));
  checkedTomlEntries(host, document);
  const text = document.toString();
  format.validateEdit?.(text, commandPath);
  recordAndWrite(path, { kind: 'hooks', path, host: host.id, launcher }, () =>
    writeIfStill(path, text, read),
  );
}

/**
 * Writes the edited text against its snapshot. With nothing to change, the
 * file must still be as read: the journal is about to name this run's
 * launcher, which a run that changed the file meanwhile may have replaced.
 */
function writeIfStill(path: string, text: string, read: Snapshot): void {
  if (text !== read.text) writeText(path, text, { expected: read });
  else if (!unchanged(path, read)) throw new ConcurrentChange(path);
}

/**
 * Removes GreatPing's own handlers from a settings text the host reads with
 * comments: each handler as written (or its group, when the group holds only
 * GreatPing's), never the user's handlers next to it.
 */
function removeOwnText(document: JsoncText, host: HostId, at = ['hooks'], prune = true): void {
  const journal = journalOnce();
  for (;;) {
    const hooks = document.get(at);
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;
    let found: [string, number, number, boolean] | null = null;
    for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
      if (!Array.isArray(groups)) continue;
      for (const [index, group] of groups.entries()) {
        const handlers = (group as HookGroup | null)?.hooks;
        if (!Array.isArray(handlers)) continue;
        const indexOfOwn = handlers.findIndex((handler) =>
          ownHandler(host, handler, undefined, journal),
        );
        if (indexOfOwn < 0) continue;
        found = [
          event,
          index,
          indexOfOwn,
          handlers.every((handler) => ownHandler(host, handler, undefined, journal)),
        ];
        break;
      }
      if (found) break;
    }
    if (!found) return;
    const [event, group, handler, whole] = found;
    const entry = [...at, event, group];
    document.remove(whole ? entry : [...entry, 'hooks', handler]);
    if (prune && document.bare([...at, event])) document.remove([...at, event]);
  }
}

function installStrictHooks(
  host: HostHooks,
  launcher: Launcher,
  finished: boolean,
  alerts: ClaudeAlert[] | undefined,
): void {
  const { document, read, path } = strictDocument(host);
  const before = strictGroups(host, document, path);
  const owned = ownedAssets().find((asset) => asset.kind === 'hooks' && asset.path === path);
  const at = strictPath(host);
  const selected = alerts ??
    decidingHandler(host, before)?.alerts ?? [...(host.alerts ?? CLAUDE_ALERTS)];
  const args = [
    'hook',
    host.id,
    ...(finished ? ['--finished'] : []),
    ...(host.alerts && selected.length !== host.alerts.length
      ? ['--alerts', selected.join(',') || 'none']
      : []),
  ];
  const containers = new Map((owned?.hookContainers ?? []).map((key) => [key.join('.'), key]));
  const remember = (key: string[]) => {
    if (document.get(key) === undefined) containers.set(key.join('.'), key);
  };
  for (let depth = 1; depth <= at.length; depth++) remember(at.slice(0, depth));
  removeOwnText(document, host.id, at, false);
  const enabled = host.schema?.enabled;
  const initialize =
    enabled &&
    document.get(enabled) === undefined &&
    Object.values(before).every((entries) => entries.length === 0);
  if (initialize) document.set(enabled, true);
  for (const entry of selectedEvents(host, selected)) {
    const key = [...at, entry.event];
    const group = hookGroup(host, launcher, args, entry);
    remember(key);
    if (document.get(key) === undefined) document.set(key, []);
    document.push(key, group);
  }
  strictGroups(host, document, path);
  // If nothing is written, the journal must not claim the containers or the
  // switch, or a later removal could take a user's own `enabled` away.
  recordAndWrite(
    path,
    {
      kind: 'hooks',
      path,
      host: host.id,
      launcher,
      hookContainers: [...containers.values()],
      ...(initialize || owned?.hookEnabled ? { hookEnabled: true } : {}),
    },
    () => writeIfStill(path, document.toString(), read),
  );
}

function uninstallStrictHooks(host: HostHooks): boolean {
  const { document, read, path } = strictDocument(host);
  strictGroups(host, document, path);
  const owned = ownedAssets().find((asset) => asset.kind === 'hooks' && asset.path === path);
  const at = strictPath(host);
  const enabled = host.schema?.enabled;
  removeOwnText(document, host.id, at, false);
  const groups = strictGroups(host, document, path);
  const containers = (owned?.hookContainers ?? []).sort((a, b) => b.length - a.length);
  for (const key of containers) if (document.bare(key)) document.remove(key);
  // Keep the switch if a user's hooks now depend on it.
  if (
    owned?.hookEnabled &&
    enabled &&
    document.get(enabled) === true &&
    Object.values(groups).every((entries) => entries.length === 0)
  )
    document.remove(enabled);
  // Again: the switch may have been the last key of a container (ZCode's
  // `hooks` holds both `enabled` and `events`).
  for (const key of containers) if (document.bare(key)) document.remove(key);
  strictGroups(host, document, path);
  const changed = read.text !== null && document.toString() !== read.text;
  if (changed) writeText(path, document.toString(), { expected: read, backup: false });
  forgetAsset('hooks', path);
  return changed;
}

/** Writes GreatPing's own hook file whole; refuses a file someone else changed. */
function installOwnedFile(host: HostHooks, launcher: Launcher, finished: boolean): void {
  const path = host.settingsPath();
  // Judged on the snapshot the write is checked against: a file created or
  // changed after this read is never replaced (ConcurrentChange).
  const read = snapshot(path);
  const problem = read.text === null ? null : ownedFileProblem(path, read.text);
  if (problem) throw new Error(problem);
  const hooks: Record<string, HookHandler[]> = {};
  for (const { event, matcher, sync } of host.events) {
    const hookArgs = ['hook', host.id, '--event', event, ...(finished ? ['--finished'] : [])];
    hooks[event] = [
      ...(hooks[event] ?? []),
      { ...host.handler(launcher, hookArgs, sync === true), ...(matcher ? { matcher } : {}) },
    ];
  }
  const text = `${JSON.stringify(host.ownedFile?.wrap(hooks), null, 2)}\n`;
  withConfigLock(
    () => {
      // Until the new file is in place, the record stays as it is (launcher and
      // fingerprint): a refused write leaves a file GreatPing still owns and
      // recognizes. A first install records its launcher, without a fingerprint.
      const previous = ownedAssets().find((item) => item.kind === 'hooks' && item.path === path);
      if (!previous) recordAsset({ kind: 'hooks', path, host: host.id, launcher });
      try {
        if (read.text === null) {
          // A new file is linked into place, which fails rather than replace a
          // file someone created meanwhile.
          mkdirSync(dirname(path), { recursive: true });
          const staged = `${path}.${randomUUID()}.new`;
          writeFileSync(staged, text, { mode: 0o600 });
          try {
            linkSync(staged, path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
              throw new ConcurrentChange(path);
            throw error;
          } finally {
            rmSync(staged, { force: true });
          }
        } else {
          // Copilot CLI reads hook files as the user; no one else needs them.
          writeText(path, text, { backup: false, expected: read });
        }
      } catch (error) {
        if (!previous) forgetAsset('hooks', path);
        throw error;
      }
      // What was written, never re-read: a file put there right after the write
      // is not recorded as GreatPing's.
      recordAsset({
        kind: 'hooks',
        path,
        host: host.id,
        launcher,
        fingerprint: textFingerprint(text),
      });
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}

/**
 * Writes the hooks of GreatPing's Antigravity plugin: one group named
 * `greatping`, matcher groups for the tool events and plain handlers for the
 * rest, as Antigravity's hooks.json takes them.
 */
function installPluginHooks(host: HostHooks, launcher: Launcher, finished: boolean): void {
  const events: Record<string, unknown[]> = {};
  for (const { event, matcher, sync } of host.events) {
    const hookArgs = ['hook', host.id, '--event', event, ...(finished ? ['--finished'] : [])];
    const handler = host.handler(launcher, hookArgs, sync === true);
    events[event] = [matcher ? { matcher, hooks: [handler] } : handler];
  }
  writePlugin(host.settingsPath(), { greatping: events }, launcher);
}

function renderScriptHooks(host: HostHooks, launcher: Launcher, finished: boolean): string {
  const args = ['hook', host.id, ...(finished ? ['--finished'] : [])];
  const hooks = host.events.map((event) => ({
    ...event,
    handler: host.handler(launcher, args, event.sync === true),
  }));
  return scriptBlock(host.script?.render(hooks) ?? '');
}

/** Read and check a shared shell config, without ever evaluating its commands. */
function readScriptHooks(host: HostHooks, path: string, check = true) {
  const read = scriptSnapshot(path);
  const { before, block, after } = splitScript(path, read.text ?? '');
  // Starts a shell: only what changes the file checks it (and `greatping
  // doctor`, `scriptProblem`); what only looks never starts a process.
  if (check && read.text !== null) validateScript(path, read.text);
  const asset = ownedAssets().find(
    (item) => item.kind === 'hooks' && item.host === host.id && item.path === path,
  );
  const owned =
    block !== null && asset?.fingerprint === textFingerprint(block) && asset.scriptBlock
      ? asset
      : null;
  return { read, before, block, after, owned };
}

function inspectScriptHooks(host: HostHooks): HooksState {
  const path = host.settingsPath();
  const off = { status: 'off', finished: false, problem: null, invocation: null } as const;
  try {
    const { block, owned } = readScriptHooks(host, path, false);
    if (!block) return off;
    if (!owned?.scriptBlock || !owned.launcher)
      return {
        ...off,
        status: 'broken',
        problem: changedScriptBlock(path),
        modified: true,
      };
    const {
      launcher: invocation,
      scriptBlock: { finished },
    } = owned;
    const signals = Object.fromEntries(
      host.events.map(({ event }) => [event, { finished, alerts: host.alerts ?? CLAUDE_ALERTS }]),
    );
    const state = { invocation, finished, signals };
    const tie = launcherTie(invocation.command, invocation.args);
    if (tie?.kind === 'cache')
      return {
        ...state,
        status: launcherProblem(invocation.command, invocation.args) ? 'broken' : 'outdated',
        problem: cacheProblem(tie),
        tie,
      };
    // The installed host's version is checked by install and `greatping
    // doctor` (`scriptProblem`), as for TOML hooks: it starts the host.
    const problem = launcherProblem(invocation.command, invocation.args);
    if (problem) return { ...state, status: 'broken', problem };
    if (block !== renderScriptHooks(host, invocation, finished))
      return { ...state, status: 'outdated', problem: 'installed by an older GreatPing' };
    if (tie)
      return {
        ...state,
        status: 'outdated',
        problem: tieProblem(tie),
        tie,
        launchers: [invocation],
      };
    return { ...state, status: 'ok', problem: null };
  } catch (error) {
    return {
      ...off,
      status: 'broken',
      problem: error instanceof Error ? error.message : 'Unreadable settings.',
      unreadable: true,
    };
  }
}

/**
 * Why a shell config's hooks cannot be trusted to load, found by starting
 * programs (the host's `--version`, the shell's syntax check): explicit
 * checks only, never part of a status or an event.
 */
export function scriptProblem(host: HostHooks, commandPath: string | null): string | null {
  if (!host.script) return null;
  const version = host.script.versionProblem?.(commandPath);
  if (version) return version;
  try {
    const read = scriptSnapshot(host.settingsPath());
    if (read.text !== null) validateScript(host.settingsPath(), read.text);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'The shell config cannot be checked.';
  }
}

const changedScriptBlock = (path: string) =>
  `The GreatPing hook block in ${path} was changed or is not recorded. Restore or remove only that block, then run setup again.`;

function installScriptHooks(host: HostHooks, launcher: Launcher, finished: boolean): void {
  const path = host.settingsPath();
  const version = host.script?.versionProblem?.(findHostCommand(host.id));
  if (version) throw new Error(version);
  const { read, before, block, after, owned } = readScriptHooks(host, path);
  if (block && !owned) throw new Error(changedScriptBlock(path));
  if ([launcher.command, ...launcher.args].some((arg) => /[\r\n\0]/.test(arg)))
    throw new Error('The GreatPing launcher cannot be written on one line.');
  const next = renderScriptHooks(host, launcher, finished);
  if (next === block) return;
  const text = block ? before + next + after : insertScriptBlock(before, next);
  validateScript(path, text);
  withConfigLock(
    () => {
      writeText(path, text, { mode: scriptMode(read.target), expected: read });
      recordAsset({
        kind: 'hooks',
        path,
        host: host.id,
        launcher,
        fingerprint: textFingerprint(next),
        scriptBlock: {
          createdFile: owned?.scriptBlock?.createdFile ?? read.text === null,
          finished,
        },
      });
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}

const scriptMode = (path: string) =>
  (statSync(path, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;

function uninstallScriptHooks(host: HostHooks, path: string): boolean {
  const { read, before, block, after, owned } = readScriptHooks(host, path);
  if (!block) {
    forgetAsset('hooks', path);
    return false;
  }
  if (!owned) throw new Error(changedScriptBlock(path));
  const foreign = removeScriptBlock(before, after);
  validateScript(path, foreign);
  if (owned.scriptBlock?.createdFile && foreign === '' && read.target === path)
    dropScript(path, read);
  else writeText(path, foreign, { backup: false, mode: scriptMode(read.target), expected: read });
  forgetAsset('hooks', path);
  return true;
}

/** Removes only GreatPing's hooks; returns whether anything changed. */
export function uninstallHooks(host: HostHooks): boolean {
  if (host.native) return false;
  const path = host.settingsPath();
  if (host.schema) return uninstallStrictHooks(host);
  if (host.script) return uninstallScriptHooks(host, path);
  if (host.toml) {
    const read = snapshot(path);
    const doc = new TomlTables(read.text, path, 'hooks');
    const journal = journalOnce();
    const changed = doc.remove((entry) => ownHandler(host.id, entry, path, journal) !== null);
    // Removal is also how a user recovers after upgrading the host. Check
    // TOML structure in the editor, not against the old host's event list.
    if (changed) writeText(path, doc.toString(), { backup: false, expected: read });
    forgetAsset('hooks', path);
    return changed;
  }
  if (host.plugin) {
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      forgetAsset('hooks', path);
      return false;
    }
    writePlugin(path, null, null);
    return true;
  }
  if (host.ownedFile) {
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      forgetAsset('hooks', path);
      return false;
    }
    const problem = ownedFileProblem(path);
    if (problem) throw new Error(problem);
    // Moved aside first, then judged as moved: a file replaced in between is
    // put back instead of deleted, never over a file created at the path since.
    const aside = `${path}.${process.pid}.removing`;
    renameSync(path, aside);
    const info = lstatSync(aside);
    const moved = info.isFile()
      ? ownedFileProblem(aside, readFileSync(aside, 'utf8'), path)
      : changedOwnFile(path);
    if (moved) {
      try {
        // Only a file goes back, by a link that never replaces one created since.
        if (!info.isFile()) throw new Error();
        linkSync(aside, path);
        rmSync(aside);
      } catch {
        throw new Error(`${changedOwnFile(path)} It was moved to ${aside}.`);
      }
      throw new Error(changedOwnFile(path));
    }
    rmSync(aside);
    forgetAsset('hooks', path);
    return true;
  }
  if (!existsSync(path)) return false;
  const { value: settings, snapshot: read } = readJsonSnapshot(path, {
    jsonc: host.jsonc === true,
  });
  const before = hookGroups(settings);
  const groups = { ...before };
  let changed = false;
  for (const event of Object.keys(groups)) {
    const all = Array.isArray(groups[event]) ? groups[event] : [];
    const kept = removeOwnHandlers(host.id, all);
    if (!all.some((group) => isOwnGroup(host.id, group))) continue;
    changed = true;
    if (kept.length > 0) groups[event] = kept;
    else delete groups[event];
  }
  if (!changed) {
    forgetAsset('hooks', path);
    return false;
  }
  const { hooks: _removed, ...rest } = settings;
  if (host.jsonc) {
    const document = new JsoncText(read.text, path);
    removeOwnText(document, host.id);
    if (document.bare(['hooks'])) document.remove(['hooks']);
    writeText(path, document.toString(), { backup: false, expected: read });
  } else
    writeJson(path, Object.keys(groups).length > 0 ? { ...rest, hooks: groups } : rest, {
      backup: false,
      expected: read,
    });
  forgetAsset('hooks', path);
  return true;
}
