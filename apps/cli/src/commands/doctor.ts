import { spawn } from 'node:child_process';
import os from 'node:os';
import process from 'node:process';
import type { DiagnosticsReport, MachineMeResponse } from '@greatping/protocol';
import { isBaselineHost } from '@greatping/protocol/constants';
import { formatDiagnostics } from '@greatping/protocol/diagnostics';
import { ApiError, api, hostsReady, wideReports } from '../api';
import { DEFAULT_API_URL, isPaired, loadConfig, pairingProblem } from '../config';
import { ago, clock } from '../duration';
import { detectInstallation } from '../installation';
import {
  HOST_IDS,
  type HostReport,
  inspectHost as readHost,
  relevant,
  toHostIntegration,
} from '../integrations';
import { alertHostOf } from '../integrations/alert-hosts';
import { type DropRecord, readDrops } from '../integrations/attribution';
import { coverageWords } from '../integrations/coverage';
import { hostCommand } from '../integrations/detection';
import { windowsSystemProgram } from '../integrations/executables';
import { HOSTS, installHooks, pinnedHooksAdvice, scriptProblem } from '../integrations/host-hooks';
import { observerExit, profileOf } from '../integrations/hosts';
import {
  currentLauncher,
  findOnPath,
  guiEnvironment,
  guiHost,
  guiLaunchProblem,
  launcherFor,
  runningFromPackageCache,
} from '../integrations/launcher';
import {
  managedMcpHost,
  managedMcpOwned,
  ownedJsonMcpInvocation,
  registerCodexMcp,
  registerManagedMcp,
} from '../integrations/mcp';
import {
  bundledAdapterVersion,
  installNativeAdapter,
  nativeHost,
  nativeHostProblem,
  nativeInstallProblem,
  nativeLaunchHint,
  nativeQualifiedVersion,
} from '../integrations/native-adapters';
import {
  bridgeRefusesCli,
  olderVersion,
  pluginCommand,
  pluginRefusal,
} from '../integrations/plugins';
import { AWAY_AFTER_SEC, readPresence } from '../integrations/presence';
import { PROBE_EVENT } from '../integrations/runner';
import {
  installSkill,
  type SkillState,
  skillDir,
  skillState,
  skillUserRecorded,
} from '../integrations/skill';
import { home } from '../integrations/skills-cli';
import type { HostId } from '../integrations/state';
import { CommandInterrupted, withProgress } from '../progress';
import { reportMachineWithProgress } from '../report';
import { capitalized, color, command, muted, plain, print, ui } from '../ui';
import { VERSION } from '../version';
import { persistentInstall, requirePersistentSetup } from './persistent-setup';

type Check = [label: string, value: string];
const inspectHost = (id: HostId) => readHost(id, true);

const ok = (text: string) => `${color.green('✔')} ${text}`;
const warn = (text: string) => `${color.yellow('▲')} ${text}`;
const bad = (text: string) => `${color.red('✖')} ${text}`;

/** What doctor found: problems (some repairable by --fix), things to check, and repairs made. */
interface Findings {
  problems: Array<{ text: string; fixable: boolean }>;
  checks: string[];
  fixed: string[];
}

/**
 * Runs the installed hook command the way the host would, with a no-op event.
 * Asynchronous, so the progress line keeps moving while it runs.
 */
function probe(
  invocation: { command: string; args: string[]; observerEvent?: string },
  id: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    const event = invocation.observerEvent;
    const expected = observerExit(id, event);
    try {
      child = spawn(
        invocation.command,
        [...invocation.args, 'hook', id, ...(event ? ['--event', event] : [])],
        { stdio: ['pipe', expected ? 'pipe' : 'ignore', expected ? 'pipe' : 'ignore'] },
      );
    } catch (error) {
      resolve(error instanceof Error ? error.message : String(error));
      return;
    }
    const timer = setTimeout(() => child.kill(), 10_000);
    let printed = false;
    const sawOutput = () => {
      printed = true;
    };
    child.stdout?.on('data', sawOutput);
    child.stderr?.on('data', sawOutput);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve(error.message);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve(
        code !== expected
          ? `exited with ${code ?? signal}`
          : printed
            ? 'the hook printed output'
            : null,
      );
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ hook_event_name: PROBE_EVENT }));
  });
}

/**
 * The shell Gemini CLI runs hooks with: bash, or on Windows PowerShell 7 from
 * PATH, else Windows PowerShell by its full path, so that doctor run inside a
 * project never starts a powershell.exe the project supplies.
 */
