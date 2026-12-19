import { isPaired, loadConfig, pairingProblem } from '../config';
import {
  HOST_IDS,
  type HostReport,
  inspectHost as readHost,
  relevant,
  toHostIntegration,
} from '../integrations';
import { coverageWords } from '../integrations/coverage';
import { HOSTS, pinnedHooks } from '../integrations/host-hooks';
import { PROFILES, profileOf } from '../integrations/hosts';
import { currentLauncher } from '../integrations/launcher';
import { nativeHost, nativeLaunchHint } from '../integrations/native-adapters';
import { oldPluginAdvice, pluginCommand } from '../integrations/plugins';
import { executeRemoval, integrationRemoval } from '../integrations/removal';
import { skillState } from '../integrations/skill';
import { forgetSkillChoices, shortPaths } from '../integrations/skills-cli';
import type { HostId } from '../integrations/state';
import { withProgress } from '../progress';
import { reportMachineWithProgress } from '../report';
import { color, command, confirm, interactive, muted, print, ui } from '../ui';
import { requirePersistentSetup } from './persistent-setup';
import { interactiveSetup, scriptedSetup } from './setup-flow';
import { UsageError } from './usage';

const inspectHost = (id: HostId) => readHost(id, true);

export function parseHost(name: string | undefined, usage: string): HostId | null {
  if (name === undefined || name === 'all') return null;
  const value = name.toLowerCase();
  if (value === 'claude' || value === 'claude-code') return 'claude';
  if (value === 'codex') return 'codex';
  if (value === 'gemini' || value === 'gemini-cli') return 'gemini';
  if (value === 'qwen' || value === 'qwen-code') return 'qwen';
  if (value === 'copilot' || value === 'copilot-cli') return 'copilot';
  if (value === 'antigravity' || value === 'agy') return 'antigravity';
  if (nativeHost(value)) return value;
  const profile = Object.values(PROFILES).find(
    (item) => item.id === value || item.aliases.includes(value),
  );
  if (profile) return profile.id;
  throw new UsageError(usage, `Unknown agent "${name}". Supported: ${HOST_IDS.join(', ')}.`);
}

export interface SetupOptions {
  /** Also alert when the agent finishes a turn; undefined keeps the current choice. */
  finished?: boolean;
  /** Direct Codex: GreatPing's MCP tools; undefined keeps the current choice. */
  mcp?: boolean;
  skill: boolean;
  remove: boolean;
  yes: boolean;
  /** Explicitly migrate owned direct integrations to an installed plugin. */
  migrate?: boolean;
  /** Offered right after pairing; skipping it keeps the pairing. */
  afterLogin?: boolean;
}

const pluginRemoval = (id: HostId) =>
  id === 'claude'
    ? 'claude plugin uninstall greatping@greatping'
    : 'codex plugin remove greatping@greatping';

/** `--migrate`: configure the installed plugin, then remove the direct integration it replaces. */
async function migrate(ids: HostId[], options: SetupOptions): Promise<number> {
  ui.heading('Move to the GreatPing plugin');
  let failed = false;
  let changed = false;
  for (const id of ids) {
    const report = inspectHost(id);
    const plugin = report.plugin;
    if (plugin.status === 'disabled' || plugin.status === 'unknown' || !plugin.path) {
      ui.error(
        `${report.host.name}: ${plugin.problem ?? 'the GreatPing plugin is disabled; enable it in the agent’s plugin manager.'}`,
      );
      failed = true;
      continue;
    }
    const removals = integrationRemoval([id]);
    print(`  ${report.host.name}: configure the GreatPing plugin, then remove:`);
    for (const change of removals) print(`  ${muted('•')} ${shortPaths(change.label)}`);
    if (!removals.length) print(`  ${muted('•')} ${muted('nothing; no direct setup was found')}`);
    print();
    if (!options.yes) {
      if (!interactive)
        throw new UsageError(null, 'Add --yes to apply this plan. No settings were changed.');
      if (!(await confirm('Apply these changes?', true))) {
        if (!changed) {
          ui.info('Nothing changed.');
          return Number(process.exitCode ?? 0);
        }
        // An agent moved before this one stays moved: say so, and report it.
        ui.info(`${report.host.name} was left as it is.`);
        if (process.exitCode === 130) break;
        continue;
      }
    }
    // Capture existing alert preferences before removing legacy hooks.
    const launcher = currentLauncher();
    const problem = pluginCommand(id, 'configure', launcher, options.finished);
    changed = true;
    if (problem) {
      ui.error(
        `${report.host.name}: the plugin could not be configured.`,
        oldPluginAdvice(id, problem, launcher, { kind: 'plugin', name: report.host.name }) ??
          problem,
      );
      failed = true;
      continue;
    }
    if (removals.length) {
      const removed = await withProgress(
        'Moving the direct setup into the plugin',
        (signal, update) => executeRemoval(removals, { signal, onAction: update }),
      );
      for (const result of removed) {
        if (result.status === 'failed') {
          failed = true;
          ui.error(shortPaths(result.label), result.error);
        } else ui.success(shortPaths(result.label));
      }
    }
    const checked = pluginCommand(id, 'check');
    if (checked) {
      failed = true;
      ui.error(`${report.host.name}: the plugin check failed.`, checked);
    } else ui.success(`${report.host.name} now uses the GreatPing plugin.`);
  }
  await reportMachineWithProgress(loadConfig());
  print();
  if (!failed) ui.next('Restart the agent to load the plugin.');
  if (!isPaired(loadConfig()))
    ui.next(`Pair this computer with your phone: ${command('greatping login')}`);
  print();
  return failed ? 1 : Number(process.exitCode ?? 0);
}