export function geminiHookShell(): string {
  if (process.platform !== 'win32') return 'bash';
  return findOnPath('pwsh') ?? windowsSystemProgram('WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * How Antigravity runs a hook command: `sh -c` on macOS and Linux, cmd.exe
 * with the string exactly as written on Windows, in the folder of the
 * hooks.json that names it.
 */
function antigravityHookShell(command: string): {
  shell: string;
  args: string[];
  verbatim: boolean;
} {
  return process.platform === 'win32'
    ? {
        shell: windowsSystemProgram('cmd.exe'),
        args: ['/d', '/s', '/c', `"${command}"`],
        verbatim: true,
      }
    : { shell: '/bin/sh', args: ['-c', command], verbatim: false };
}

/**
 * Runs an installed hook command string as Gemini CLI does (`bash -c`, or
 * PowerShell with Gemini's own exit-code check on Windows), or as Antigravity
 * does, with a no-op event. Both read any output as the hook's decision;
 * Gemini denies the event on an exit code other than 0 or 1, and Antigravity
 * a tool call on any other than 0. The command must exit 0 and print nothing.
 */
function probeInstalled(command: string, host: HostId, cwd?: string): Promise<string | null> {
  const windows = process.platform === 'win32';
  // An app started from the Dock gives its hooks launchd's PATH only.
  const env = guiHost(host) ? guiEnvironment() : process.env;
  const name = host === 'antigravity' ? 'Antigravity' : 'Gemini CLI';
  const { shell, args, verbatim } =
    host === 'antigravity'
      ? antigravityHookShell(command)
      : {
          shell: geminiHookShell(),
          args: windows
            ? [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `${command}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
              ]
            : ['-c', command],
          verbatim: false,
        };
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        env,
        ...(cwd ? { cwd } : {}),
      });
    } catch (error) {
      resolve(error instanceof Error ? error.message : String(error));
      return;
    }
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    const timer = setTimeout(() => child.kill(), 10_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve(
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `${shell} is not on PATH, and ${name} runs hooks with it`
          : error.message,
      );
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve(
        code !== 0
          ? `the installed command exited with ${code ?? signal}`
          : output.trim()
            ? `the installed command prints output, which ${name} reads as a decision`
            : null,
      );
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ hook_event_name: PROBE_EVENT }));
  });
}

/** What the agent itself must do before its hooks run; shown until a hook has run. */
function activation(id: HostId): string {
  const profile = profileOf(id);
  if (profile) return profile.activation;
  switch (id) {
    case 'claude':
      return 'start a new Claude Code session';
    case 'codex':
      return 'open Codex and trust the GreatPing hooks in /hooks';
    case 'gemini':
      return 'start a new Gemini CLI session in a folder you trust';
    case 'qwen':
      return 'restart Qwen Code (or reopen /hooks)';
    case 'copilot':
      return 'start a new Copilot CLI session';
    case 'antigravity':
      return 'start a new Antigravity CLI session, or restart the Antigravity App';
    case 'cursor':
      return 'reload Cursor IDE, then check GreatPing in Customize (local plugins must be allowed)';
    case 'pi':
      return 'restart Pi';
    default:
      return 'restart OpenCode (OpenCode 2: opencode service restart)';
  }
}

function lastRun(report: HostReport, findings: Findings): Check {
  if (report.lastHookAt !== null) return ['Last hook run', ok(ago(report.lastHookAt))];
  findings.checks.push(
    `${report.host.name} hooks have not run yet: ${activation(report.host.id)}.`,
  );
  return ['Last hook run', warn(`not yet ${muted(`— ${activation(report.host.id)}`)}`)];
}

async function hostChecks(report: HostReport, fix: boolean, findings: Findings): Promise<Check[]> {
  const { host } = report;
  const checks: Check[] = [];
  const problem = (text: string, fixable = false) =>
    findings.problems.push({ text: `${host.name}: ${text}`, fixable });
  if (report.detection.level !== 'installed' && (report.recorded || report.plugin.present)) {
    const evidence =
      report.detection.level === 'traces' ? ` (only ${home(report.detection.path)})` : '';
    const remove = command(`greatping setup ${host.id} --remove`);
    // Not a failure: an adapter may be prepared before its host is installed,
    // and a host GreatPing cannot find may still run from somewhere else.
    findings.checks.push(
      host.native && report.detection.level === 'traces'
        ? `${host.name}: GreatPing is prepared, but no ${hostCommand(host.id)} command was found${evidence}. Install ${host.name} to start its alerts, or remove the prepared adapter with ${remove}.`
        : `${host.name}: GreatPing is set up, but no ${hostCommand(host.id)} command was found${evidence}. If you no longer use it, ${
            report.plugin.present && !host.native
              ? `remove GreatPing through ${host.name}’s plugin manager`
              : `run ${remove}`
          }.`,
    );
  }
  if (report.lastAlert) {
    const alert = report.lastAlert;
    checks.push([
      'Last alert',
      alert.outcome === 'accepted'
        ? muted(`${ago(alert.at)}, accepted by GreatPing`)
        : bad(`${ago(alert.at)}: ${alert.problem}`),
    ]);
    if (alert.outcome === 'failed') problem(`the last alert failed (${alert.problem})`);
  }
  if (report.plugin.status !== 'absent') {
    const what = host.native ? 'adapter' : 'plugin';
    let plugin = report.plugin;
    // An adapter from an older CLI may predate the installed host (OpenCode 2
    // does not load the 1.x-only adapter); it reports ready all the same. It
    // is updated before it is configured: a bridge before 0.3.1 refuses a CLI
    // labeled as a prerelease, so configuring through it would fail.
    const bundled = nativeHost(host.id) ? bundledAdapterVersion(host.id) : null;
    let staleReported = false;
    if (
      nativeHost(host.id) &&
      ['ready', 'unconfigured', 'broken'].includes(plugin.status) &&
      bundled &&
      plugin.version &&
      olderVersion(plugin.version, bundled)
    ) {
      const blocked = nativeInstallProblem(host.id);
      staleReported = true;
      if (fix && !blocked) {
        try {
          installNativeAdapter(host.id);
          plugin = inspectHost(host.id).plugin;
          findings.fixed.push(`${host.name}: updated the ${what} to ${bundled}`);
        } catch (error) {
          problem(
            `could not update the ${what}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else
        problem(
          `the ${what} ${plugin.version} is older than this CLI's ${bundled}${blocked ? ` (${blocked.message})` : ''}`,
          !blocked,
        );
    }
    // A bridge before 0.3.1 refuses a CLI labeled as a prerelease in
    // configure, check and mcp (its hooks still forward), with an error that
    // blames the CLI. Configure would run this CLI through it, so it is not
    // attempted; a configured plugin's check runs the launcher it saved,
    // which may be a stable CLI, so that check still runs.
    const update = nativeHost(host.id)
      ? `run greatping setup ${host.id} with a CLI that bundles a newer adapter`
      : `update it through ${host.name}'s plugin manager`;
    const refused =
      Boolean(plugin.path) &&
      ['unconfigured', 'broken'].includes(plugin.status) &&
      bridgeRefusesCli(plugin.version, VERSION);
    // An adapter that could not be updated is already reported above.
    if (refused && !staleReported)
      problem(`the ${what} ${plugin.version} cannot run this CLI's version ${VERSION}; ${update}`);
    if (!refused && fix && plugin.path && ['unconfigured', 'broken'].includes(plugin.status)) {
      const failure = pluginCommand(host.id, 'configure', currentLauncher());
      plugin = inspectHost(host.id).plugin;
      if (!failure && plugin.status === 'ready')
        findings.fixed.push(`${host.name}: configured the ${what}`);
      else
        problem(`could not configure the ${what}: ${failure ?? plugin.problem ?? plugin.status}`);
    }
    checks.push([
      'Integration',
      muted(`GreatPing ${what}${plugin.version ? ` ${plugin.version}` : ''}`),
    ]);
    if (nativeHost(host.id)) {
      const issue = nativeHostProblem(host.id, fix);
      if (fix && host.id === 'opencode' && !issue) plugin = inspectHost(host.id).plugin;
      if (issue) {
        problem(issue);
        checks.push(['Compatibility', bad(issue)]);
      } else {
        const version = nativeQualifiedVersion(host.id);
        if (version) checks.push(['Compatibility', ok(`${version} (qualified)`)]);
      }
      const launch = nativeLaunchHint(host.id);
      if (launch) checks.push(['Activation', muted(launch)]);
      const events = profileOf(host.id)?.native?.events;
      if (events) checks.push(['Adapter events', muted(events.join(', '))]);
    }
    if (plugin.status === 'ready') {
      const failure = await withProgress(`Checking the ${host.name} ${what}`, async () =>
        pluginCommand(host.id, 'check'),
      );
      // The check runs the launcher saved at configure time; its version
      // tells a prerelease refusal from other failures with the same text.
      const refusal = failure ? pluginRefusal(host.id, 'check', failure) : null;
      if (refusal) {
        const reason = `${refusal.plugin} refuses the CLI its launcher starts, ${refusal.cli}: bridges before 0.3.1 accept only a 0.x release`;
        if (!staleReported) problem(`the ${what} ${reason}; ${update}`);
        checks.push([capitalized(what), bad(reason)]);
      } else if (failure) {
        problem(`the ${what} check failed`);
        checks.push([capitalized(what), bad(failure)]);
      } else checks.push([capitalized(what), ok('configured')]);
      const alerts = coverageWords(
        host.id,
        toHostIntegration({ ...report, plugin }).coverage ?? {},
      );
      checks.push([
        'Alerts',
        `${
          alerts.length
            ? ok(alerts.join(', '))
            : muted(`off — ${command(`greatping setup ${host.id} --finished`)}`)
        }${host.id === 'codex' ? ` ${muted('(Codex does not report approvals)')}` : ''}`,
      ]);
      if (alerts.length) checks.push(lastRun(report, findings));
    } else if (plugin.status === 'disabled') {
      findings.checks.push(`${host.name}: the GreatPing plugin is disabled in its plugin manager.`);
      checks.push([capitalized(what), warn('disabled in the agent’s plugin manager')]);
    } else {
      const fixable =
        Boolean(plugin.path) && ['unconfigured', 'broken'].includes(plugin.status) && !refused;
      // A --fix run already reported why its repair failed, and an old or
      // refused plugin is reported once above.
      if (!(fix && fixable) && !refused && !staleReported)
        problem(
          plugin.status === 'unconfigured'
            ? `the ${what} is not configured`
            : `the ${what} needs repair`,
          fixable,
        );
      checks.push([
        capitalized(what),
        bad(
          refused
            ? `${plugin.version} cannot run this CLI's version ${muted(`— ${update}`)}`
            : plugin.status === 'unconfigured'
              ? `not configured ${muted(`— ${command(`greatping setup ${host.id}`)}`)}`
              : (plugin.problem ?? plugin.status),
        ),
      ]);
    }
    if (report.conflicts.length) {
      problem(
        host.native
          ? 'a separate GreatPing skill duplicates the adapter'
          : 'an older direct setup duplicates the plugin',
      );
      checks.push([
        'Duplicates',
        warn(
          `${report.conflicts.join(', ')} ${muted(`— ${host.native ? 'remove them through their installer' : command(`greatping setup ${host.id} --migrate`)}`)}`,
        ),
      ]);
    }
    return checks;
  }
  if (host.native) {
    if (nativeHost(host.id) && profileOf(host.id)?.native) {
      const issue = nativeHostProblem(host.id);
      if (issue) {
        problem(issue);
        checks.push(['Compatibility', bad(issue)]);
      } else {
        const version = nativeQualifiedVersion(host.id);
        if (version) checks.push(['Compatibility', ok(`${version} (qualified)`)]);
      }
    }
    // Not installed for this agent: nothing is wrong, nothing to check.
    checks.push([
      'Adapter',
      muted(`not set up (optional) — ${command(`greatping setup ${host.id}`)}`),
    ]);
    return checks;
  }
  let hooks = report.hooks;
  let skill: SkillState | 'unreadable';
  try {
    skill = skillState(host.id);
  } catch {
    skill = 'unreadable';
  }
  if (hooks.status === 'off' && !report.mcp.registered && skill === 'absent') {
    checks.push([
      'Alerts',
      muted(`not set up (optional) — ${command(`greatping setup ${host.id}`)}`),
    ]);
    return checks;
  }
  // Tied to the only launcher there is: current, with advice, never repaired.
  let pinned = pinnedHooksAdvice(host.id, hooks);
  if (pinned) hooks = { ...hooks, status: 'ok', problem: null };
  const compatibility =
    hooks.status === 'off'
      ? null
      : (host.toml?.versionProblem?.(
          report.detection.level === 'installed' ? report.detection.path : null,
        ) ??
        scriptProblem(host, report.detection.level === 'installed' ? report.detection.path : null));
  if (compatibility) {
    problem(compatibility);
    checks.push(['Compatibility', bad(compatibility)]);
  }
  if (
    fix &&
    !compatibility &&
    !hooks.modified &&
    (hooks.status === 'broken' || hooks.status === 'outdated')
  ) {
    try {
      const before = hooks.problem;
      installHooks(host, launcherFor(host.id), host.id === 'codex' ? true : hooks.finished);
      hooks = inspectHost(host.id).hooks;
      // A repair that installed the only Node there is leaves the hooks tied
      // to it: that is current, and they are tested like any other.
      const tied = pinnedHooksAdvice(host.id, hooks);
      if (tied) {
        pinned = tied;
        hooks = { ...hooks, status: 'ok', problem: null };
      }
      if (hooks.status === 'ok')
        findings.fixed.push(`${host.name}: reinstalled the hooks${before ? ` (${before})` : ''}`);
      else problem(`could not repair the hooks: ${hooks.problem ?? hooks.status}`);
    } catch (error) {
      problem(
        `could not repair the hooks: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  // Inside a --fix run, pointing at --fix again helps nobody.
  const repair = (hint: string) => (fix ? '' : ` ${muted(`— ${command(hint)}`)}`);
  switch (hooks.status) {
    case 'off':
      checks.push(['Alerts', muted(`off — ${command(`greatping setup ${host.id}`)}`)]);
      break;
    case 'outdated':
      if (!fix) problem('the hooks are outdated', true);
      checks.push([
        'Alerts',
        warn(`needs an update: ${hooks.problem}${repair('greatping doctor --fix')}`),
      ]);
      break;
    case 'broken':
      // A hook file someone else changed is left to them.
      if (hooks.modified) {
        problem('GreatPing’s hook file was changed; it is left as it is');
        checks.push(['Alerts', bad(hooks.problem ?? 'hook file changed')]);
        break;
      }
      if (!fix) problem('the hooks cannot run', true);
      checks.push([
        'Alerts',
        bad(`cannot run: ${hooks.problem}${repair('greatping doctor --fix')}`),
      ]);
      break;
    case 'ok': {
      if (hooks.disabled) {
        problem(`the hooks do not run: ${hooks.disabled}`);
        checks.push(['Alerts', bad(`installed, not run: ${hooks.disabled}`)]);
        break;
      }
      const invocation = hooks.invocation;
      const installed = hooks.installed;
      const failure =
        (invocation
          ? await withProgress(`Testing the ${host.name} hooks`, () => probe(invocation, host.id))
          : null) ??
        // An app started outside a terminal (Antigravity's App) runs the
        // command with launchd's PATH, not the shell's.
        (invocation && guiHost(host.id)
          ? await withProgress(`Testing the ${host.name} hooks as an app runs them`, async () => {
              // In the folder the app starts it in, not the caller's.
              const problem = guiLaunchProblem(
                invocation.command,
                invocation.args,
                host.plugin ? host.settingsPath() : undefined,
              );
              return problem ? `${problem}; run greatping doctor --fix` : null;
            })
          : null) ??
        // Gemini CLI and Antigravity also need the installed command, as their
        // shell runs it, to stay silent and succeed.
        (installed
          ? await withProgress(`Testing the ${host.name} hook command`, () =>
              probeInstalled(installed, host.id, host.plugin ? host.settingsPath() : undefined),
            )
          : null);
      if (failure) {
        problem('the hooks failed a test run');
        checks.push(['Alerts', bad(`test run failed: ${failure}`)]);
      } else {
        const what = coverageWords(
          host.id,
          toHostIntegration({ ...report, hooks }).coverage ?? {},
        ).join(', ');
        checks.push(['Alerts', what ? ok(`on ${muted(`(${what})`)}`) : muted('off')]);
      }
      checks.push(lastRun(report, findings));
      if (pinned) checks.push([pinned.row, warn(pinned.advice)]);
    }
  }
  if (host.id === 'codex') {
    let mcp = report.mcp;
    const foreignCache = mcp.codexCache === 'foreign';
    if (fix && mcp.registered && mcp.problem && !foreignCache) {
      const failure = registerCodexMcp(currentLauncher());
      mcp = inspectHost('codex').mcp;
      if (!failure && !mcp.problem) findings.fixed.push('Codex: registered the MCP tools again');
      else problem(`could not register the MCP tools: ${failure ?? mcp.problem}`);
    }
    checks.push([
      'MCP tools',
      !mcp.registered
        ? muted(`not added — ${command(`greatping setup ${host.id}`)}`)
        : mcp.problem
          ? bad(
              `cannot start reliably: ${mcp.problem}${foreignCache ? ` ${muted('(not added by GreatPing)')}` : repair('greatping doctor --fix')}`,
            )
          : ok('registered'),
    ]);
    if (mcp.registered && mcp.problem && (!fix || foreignCache))
      problem('the MCP tools cannot start reliably', !foreignCache);
  }
  if (managedMcpHost(host.id)) {
    const own = report.mcp.registered && managedMcpOwned(host.id);
    // An app started outside a terminal starts the server with launchd's
    // PATH. Only GreatPing's own entry is ever run: a `greatping` server the
    // user configured is theirs, and may do anything when started.
    const asApp = (state: typeof report.mcp): typeof report.mcp => {
      if (!state.registered || state.problem || !guiHost(host.id)) return state;
      // Read again right before running, judged and taken from that one
      // read: an entry replaced meanwhile is never started.
      const entry = ownedJsonMcpInvocation(host.id);
      if (!entry) return state;
      const { command: program, args } = entry;
      const gui = guiLaunchProblem(program, args.at(-1) === 'mcp' ? args.slice(0, -1) : args);
      return gui ? { ...state, problem: gui } : state;
    };
    let mcp = asApp(report.mcp);
    if (fix && own && mcp.problem) {
      let failure: string | null;
      try {
        failure = registerManagedMcp(host.id, launcherFor(host.id));
      } catch (error) {
        // A settings file that changed meanwhile, or cannot be written.
        failure = error instanceof Error ? error.message : String(error);
      }
      mcp = asApp(inspectHost(host.id).mcp);
      if (!failure && !mcp.problem)
        findings.fixed.push(`${host.name}: registered the MCP tools again`);
      else problem(`could not register the MCP tools: ${failure ?? mcp.problem}`);
    }
    checks.push([
      'MCP tools',
      !mcp.registered
        ? muted(`not added — ${command(`greatping setup ${host.id}`)}`)
        : mcp.unreadable
          ? bad(`cannot be read, so the server does not start: ${mcp.problem}`)
          : mcp.problem
            ? bad(
                `cannot start: ${mcp.problem}${own ? repair('greatping doctor --fix') : ` ${muted('(not added by GreatPing)')}`}`,
              )
            : ok(own ? 'registered' : `registered ${muted('(not by GreatPing)')}`),
    ]);
    // A --fix run already reported a failed repair of GreatPing's own entry;
    // any other entry that cannot start is a problem, --fix or not.
    if (mcp.registered && mcp.problem && !(fix && own))
      problem(
        mcp.unreadable
          ? `${mcp.problem} GreatPing's MCP server there does not start; fix the file by hand`
          : 'the MCP tools cannot start',
        own && !fix,
      );
  }
  checks.push(['Skill', skillCheck(host.id, skill, fix, findings)]);
  return checks;
}

function skillCheck(
  id: HostId,
  found: SkillState | 'unreadable',
  fix: boolean,
  findings: Findings,
): string {
  const name = HOSTS[id].name;
  let state = found;
  if (state === 'unreadable') {
    findings.problems.push({ text: `${name}: the skill state cannot be read`, fixable: false });
    return bad('cannot be checked');
  }
  if ((state === 'current' || state === 'outdated') && !skillUserRecorded(id))
    return muted('shared copy set up for another agent');
  if (fix && state === 'outdated') {
    try {
      installSkill(id);
      state = skillState(id);
      if (state === 'current') findings.fixed.push(`${name}: updated the GreatPing skill`);
    } catch (error) {
      findings.problems.push({
        text: `${name}: could not update the skill: ${error instanceof Error ? error.message : String(error)}`,
        fixable: false,
      });
      return bad('cannot be updated');
    }
  }
  switch (state) {
    case 'absent':
      return muted(`not installed — ${command(`greatping setup ${id}`)}`);
    case 'current':
      return ok('installed');
    case 'outdated':
      findings.checks.push(
        `${name}: a newer GreatPing skill is available${fix ? '' : ' (greatping doctor --fix)'}.`,
      );
      return warn(
        `update available${fix ? '' : ` ${muted(`— ${command('greatping doctor --fix')}`)}`}`,
      );
    case 'managed':
      return ok(
        `installed with npx skills ${muted(`— update with ${command('npx skills update greatping --global')}`)}`,
      );
    case 'modified':
      return warn(`edited locally; kept as is ${muted(`(${home(skillDir(id))})`)}`);
    case 'external':
      return ok(`installed ${muted('(not by GreatPing)')}`);
    case 'foreign':
      return warn(`another skill occupies ${home(skillDir(id))}`);
  }
}

/** Agents that drive another host's sessions and run its hooks (attribution.ts). */
const DRIVERS: Record<string, string> = { openclaw: 'OpenClaw', hermes: 'Hermes Agent' };
const DROP_WHY: Record<DropRecord['rule'], string> = {
  driver: 'it answers their prompts itself',
  covered: 'its own hooks alert',
  foreign: 'they are its own turns',
  moved: 'alerted as its own; set it up to use its own hooks',
};

/**
 * Why hook runs alerted nothing lately (attribution.ts): another host or an
 * autonomous agent ran these hooks. Names only; null when none in 30 days.
 */
export function skippedRunsLine(drops: DropRecord[], now = Date.now()): string | null {
  const recent = drops.filter((drop) => now - drop.at < 30 * 86_400_000);
  if (recent.length === 0) return null;
  const name = (id: string) =>
    DRIVERS[id] ?? (Object.hasOwn(HOSTS, id) ? HOSTS[id as HostId].name : id);
  return recent
    .map(
      (drop) =>
        `${name(drop.handler)} hooks run by ${name(drop.host)} (${drop.count}, last ${ago(drop.at)}): ${DROP_WHY[drop.rule]}`,
    )
    .join('; ');
}

/**
 * What doctor says about configured agents the account's devices cannot open
 * yet, or null when there are none or every device can.
 */
export function newerAgentsLine(names: string[], ready: boolean, wide: boolean): string | null {
  if (names.length === 0 || ready) return null;
  return `${names.join(', ')}: alerts show as “Agent” ${
    wide
      ? 'for now: a phone or tablet in the account, or one being linked, may need a GreatPing update (Settings › Devices in the app names a linked one), or the service has them switched off'
      : 'until the GreatPing service supports them'
  }`;
}

export async function doctor(options: { fix: boolean; verbose?: boolean }): Promise<number> {
  if (options.fix) requirePersistentSetup('doctor --fix');
  const ephemeral = runningFromPackageCache();
  const findings: Findings = { problems: [], checks: [], fixed: [] };
  const config = loadConfig();
  ui.heading('Doctor');

  const general: Check[] = [];
  const installation = detectInstallation();
  general.push([
    'Installation',
    muted(
      ephemeral
        ? 'temporary package runner cache'
        : installation.manager === 'local' || installation.manager === 'unknown'
          ? 'source checkout or external installation'
          : installation.manager,
    ),
  ]);
  if (options.verbose) {
    general.push(['Service address', muted(config.apiUrl)]);
    if (config.apiUrl !== DEFAULT_API_URL)
      general.push(['Expected service', muted(DEFAULT_API_URL)]);
    if (installation.root) general.push(['CLI location', muted(installation.root)]);
    if (installation.launcher) general.push(['CLI launcher', muted(installation.launcher)]);
    if (installation.updateCommand)
      general.push(['Update command', muted(installation.updateCommand)]);
  }
  let preloadedReports: HostReport[] | null = null;
  const paired = isPaired(config);
  if (!paired) {
    findings.problems.push({
      text: `This computer is not paired — run ${command('greatping login')}`,
      fixable: false,
    });
    general.push(['Pairing', bad(`not paired ${muted(`— ${command('greatping login')}`)}`)]);
  } else if (pairingProblem(config) === 'environment_mismatch') {
    findings.problems.push({ text: 'The pairing belongs to another environment', fixable: false });
    if (!options.verbose) general.push(['Expected service', muted(DEFAULT_API_URL)]);
    general.push(['Pairing', bad('belongs to another environment; alerts cannot use this CLI')]);
    general.push([
      'Repair',
      muted(
        'Use a phone build for the same service, then greatping logout and greatping login. Existing credentials are preserved; doctor --fix cannot migrate pairing.',
      ),
    ]);
  } else {
    try {
      const me = await withProgress('Checking pairing with GreatPing', (signal) =>
        api<MachineMeResponse>(config, 'GET', '/machine/me', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        }),
      );
      general.push(['Pairing', ok(plain(me.machine.name))]);
      const receiving = me.devices.some(
        (device) => device.mode === 'first' || device.mode === 'standard',
      );
      if (!receiving)
        findings.checks.push('No device receives alerts from this computer; change it in the app.');
      general.push([
        'Devices',
        receiving
          ? ok(me.devices.map((device) => plain(device.name)).join(', '))
          : warn('no device receives alerts'),
      ]);
      const allReports = HOST_IDS.map(inspectHost);
      // Agents outside the ids every installed app opens go out as `other`
      // until each device of the account can open them (the service says so
      // in every response; docs/harness-support.md, "Who may send a new id").
      const newer = allReports
        .filter((report) => !isBaselineHost(alertHostOf(report.host.id)) && report.configured)
        .map((report) => report.host.id);
      preloadedReports = allReports;
      const line = newerAgentsLine(
        newer.map((id) => HOSTS[id].name),
        hostsReady(config),
        wideReports(config),
      );
      if (line) general.push(['Newer agents', warn(line)]);
      const paused = me.machine.alertsPausedUntil;
      general.push([
        'Alerts',
        paused
          ? warn(`paused until ${clock(paused)} ${muted(`— ${command('greatping resume')}`)}`)
          : ok('active'),
      ]);
      // Servers before migration 0008 know neither the delay nor pausing.
      const delay = me.machine.presenceDelaySec as number | undefined;
      general.push([
        'Presence delay',
        delay === undefined
          ? warn('not available yet; alerts are sent at once')
          : muted(
              delay > 0 ? `${delay}s while you are at the computer (change it in the app)` : 'off',
            ),
      ]);
    } catch (error) {
      if (error instanceof CommandInterrupted) throw error;
      findings.problems.push({
        text: 'The pairing could not be checked with GreatPing',
        fixable: false,
      });
      general.push(['Pairing', bad(error instanceof Error ? error.message : String(error))]);
    }
  }
  const skipped = skippedRunsLine(readDrops());
  if (skipped) general.push(['Skipped runs', muted(skipped)]);
  const presence = readPresence();
  const AWAY_TEXT = {
    locked: 'away: screen locked',
    switched: 'away: another session is on the screen',
    lid: 'away: lid closed',
  } as const;
  general.push([
    'Presence',
    presence.away
      ? ok(`detected ${muted(`(${AWAY_TEXT[presence.away]})`)}`)
      : presence.idle === null
        ? muted('not detectable here; attention alerts always wait the presence delay')
        : ok(`detected ${muted(`(idle ${presence.idle}s; away after ${AWAY_AFTER_SEC}s)`)}`),
  ]);
  ui.rows(general);

  const reports = (preloadedReports ?? HOST_IDS.map(inspectHost)).filter(relevant);
  for (const report of reports) {
    const checks = await hostChecks(report, options.fix, findings);
    print();
    print(`  ${color.bold(report.host.name)}`);
    ui.rows(checks.map(([label, value]) => [`  ${label}`, value]));
  }
  if (reports.length === 0) {
    print();
    ui.info('No supported agent was found for this user.');
  }
  await reportMachineWithProgress(config);
  print();
  if (findings.fixed.length) {
    for (const line of findings.fixed) ui.success(`Fixed — ${line}`);
    print();
  }
  const { problems } = findings;
  if (problems.length > 0) {
    ui.error(`${problems.length} problem${problems.length === 1 ? '' : 's'} found:`);
    for (const item of problems) print(`    ${muted('•')} ${item.text}`);
    if (!options.fix && problems.some((item) => item.fixable))
      ui.next(
        ephemeral
          ? persistentInstall('doctor --fix')
          : `Run ${command('greatping doctor --fix')} to repair hooks, tools, plugins and skills.`,
      );
    if (findings.checks.length) {
      ui.warn('Also to check:');
      for (const line of findings.checks) print(`    ${muted('•')} ${line}`);
    }
    print();
    return 1;
  }
  if (findings.checks.length) {
    ui.success('No problems found.');
    ui.warn(`To check:`);
    for (const line of findings.checks) print(`    ${muted('•')} ${line}`);
  } else ui.success('Everything looks good.');
  const configured = reports.some(
    (report) => report.hooks.status !== 'off' || report.plugin.status !== 'absent',
  );
  if (!configured)
    ui.next(
      `No agent alerts automatically yet. ${ephemeral ? persistentInstall('setup') : `Set them up with ${command('greatping setup')}.`}`,
    );
  if (paired) ui.next(`To check delivery to your devices, run ${command('greatping test')}.`);
  print();
  return 0;
}

/**
 * `greatping doctor --report`: the support report of this computer on stdout,
 * to read and paste into a message to support. Unlike the rest of doctor
 * it holds no paths, names, service address or raw errors; the service
 * sends only this computer, its own alerts and each device's mode for it.
 */
export async function doctorReport(): Promise<number> {
  const config = loadConfig();
  if (!isPaired(config)) {
    ui.error('This computer is not paired.', `Run ${command('greatping login')} first.`);
    return 1;
  }
  const installation = detectInstallation();
  const local = [
    `GreatPing CLI ${VERSION} · Node ${process.versions.node}`,
    `System: ${process.platform} ${os.release()} ${process.arch}`,
    `Installation: ${installation.manager === 'local' || installation.manager === 'unknown' ? 'other' : installation.manager}`,
    `Service: ${config.apiUrl === DEFAULT_API_URL ? 'GreatPing' : 'custom'}`,
  ];
  try {
    const report = await withProgress('Reading diagnostics from GreatPing', (signal) =>
      api<DiagnosticsReport>(config, 'GET', '/machine/me/diagnostics', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        updateLocalSettings: false,
      }),
    );
    // Every field comes from the service: strip escapes line by line, keeping the layout.
    process.stdout.write(formatDiagnostics(report, local).split('\n').map(plain).join('\n'));
    ui.info(`Send this to support@greatping.com with a description of the problem.`);
    return 0;
  } catch (error) {
    if (error instanceof CommandInterrupted) throw error;
    const problem =
      pairingProblem(config) === 'environment_mismatch'
        ? 'The saved pairing belongs to a different GreatPing environment.'
        : error instanceof ApiError && error.status === 401
          ? 'The service rejected this computer’s pairing.'
          : error instanceof ApiError && error.status > 0
            ? `The service could not provide diagnostics (HTTP ${error.status}).`
            : 'The service could not be reached.';
    process.stdout.write(
      `GreatPing support report\n\nThis app or CLI\n${local.map((line) => `  ${line}`).join('\n')}\n\n${problem}\n`,
    );
    ui.warn(`${problem} Only this computer’s part is included.`);
    return 1;
  }
}