/** `--remove`: everything GreatPing owns for the agents; native plugins stay with their manager. */
async function remove(only: HostId | null, options: SetupOptions): Promise<number> {
  const ids = only ? [only] : HOST_IDS;
  const changes = integrationRemoval(ids);
  const plugins = ids.filter((id) => !nativeHost(id) && inspectHost(id).plugin.status !== 'absent');
  ui.heading('Remove agent setup');
  for (const id of plugins) {
    ui.info(`${HOSTS[id].name} uses the GreatPing plugin, which its plugin manager owns.`);
    ui.next(`Remove the plugin with ${command(pluginRemoval(id))}`);
  }
  if (!changes.length) {
    forgetSkillChoices(ids);
    ui.info(
      plugins.length
        ? 'There is nothing else to remove.'
        : 'No GreatPing agent setup was found. Nothing changed.',
    );
    print();
    return 0;
  }
  if (plugins.length) print();
  for (const change of changes) print(`  ${muted('•')} ${shortPaths(change.label)}`);
  print();
  if (!options.yes) {
    if (!interactive)
      throw new UsageError(null, 'Add --yes to remove these. No settings were changed.');
    if (!(await confirm('Remove these?', false))) {
      if (!process.exitCode) ui.info('Nothing changed.');
      return Number(process.exitCode ?? 0);
    }
  }
  const results = await withProgress(
    'Removing agent setup',
    (signal, update) => executeRemoval(changes, { signal, onAction: update }),
    {
      interrupted:
        'Setup removal interrupted. Some changes may already be applied; run greatping doctor.',
    },
  );
  for (const result of results) {
    if (result.status === 'failed') ui.error(shortPaths(result.label), result.error);
    else ui.success(shortPaths(result.label));
  }
  await reportMachineWithProgress(loadConfig());
  const failed = results.some((result) => result.status === 'failed');
  // A removed agent no longer asks to keep a skill another agent shares.
  forgetSkillChoices(ids);
  print();
  if (!failed) {
    ui.next('Restart running agent sessions to unload GreatPing.');
    ui.next(muted('This computer stays paired; the GreatPing CLI stays installed.'));
    print();
  }
  return failed ? 1 : 0;
}

export async function setup(target: string | undefined, options: SetupOptions): Promise<number> {
  const only = parseHost(target, 'setup');
  const targets = only ? [only] : HOST_IDS.filter((id) => !profileOf(id)?.native?.optIn);
  if (options.migrate && options.remove)
    throw new UsageError(
      'setup',
      'Choose either --migrate or --remove.',
      'No settings were changed.',
    );
  if (only && nativeHost(only) && options.migrate)
    throw new UsageError(
      'setup',
      '--migrate is for Claude Code and Codex, which have a GreatPing plugin.',
      'No settings were changed.',
    );
  if (options.remove) return remove(only, options);
  requirePersistentSetup('setup');
  if (pairingProblem(loadConfig()) === 'environment_mismatch') {
    ui.warn(
      'Saved pairing belongs to another environment. Components can be configured, but alerts cannot use this CLI until it is paired with a phone build for the same service.',
    );
  }
  if (options.migrate) {
    const plugins = targets.filter(
      (id) => !nativeHost(id) && inspectHost(id).plugin.status !== 'absent',
    );
    if (!plugins.length)
      throw new UsageError(
        'setup',
        `--migrate requires an installed GreatPing plugin for ${only ? HOSTS[only].name : 'Claude Code or Codex'}.`,
        'Install the plugin through the agent’s plugin manager first; the direct setup keeps working until then.',
      );
    return migrate(plugins, options);
  }
  // A person at a terminal reviews one plan; scripts pass flags and --yes.
  if (interactive && !options.yes) return interactiveSetup(targets, options, !only);
  return scriptedSetup(targets, options, Boolean(only));
}

/** One line per agent for `status` and `hooks status`: what alerts and what is set up. */
export function hostSummary(id: HostId, preloaded?: HostReport): string | null {
  const report = preloaded ?? inspectHost(id);
  if (!relevant(report)) return null;
  if (report.plugin.present) {
    const plugin = report.plugin;
    const what = report.host.native ? 'adapter' : 'plugin';
    const alerts = coverageWords(id, toHostIntegration(report).coverage ?? {});
    return [
      `${what} ${plugin.version ?? ''}`.trim(),
      plugin.status === 'ready'
        ? alerts.length
          ? color.green(alerts.join(', '))
          : color.yellow('alerts off')
        : `${color.yellow(plugin.status === 'disabled' ? 'disabled' : plugin.status === 'unconfigured' ? 'not configured' : 'needs repair')}${plugin.status === 'disabled' ? '' : muted(` — greatping setup ${id}`)}`,
      ...(report.conflicts.length
        ? [
            color.yellow(
              report.host.native
                ? 'duplicate skill — remove it through its installer'
                : `older direct setup — greatping setup ${id} --migrate`,
            ),
          ]
        : []),
    ].join(muted(' · '));
  }
  if (!report.configured && report.hooks.status === 'off')
    return muted(`not set up — greatping setup ${id}`);
  const parts: string[] = [];
  // Codex decides itself whether configured hooks run (/hooks), so it is not called "on".
  const configured = id === 'codex' ? 'hooks configured' : 'alerts on';
  // Tied to the only launcher there is: a repair changes nothing, so it is
  // current like ok (the host may still have turned it off), with doctor's
  // advice instead of a repair.
  const pinned = report.hooks.status === 'outdated' && pinnedHooks(id, report.hooks);
  switch (pinned ? 'ok' : report.hooks.status) {
    case 'ok':
      parts.push(
        report.hooks.disabled
          ? `${color.red('alerts turned off')} ${muted(`— ${report.hooks.disabled}`)}`
          : pinned
            ? `${color.green(configured)} ${muted('— see greatping doctor')}`
            : color.green(configured),
      );
      break;
    case 'outdated':
      parts.push(`${color.yellow('alerts need an update')} ${muted('— greatping doctor --fix')}`);
      break;
    case 'broken':
      parts.push(`${color.red('alerts broken')} ${muted('— greatping doctor --fix')}`);
      break;
    default:
      parts.push(muted('alerts off'));
  }
  if (report.hooks.status !== 'off') {
    if (toHostIntegration(report).finished)
      parts.push(id === 'codex' ? 'finished turns' : 'incl. finished turns');
  }
  if (report.mcp.registered) parts.push('MCP tools');
  if (report.skill) {
    let outdated = false;
    try {
      outdated = skillState(id) === 'outdated';
    } catch {}
    parts.push(
      outdated
        ? `${color.yellow('skill update available')} ${muted('— greatping doctor --fix')}`
        : 'skill',
    );
  }
  return parts.join(muted(' · '));
}

/** A note under an agent's status row: what only the agent itself can confirm. */
export function hostNote(id: HostId, preloaded?: HostReport): string | null {
  const launch = nativeLaunchHint(id);
  const report = launch || id === 'codex' ? (preloaded ?? inspectHost(id)) : null;
  if (launch && report?.plugin.status === 'ready') return muted(launch);
  if (id !== 'codex' || !report) return null;
  const hooks =
    report.hooks.status === 'ok' ||
    (report.hooks.status === 'outdated' && pinnedHooks(id, report.hooks)) ||
    (report.plugin.status === 'ready' && report.plugin.finished);
  if (!hooks || report.lastHookAt !== null) return null;
  // The CLI cannot see Codex's trust decision, only that no hook has run yet.
  return muted('Not run yet. Codex runs new hooks once you trust them in /hooks.');
}
