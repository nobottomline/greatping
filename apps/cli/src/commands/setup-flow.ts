import { existsSync } from 'node:fs';
import type { MachineMeResponse, ProjectLabels } from '@greatping/protocol';
import { z } from 'zod';
import { api } from '../api';
import { configDir, isPaired, loadConfig, withConfigLock } from '../config';
import { cachedProjectLabels } from '../identity';
import { type HostReport, inspectHost, relevant, sharedSkill } from '../integrations';
import { alertWords, supportedPromptAlerts } from '../integrations/coverage';
import { hostCommand } from '../integrations/detection';
import { CLAUDE_ALERTS, type ClaudeAlert } from '../integrations/events';
import {
  HOST_ALERTS,
  HOSTS,
  installHooks,
  pinnedHooks,
  selectedAlerts,
  uninstallHooks,
} from '../integrations/host-hooks';
import { profileOf } from '../integrations/hosts';
import { currentLauncher, launcherFor } from '../integrations/launcher';
import {
  codexConfig,
  codexLauncher,
  managedMcpHost,
  managedMcpOwned,
  managedMcpPath,
  registerCodexMcp,
  registerManagedMcp,
  unregisterCodexMcp,
  unregisterManagedMcp,
} from '../integrations/mcp';
import {
  bundledAdapterVersion,
  canConfirmOpenCodeVersion,
  installNativeAdapter,
  nativeHost,
  nativeHostProblem,
  nativeInstallProblem,
  nativeLaunchHint,
} from '../integrations/native-adapters';
import { oldPluginAdvice, pluginCommand } from '../integrations/plugins';
import { sharedSkillKept } from '../integrations/removal';
import {
  bundledSkill,
  forgetSkillUser,
  hasOtherInstaller,
  installSkill,
  pathMissing,
  recordSkillUser,
  type SkillState,
  skillDir,
  skillState,
  skillUserRecorded,
  uninstallSkill,
} from '../integrations/skill';
import {
  home,
  keptAsIs,
  rememberSkillChoices,
  runSkillsInstaller,
  savedOptions,
  skillDeclined,
  updateSavedOptions,
} from '../integrations/skills-cli';
import type { HostId } from '../integrations/state';
import { CommandInterrupted, withProgress } from '../progress';
import { reportMachineWithProgress } from '../report';
import { menu, type PickerItem, pickSetup } from '../setup-picker';
import { capitalized, color, command, listOf, muted, print, ui } from '../ui';
import { setProjectLabels } from './project';
import { UsageError } from './usage';

/**
 * Interactive `greatping setup`: detect, show one plan, apply it, summarize.
 * Nothing on disk changes before the plan is applied, so Escape, Ctrl+C or
 * Cancel at any point before that leave every setting as it was.
 */

type Kind = 'direct' | 'plugin' | 'adapter';

export interface Agent {
  id: HostId;
  name: string;
  kind: Kind;
  /** Unselected agents are left unchanged, including existing integrations. */
  selected: boolean;
  report: HostReport;
  /** Why setup cannot change this agent; shown in the plan, never applied. */
  blocked: string | null;
  /**
   * The block is about state that writing would damage or that setup must not
   * guess about (unreadable settings, edited files, a conflicting plugin);
   * scripted setup then changes nothing for any agent. Otherwise the agent is
   * only absent or unsupported and is skipped.
   */
  unsafe: boolean;
  /**
   * Scripted setup of all agents found: this blocked agent is only absent or
   * unsupported and is reported, not counted as a failure.
   */
  skipped?: boolean;
  /** A problem that leaves part of this agent as it is, e.g. an unreadable skill state. */
  warning: string | null;
  alerts: ClaudeAlert[];
  finished: boolean;
  /** Direct Codex, Gemini CLI, Qwen Code and Copilot CLI: GreatPing tools over MCP. */
  mcp: boolean;
  /** Direct hosts: whether the bundled skill should be installed. */
  skill: boolean;
  /** Direct hosts: the skill's state, or null when setup leaves skills alone. */
  skillState: SkillState | null;
}

interface Plan {
  agents: Agent[];
  /** Null when the computer is not paired: the setting lives on the server. */
  labels: { current: ProjectLabels; wanted: ProjectLabels } | null;
  npx: boolean;
  /** Whether the skill rows (bundled and npx) are offered. */
  skills: boolean;
}

interface Step {
  label: string;
  run(): string | null;
}

export interface FlowOptions {
  finished?: boolean;
  /** Direct Codex and Gemini CLI: GreatPing's MCP tools; undefined keeps the current choice. */
  mcp?: boolean;
  skill: boolean;
  /** Setup offered right after pairing: skipping it keeps the pairing. */
  afterLogin?: boolean;
}

const ALERT_WORDS: Record<ClaudeAlert, string> = {
  questions: 'questions',
  permissions: 'permissions',
  'tool-input': 'tool input',
};
const ALERT_HINTS: Record<ClaudeAlert, (agent: string) => string> = {
  questions: (agent) => `Alert when ${agent} asks you a question.`,
  permissions: (agent) => `Alert when ${agent} asks you to approve an action.`,
  'tool-input': () => 'Alert when a connected tool asks for your input.',
};

// Choices for directly set-up hosts are remembered while their alerts are off.
const selectionSchema = z.object({
  alerts: z.array(z.enum(CLAUDE_ALERTS)),
  finished: z.boolean(),
  mcp: z.boolean(),
});
type Selection = z.infer<typeof selectionSchema>;
function rememberSelections(agents: Agent[]): void {
  if (!agents.some((agent) => agent.kind === 'direct')) return;
  updateSavedOptions((saved) => {
    for (const agent of agents) {
      if (agent.kind !== 'direct') continue;
      const previous = saved[agent.id];
      saved[agent.id] = {
        ...(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}),
        alerts: agent.alerts,
        finished: agent.finished,
        mcp: agent.mcp,
      };
    }
    return true;
  });
}

function missingHost(report: HostReport): string | null {
  if (report.detection.level !== 'none' || report.configured) return null;
  const { id, name } = report.host;
  return `${name} was not found for this user. Install ${name}, then run greatping setup ${id} again.`;
}

function traceHint(report: HostReport): string | null {
  return report.detection.level === 'traces'
    ? `Only ${home(report.detection.path)} was found, no ${hostCommand(report.host.id)} command`
    : null;
}

function directAgent(report: HostReport, options: FlowOptions, content: string | null): Agent {
  const id = report.host.id;
  const parsed = selectionSchema.safeParse(savedOptions()[id]);
  const previous: Selection | undefined = parsed.success ? parsed.data : undefined;
  const on = report.hooks.status !== 'off';
  let state: SkillState | null = null;
  let warning: string | null = null;
  if (options.skill && content !== null) {
    const read = () => {
      try {
        return skillState(id, content);
      } catch {
        return null;
      }
    };
    // Under the journal's lock, as installSkill writes and records a copy:
    // another agent's setup is never seen between the two, its copy written
    // but not yet recorded and so taken for someone else's. Without
    // GreatPing's folder no setup is installing (the lock lives there), and
    // a preview creates nothing. A busy lock is reported as busy; any other
    // failure to take it leaves the skill as it is, like an unreadable state.
    const busy = 'The GreatPing installation journal is busy. Retry the command.';
    if (!existsSync(configDir())) state = read();
    else {
      try {
        state = withConfigLock(read, 5000, busy);
      } catch (error) {
        if (error instanceof Error && error.message === busy) throw error;
        state = null;
      }
    }
    // Never show parser output: these files belong to other tools.
    if (state === null)
      warning = `The skill state at ${home(skillDir(id))} or of npx skills cannot be read; the skill is left as it is.`;
  }
  const offered = state !== null && keptAsIs(id, state) === null;
  // Never rewrite settings that cannot be read.
  const unreadable = report.hooks.unreadable === true;
  const modified = report.hooks.modified === true;
  return {
    id,
    name: report.host.name,
    kind: 'direct',
    selected: relevant(report),
    report,
    blocked:
      (unreadable || modified) && report.host.script
        ? report.hooks.problem
        : unreadable
          ? HOSTS[id].toml
            ? report.hooks.problem
            : `${home(HOSTS[id].settingsPath())} cannot be read as JSON; fix or remove it, then run greatping setup ${id} again.`
          : modified
            ? `${home(HOSTS[id].settingsPath())} was changed after GreatPing wrote it, or GreatPing did not write it; remove or rename it, then run greatping setup ${id} again.`
            : missingHost(report),
    unsafe: unreadable || modified,
    warning,
    // A missing component is a kept choice only when a saved preference says so;
    // a skill installed some other way says nothing about alerts or tools.
    alerts:
      HOST_ALERTS[id] ??
      (on
        ? selectedAlerts(HOSTS[id])
        : (previous?.alerts ?? [...(HOSTS[id].alerts ?? CLAUDE_ALERTS)])),
    // Finished turns are on by default except for Claude Code, which notifies
    // in its own terminal and runs inside SDK applications.
    finished:
      options.finished ?? (on ? report.hooks.finished : (previous?.finished ?? id !== 'claude')),
    mcp: mcpHost(id) && (options.mcp ?? (report.mcp.registered || (previous?.mcp ?? true))),
    // Offered until the user turns it off once. A copy that another agent
    // shares says nothing about this agent's choice.
    skill:
      offered && (sharedSkill(id) ? !skillDeclined(id) : state !== 'absent' || !skillDeclined(id)),
    skillState: state,
  };
}

/** Hosts whose direct setup registers GreatPing's MCP server. */
const mcpHost = (id: HostId) => id === 'codex' || managedMcpHost(id);

function packagedAgent(report: HostReport, options: FlowOptions): Agent {
  const id = report.host.id;
  const plugin = report.plugin;
  const adapter = nativeHost(id);
  let blocked: string | null = null;
  let unsafe = false;
  const missing = missingHost(report);
  if (adapter && missing) {
    blocked = missing;
  } else if (adapter) {
    // Everything installing the files needs is checked now, before anything is written.
    const problem = filesOutdated(id, plugin) ? nativeInstallProblem(id) : null;
    blocked = problem?.message ?? nativeHostProblem(id);
    unsafe = problem?.unsafe ?? false;
    if (!blocked && plugin.status === 'unknown') {
      blocked = plugin.problem;
      unsafe = true;
    }
  } else if (plugin.status === 'disabled' || plugin.status === 'unknown' || !plugin.path) {
    blocked =
      plugin.status === 'disabled'
        ? 'The GreatPing plugin is disabled; enable it in the agent’s plugin manager.'
        : (plugin.problem ?? 'The GreatPing plugin cannot be verified.');
    unsafe = plugin.status === 'unknown';
  }
  if (!blocked && report.conflicts.length) {
    blocked = adapter
      ? 'A separate GreatPing skill conflicts with this adapter. Remove it through its installer first.'
      : `An older direct integration is still active. Run greatping setup ${id} --migrate to keep one integration owner.`;
    unsafe = true;
  }
  const configured = plugin.status === 'ready' || plugin.status === 'broken';
  return {
    id,
    name: report.host.name,
    kind: adapter ? 'adapter' : 'plugin',
    selected: relevant(report),
    report,
    blocked,
    unsafe,
    warning: null,
    alerts: adapter
      ? supportedPromptAlerts(id)
      : id === 'codex'
        ? []
        : plugin.status === 'ready'
          ? plugin.alerts
          : [...CLAUDE_ALERTS],
    // Plugins and adapters alert on finished turns by default, except Claude
    // Code, whose earlier direct hooks decide (as the plugin bridge does).
    finished:
      options.finished ?? (configured ? plugin.finished : id !== 'claude' || report.hooks.finished),
    mcp: false,
    skill: false,
    skillState: null,
  };
}

/** Whether an adapter's files need to be (re)installed from this CLI. */
function filesOutdated(id: HostId, plugin: HostReport['plugin']): boolean {
  return (
    nativeHost(id) && (plugin.status !== 'ready' || plugin.version !== bundledAdapterVersion(id))
  );
}
const adapterOutdated = (agent: Agent) => filesOutdated(agent.id, agent.report.plugin);

/**
 * Direct Codex adds its MCP tools through the `codex` command. Without it
 * (the desktop app alone, a stale ~/.codex, a CI image) the hooks and the
 * skill are still set up and only the tools are left out, with this note.
 */
function mcpSkipped(agent: Agent): string | null {
  if (agent.kind !== 'direct' || agent.id !== 'codex' || !agent.mcp) return null;
  if (agent.report.mcp.codexCache === 'foreign')
    return 'The cache-bound GreatPing MCP entry was not added by GreatPing and is left as it is.';
  // Repairing the existing launcher does not require the Codex executable.
  if (agent.report.mcp.codexCache === 'recorded') return null;
  if (agent.report.mcp.registered && !agent.report.mcp.problem) return null;
  let reason = 'the codex command is not on PATH';
  try {
    if (codexLauncher()) return null;
  } catch (error) {
    reason = error instanceof Error ? error.message.replace(/\.$/, '') : String(error);
  }
  // A registration that exists but cannot start is not "not added".
  const what = agent.report.mcp.registered
    ? `the GreatPing MCP entry cannot start (${agent.report.mcp.problem}) and was not registered again`
    : 'MCP tools were not added';
  return `${capitalized(what)}: ${reason}. Alerts and the skill work without them. Install the Codex CLI and run greatping setup codex again, or go without them with greatping setup codex --no-mcp --yes.`;
}

/** OpenCode loads its adapter on start, so the files can be prepared before it is installed. */
const prepared = (agent: Agent) =>
  agent.kind === 'adapter' &&
  agent.report.plugin.status === 'absent' &&
  agent.report.detection.level !== 'installed';

/** Why setup cannot apply this agent's plan, if anything. */
const issue = (agent: Agent) => (agent.selected ? agent.blocked : null);

/** What setup leaves out for a selected agent while applying the rest. */
const note = (agent: Agent) => (agent.selected ? (agent.warning ?? mcpSkipped(agent)) : null);

function configurePackage(agent: Agent): string | null {
  const launcher = currentLauncher();
  const configured = pluginCommand(agent.id, 'configure', launcher, agent.finished);
  // A plugin before 0.3.1 refuses a CLI labeled as a prerelease, in words
  // that blame the CLI; name the plugin that needs the update instead.
  const advice = configured ? oldPluginAdvice(agent.id, configured, launcher, agent) : null;
  if (advice) return advice;
  if (configured) return configured;
  const checked = pluginCommand(agent.id, 'check');
  if (checked && agent.report.conflicts.length && agent.kind === 'plugin')
    return `${checked} Migrate the older direct setup with greatping setup ${agent.id} --migrate.`;
  return checked;
}

/**
 * Direct agents this plan turns the skill off for. They no longer keep a copy
 * they share alive for each other: the first of them removes it.
 */
export function skillOff(agents: Agent[]): HostId[] {
  return agents
    .filter((agent) => agent.selected && agent.kind === 'direct' && !agent.skill && !issue(agent))
    .map((agent) => agent.id);
}

/** The changes applying the plan makes for one agent, in order. */
export function steps(agent: Agent, content: string | null, off: HostId[] = []): Step[] {
  const { id, name, report } = agent;
  if (!agent.selected || issue(agent)) return [];
  if (agent.kind !== 'direct') {
    const files = adapterOutdated(agent);
    const refreshCoverage =
      id === 'opencode' &&
      !files &&
      report.plugin.hostMajor === undefined &&
      report.detection.level === 'installed' &&
      canConfirmOpenCodeVersion();
    const refresh = (): Step => ({
      label: `${name}: confirm supported alert types`,
      run: () => nativeHostProblem('opencode', true),
    });
    if (!files && report.plugin.status === 'ready' && report.plugin.finished === agent.finished)
      return refreshCoverage ? [refresh()] : [];
    const label =
      agent.kind === 'plugin'
        ? `${name}: configure the plugin`
        : report.plugin.status !== 'absent'
          ? `${name}: update the adapter`
          : prepared(agent)
            ? `${name}: prepare the adapter (${name} is not installed yet)`
            : `${name}: install the adapter`;
    return [
      {
        label,
        run: () => {
          if (files && nativeHost(id)) installNativeAdapter(id);
          return configurePackage(agent);
        },
      },
      ...(refreshCoverage ? [refresh()] : []),
    ];
  }
  const host = HOSTS[id];
  const list: Step[] = [];
  const enabled = id === 'codex' ? agent.finished : agent.finished || agent.alerts.length > 0;
  const sameAlerts =
    HOST_ALERTS[id] !== undefined || selectedAlerts(host).join(',') === agent.alerts.join(',');
  // Hooks tied to the only launcher there is are current: reinstalling them
  // changes nothing (doctor gives the advice).
  const current = report.hooks.status === 'ok' || pinnedHooks(id, report.hooks);
  if (enabled && (!current || report.hooks.finished !== agent.finished || !sameAlerts))
    list.push({
      label: `${name}: ${report.hooks.status === 'off' ? 'turn on' : 'update'} alerts`,
      run: () => {
        installHooks(host, launcherFor(id), agent.finished, agent.alerts);
        return null;
      },
    });
  else if (!enabled && report.hooks.status !== 'off')
    list.push({
      label: `${name}: turn off alerts`,
      run: () => {
        uninstallHooks(host);
        return null;
      },
    });
  if (id === 'codex') {
    if (agent.mcp && (!report.mcp.registered || report.mcp.problem) && !mcpSkipped(agent))
      list.push({
        label:
          report.mcp.codexCache === 'recorded'
            ? 'Codex: repair the GreatPing MCP launcher'
            : 'Codex: add the GreatPing MCP tools',
        run: () => registerCodexMcp(currentLauncher()),
      });
    else if (!agent.mcp && report.mcp.registered)
      list.push({
        label: 'Codex: remove the GreatPing MCP tools',
        run: () =>
          unregisterCodexMcp()
            ? null
            : `Could not remove GreatPing's MCP entry from ${home(codexConfig())} safely; it is left as it was. Remove [mcp_servers.greatping] there by hand, or install the Codex CLI and run setup again.`,
      });
  }
  if (managedMcpHost(id)) {
    if (agent.mcp && (!report.mcp.registered || report.mcp.problem))
      list.push({
        label: `${name}: add the GreatPing MCP tools`,
        run: () => registerManagedMcp(id, launcherFor(id)),
      });
    // A greatping server the user added is theirs to remove.
    else if (!agent.mcp && report.mcp.registered && managedMcpOwned(id))
      list.push({
        label: `${name}: remove the GreatPing MCP tools`,
        run: () =>
          unregisterManagedMcp(id)
            ? null
            : `GreatPing's MCP entry in ${home(managedMcpPath(id))} changed; it is left as it was.`,
      });
  }
  const state = agent.skillState;
  if (content !== null && state !== null && keptAsIs(id, state) === null) {
    const where = home(skillDir(id));
    if (agent.skill && state !== 'current')
      list.push({
        label: `${name}: ${state === 'outdated' ? 'update' : 'install'} the skill in ${where}`,
        run: () => {
          installSkill(id, content);
          return null;
        },
      });
    // A current copy another agent installed in a home they share: this one
    // is recorded as using it too, so removing the other leaves it.
    else if (agent.skill && state === 'current' && !skillUserRecorded(id))
      list.push({
        label: `${name}: use the skill already in ${where}`,
        run: () => {
          recordSkillUser(id);
          return null;
        },
      });
    // The copy Codex and Gemini CLI share stays while the other one uses it.
    else if (
      !agent.skill &&
      state !== 'absent' &&
      // Only agents of this plan reading this same copy stop keeping it; a
      // profile under another home still counts by its record.
      !sharedSkillKept(id, [id, ...off.filter((other) => skillDir(other) === skillDir(id))])
    )
      list.push({
        label: `${name}: remove the skill from ${where}`,
        // Another agent of this plan may have removed the copy they shared.
        run: () =>
          pathMissing(skillDir(id)) || uninstallSkill(id) ? null : 'The skill was not removed.',
      });
    // Kept for another agent that installed it there: this one is no longer
    // one of its users, so the last of them to turn it off removes it.
    else if (!agent.skill && state !== 'absent' && skillUserRecorded(id) && hasOtherInstaller(id))
      list.push({
        label: `${name}: stop using the skill in ${where}`,
        run: () => {
          forgetSkillUser(id);
          return null;
        },
      });
  }
  return list;
}

/** "Questions, permissions · tools · skill" */
function describe(agent: Agent): string {
  const alerts = alertWords(agent.id, agent.alerts, agent.finished, agent.report.plugin.hostMajor);
  const parts = [alerts.length ? capitalized(alerts.join(', ')) : 'No alerts'];
  // A plugin brings its own tools and skill; its version says which.
  if (agent.kind !== 'direct') {
    const native = profileOf(agent.id)?.native;
    if (!native || native.bundledTools) parts.push('tools', 'skill');
  } else {
    // Tools that cannot be added are not shown as planned or present.
    if (agent.mcp) parts.push(mcpSkipped(agent) ? muted('MCP tools skipped') : 'MCP tools');
    const state = agent.skillState;
    if (agent.skill) parts.push(state === 'outdated' ? 'skill update' : 'skill');
    else if (state === 'managed') parts.push('skill via npx skills');
    else if (state === 'modified' || state === 'external') parts.push('skill kept as is');
  }
  return parts.join(muted(' · '));
}

type Mark = 'new' | 'change' | 'off' | 'same' | 'skip' | 'blocked';

// Terraform-style plan marks; the legend lists only the marks in use.
const MARKS: Record<Mark, [symbol: string, legend: string]> = {
  new: [color.green('+'), 'set up'],
  change: [color.yellow('~'), 'change'],
  off: [color.yellow('−'), 'turn off'],
  same: [muted('✔'), 'no change'],
  skip: [muted('○'), 'skipped'],
  blocked: [color.red('✖'), 'needs attention'],
};

function mark(agent: Agent, pending: number): Mark {
  if (!agent.selected) return 'skip';
  if (issue(agent)) return 'blocked';
  if (!pending) return 'same';
  const report = agent.report;
  if (agent.kind !== 'direct')
    return ['absent', 'unconfigured'].includes(report.plugin.status) ? 'new' : 'change';
  const fresh =
    report.hooks.status === 'off' &&
    !report.mcp.registered &&
    (agent.skillState === null || agent.skillState === 'absent');
  if (fresh) return 'new';
  const off =
    (agent.id === 'codex' ? !agent.finished : !agent.finished && !agent.alerts.length) &&
    !agent.mcp &&
    !agent.skill;
  return off ? 'off' : 'change';
}

/** The plan is navigable: every agent can be inspected, even in a short terminal. */
function reviewActions(plan: Plan, content: string | null) {
  const pending =
    plan.agents.reduce(
      (count, agent) => count + steps(agent, content, skillOff(plan.agents)).length,
      0,
    ) +
    Number(Boolean(plan.labels && plan.labels.current !== plan.labels.wanted)) +
    Number(plan.npx);
  const actions = [
    {
      value: pending ? 'apply' : 'done',
      label: pending ? `Apply ${pending} change${pending === 1 ? '' : 's'}` : 'Done',
      hint: pending ? 'Save the reviewed configuration' : 'Keep these settings',
    },
  ];
  for (const agent of plan.agents) {
    const key = mark(agent, steps(agent, content, skillOff(plan.agents)).length);
    actions.push({
      value: agent.id,
      label: `${MARKS[key][0]} ${agent.name} · ${!agent.selected ? 'keep current settings' : agent.blocked ? 'needs attention' : describe(agent)}`,
      hint: !agent.selected
        ? (traceHint(agent.report) ?? 'Keep the current configuration')
        : (issue(agent) ?? note(agent) ?? `${MARKS[key][1]} · Enter to customize`),
    });
  }
  actions.push({
    value: 'agents',
    label: 'Choose agents',
    hint: 'Leave unselected agents unchanged',
  });
  if (plan.labels)
    actions.push({
      value: 'projects',
      label: 'Project names',
      hint:
        plan.labels.wanted === 'folder'
          ? 'Show repository folder names in alerts'
          : 'Project names hidden',
    });
  if (plan.skills)
    actions.push({
      value: 'skills',
      label: 'Skill for other agents',
      hint: plan.npx
        ? 'Install the skill with npx skills'
        : 'Optional skill installation through npx skills',
    });
  actions.push({ value: 'cancel', label: 'Cancel', hint: 'Change nothing' });
  return { actions, pending };
}

async function chooseAgents(plan: Plan): Promise<boolean> {
  const selected = await pickSetup(
    plan.agents.map((agent) => ({
      id: agent.id,
      label: agent.name,
      // Only states worth reading: an agent ready to set up needs no hint.
      hint:
        traceHint(agent.report) ??
        agent.blocked ??
        (agent.kind === 'plugin'
          ? 'GreatPing plugin'
          : agent.report.plugin.status !== 'absent' || agent.report.hooks.status !== 'off'
            ? 'set up'
            : ''),
      selected: agent.selected,
    })),
    'Choose agents',
  );
  if (!selected) return false;
  for (const agent of plan.agents) agent.selected = selected.has(agent.id);
  return true;
}

function customizeItems(plan: Plan, scope: string): PickerItem[] {
  const items: PickerItem[] = [];
  for (const agent of plan.agents) {
    if (agent.id !== scope || !agent.selected || agent.blocked) continue;
    const { id, name } = agent;
    const add = (key: string, label: string, hint: string, selected: boolean) =>
      items.push({ id: `${id}:${key}`, label, hint, selected });
    const choices = agent.kind === 'direct' ? HOSTS[id].alerts : undefined;
    for (const alert of choices ?? [])
      add(
        alert,
        capitalized(ALERT_WORDS[alert]),
        ALERT_HINTS[alert](id === 'claude' ? 'Claude' : name),
        agent.alerts.includes(alert),
      );
    add(
      'finished',
      'Finished turns',
      `Alert when ${name} finishes a turn and waits for you.`,
      agent.finished,
    );
    if (agent.kind === 'direct' && mcpHost(id))
      add(
        'mcp',
        'MCP tools',
        `Let ${name} send a ping or ask a question through GreatPing.`,
        agent.mcp,
      );
    if (agent.kind === 'direct' && agent.skillState && keptAsIs(id, agent.skillState) === null)
      add(
        'skill',
        `Skill${agent.skillState === 'outdated' ? ' · update available' : ''}`,
        `Lets ${name} use GreatPing when you ask: “ping me when the deploy is done”. Installed in ${home(skillDir(id))}${sharedSkill(id) ? ', also read by other agents' : ''}.`,
        agent.skill,
      );
  }
  if (scope === 'projects' && plan.labels)
    items.push({
      id: 'projects:labels',
      label: 'Show project folder names',
      hint: 'Alerts name the git repository folder, e.g. "Codex · billing-api". Rename or hide a project with greatping project.',
      selected: plan.labels.wanted === 'folder',
    });
  if (scope === 'skills' && plan.skills)
    items.push({
      id: 'skills:npx',
      label: 'Install the skill with npx skills',
      hint: 'Downloads skills@1.7.0 from npm and opens its installer for any agent it supports.',
      selected: plan.npx,
    });
  return items;
}

function applyChoices(plan: Plan, selected: Set<string>, scope: string): void {
  for (const agent of plan.agents) {
    if (agent.id !== scope || !agent.selected || agent.blocked) continue;
    const has = (key: string) => selected.has(`${agent.id}:${key}`);
    const choices = agent.kind === 'direct' ? HOSTS[agent.id].alerts : undefined;
    if (choices) agent.alerts = choices.filter(has);
    agent.finished = has('finished');
    if (agent.kind === 'direct' && mcpHost(agent.id)) agent.mcp = has('mcp');
    if (
      agent.kind === 'direct' &&
      agent.skillState &&
      keptAsIs(agent.id, agent.skillState) === null
    )
      agent.skill = has('skill');
  }
  if (scope === 'projects' && plan.labels)
    plan.labels.wanted = selected.has('projects:labels') ? 'folder' : 'hidden';
  if (scope === 'skills') plan.npx = selected.has('skills:npx');
}

const cancelled = (afterLogin = false) => {
  if (!process.exitCode) {
    ui.info(
      afterLogin
        ? 'Agent setup skipped. This computer stays paired.'
        : 'Setup cancelled. Nothing changed.',
    );
    print();
  }
  return Number(process.exitCode ?? 0);
};

/** What to do after the changes, once per kind of action. */
function nextSteps(changed: Agent[], applied: Agent[], paired: boolean): string[] {
  const lines: string[] = [];
  const waiting = changed.filter(prepared);
  const restart = changed
    .filter(
      (agent) => agent.id !== 'cursor' && !waiting.includes(agent) && !nativeLaunchHint(agent.id),
    )
    .map((agent) => agent.name);
  if (restart.length) lines.push(`Restart ${listOf(restart)} to load the new settings.`);
  for (const agent of applied) {
    const launch = nativeLaunchHint(agent.id);
    if (launch)
      lines.push(
        changed.includes(agent) ? `Stop any running Web process first. ${launch}` : launch,
      );
  }
  // OpenCode 2 runs plugins in its background service, not in each window.
  if (changed.some((agent) => agent.id === 'opencode' && !waiting.includes(agent)))
    lines.push('With OpenCode 2, also run opencode service restart.');
  if (changed.some((agent) => agent.id === 'cursor'))
    lines.push(
      'Reload Cursor IDE, then check GreatPing in Customize; allow local plugins if asked.',
    );
  for (const agent of waiting)
    lines.push(
      `Install ${agent.name} (2.4.0 or later, or 1.18.34 or later in the 1.x line); it loads the GreatPing adapter when it starts.`,
    );
  if (changed.some((agent) => agent.id === 'codex' && agent.finished))
    lines.push(`In Codex, open ${command('/hooks')} and trust the GreatPing hooks if asked.`);
  if (changed.some((agent) => agent.id === 'gemini'))
    lines.push(
      'Gemini CLI runs hooks and MCP tools only in folders you trust; it asks when you open one.',
    );
  if (!paired) lines.push(`Pair this computer with your phone: ${command('greatping login')}`);
  return lines;
}

/** Each agent with the choices setup would apply; reads settings, changes nothing. */
export function detectAgents(
  ids: HostId[],
  options: FlowOptions,
  explicit = false,
): { agents: Agent[]; content: string | null } {
  let content: string | null = null;
  try {
    content = bundledSkill();
  } catch {}
  const agents = ids.flatMap((id) => {
    const report = inspectHost(id, true);
    if (!explicit && report.detection.level === 'none' && !report.configured) return [];
    const agent =
      nativeHost(id) || report.plugin.status !== 'absent'
        ? packagedAgent(report, options)
        : directAgent(report, options, content);
    if (explicit) agent.selected = true;
    return [agent];
  });
  return { agents, content };
}

export async function interactiveSetup(
  ids: HostId[],
  options: FlowOptions,
  selectAgents = true,
): Promise<number> {
  ui.heading('Set up your agents');
  const config = loadConfig();
  const paired = isPaired(config);
  let labels = paired ? cachedProjectLabels() : null;
  const { agents, content } = await withProgress(
    'Looking for agents',
    async (signal) => {
      // A settings preview may read the server but must not report, drain
      // project commands, advance a manifest or write local caches.
      if (paired) {
        try {
          const me = await api<MachineMeResponse>(config, 'GET', '/machine/me', {
            signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
            updateLocalSettings: false,
          });
          const mode = me.machine.projectLabels;
          if (mode === 'folder' || mode === 'hidden') labels = mode;
        } catch {
          /* Keep cached labels when the service is unavailable. */
        }
        signal.throwIfAborted();
      }
      return detectAgents(ids, options, !selectAgents);
    },
    { interrupted: 'Setup cancelled. Nothing changed.' },
  );
  if (!agents.length) {
    ui.info('No supported agent was found for this user.');
    ui.next(`Install one, then run ${command('greatping setup')} again.`);
    print();
    return 0;
  }
  const plan: Plan = {
    agents,
    labels: labels ? { current: labels, wanted: labels } : null,
    npx: false,
    skills: options.skill && content !== null,
  };

  if (selectAgents && !(await chooseAgents(plan))) return cancelled(options.afterLogin);
  for (;;) {
    const { actions, pending } = reviewActions(plan, content);
    const attention = plan.agents.some((agent) => issue(agent) || note(agent));
    const action = await menu(
      pending
        ? 'Review setup'
        : attention
          ? 'Review setup · Some agents need attention'
          : 'Review setup · No changes needed',
      actions,
    );
    if (action === null || action === 'cancel') return cancelled(options.afterLogin);
    if (action === 'done') {
      // Done confirms the reviewed choices: keep them, as Apply would.
      rememberPlan(plan.agents.filter((agent) => agent.selected && !issue(agent)));
      return attention ? 1 : 0;
    }
    if (action === 'apply') break;
    if (action === 'agents') {
      if (!(await chooseAgents(plan)) && process.exitCode) return cancelled(options.afterLogin);
      continue;
    }
    const agent = plan.agents.find((item) => item.id === action);
    if (agent && !agent.selected) {
      ui.info(`${agent.name} is left unchanged. Select it in Choose agents to configure it.`);
      continue;
    }
    if (agent?.blocked) {
      ui.warn(`${agent.name}: ${agent.blocked}`);
      continue;
    }
    // Explanations belong to the prompt, so they stay on its rail.
    const explanation =
      agent?.kind === 'plugin' || agent?.kind === 'adapter'
        ? agent.id === 'codex'
          ? 'Tools and skill come with the plugin. Codex reports finished turns and its question tool (Plan mode), not approvals.'
          : `Tools and skill come with the ${agent.kind}.`
        : null;
    const title = agent
      ? `${agent.name} settings`
      : action === 'projects'
        ? 'Project names'
        : 'Skill for other agents';
    const selected = await pickSetup(
      customizeItems(plan, action),
      explanation ? `${title}\n${muted(explanation)}` : title,
    );
    if (selected === null && process.exitCode) return cancelled(options.afterLogin);
    if (selected) applyChoices(plan, selected, action);
  }
  return applyPlan(plan, content);
}

/**
 * Applies a reviewed plan and reports each step, then one summary and the
 * next steps. Both the interactive and the scripted setup end here.
 */
async function applyPlan(plan: Plan, content: string | null): Promise<number> {
  let failed = false;
  const run = async (
    label: string,
    work: (signal: AbortSignal) => Promise<string | null> | string | null,
  ) => {
    let problem: string | null;
    try {
      problem = await withProgress(label, async (signal) => work(signal), {
        interrupted:
          'Setup interrupted. Some changes may already be applied; run greatping doctor.',
      });
    } catch (error) {
      if (error instanceof CommandInterrupted) throw error;
      problem = error instanceof Error ? error.message : String(error);
    }
    if (problem) {
      failed = true;
      ui.error(label, problem);
    } else ui.success(label);
    return !problem;
  };
  const changed: Agent[] = [];
  for (const agent of plan.agents) {
    let ok = true;
    const list = steps(agent, content, skillOff(plan.agents));
    for (const step of list) ok = (await run(step.label, () => step.run())) && ok;
    if (list.length && ok) changed.push(agent);
  }
  const applied = plan.agents.filter(
    (agent) =>
      agent.selected &&
      !issue(agent) &&
      (!steps(agent, content, skillOff(plan.agents)).length || changed.includes(agent)),
  );
  rememberPlan(applied);
  const wanted = plan.labels?.wanted;
  if (wanted && wanted !== plan.labels?.current)
    await run(
      `Projects: ${wanted === 'folder' ? 'show folder names' : 'hide names'} in alerts`,
      async (signal) => {
        await setProjectLabels(wanted, signal);
        return null;
      },
    );
  let code = 0;
  if (plan.npx) {
    print();
    code = await runSkillsInstaller();
    print();
  }
  await reportMachineWithProgress(loadConfig());

  print();
  const attention = reportLeftOut(plan.agents);
  if (failed || code)
    ui.error(
      'Some changes were not applied (see above).',
      `Fix the problem, then run ${command('greatping setup')} again; ${command('greatping doctor')} checks every agent.`,
    );
  else if (attention.length) ui.info('The other changes were saved.');
  else ui.success('Configuration saved.');
  const next = nextSteps(changed, applied, isPaired(loadConfig()));
  if (next.length) {
    print();
    for (const line of next) ui.next(line);
  }
  print();
  return failed || attention.length ? 1 : code || Number(process.exitCode ?? 0);
}

/** Saves the choices of applied or unchanged agents, so the next run keeps them. */
function rememberPlan(saved: Agent[]): void {
  rememberSelections(saved);
  rememberSkillChoices(
    new Map(
      saved
        .filter(
          (agent) => agent.skillState !== null && keptAsIs(agent.id, agent.skillState) === null,
        )
        .map((agent) => [agent.id, agent.skill]),
    ),
  );
}

/**
 * Says what was left out and why, once, where it is read. Returns the agents
 * that still need the user: a reported skip of an agent that is merely absent
 * does not count.
 */
function reportLeftOut(agents: Agent[]): Agent[] {
  for (const agent of agents)
    if (agent.skipped && issue(agent)) ui.info(`${agent.name} skipped: ${issue(agent)}`);
  const attention = agents.filter((agent) => !agent.skipped && (issue(agent) || note(agent)));
  for (const agent of attention) ui.warn(`${agent.name}: ${issue(agent) ?? note(agent)}`);
  return attention;
}

/** One row per agent: what the plan does, or why it cannot. */
function printPlan(plan: Plan, content: string | null, notes = true): void {
  const width = Math.max(...plan.agents.map((agent) => agent.name.length));
  for (const agent of plan.agents) {
    const pending = steps(agent, content, skillOff(plan.agents)).length;
    const key = mark(agent, pending);
    const problem = issue(agent);
    const left = note(agent);
    const detail = !agent.selected
      ? muted(traceHint(agent.report) ?? 'Keep the current configuration')
      : problem
        ? agent.skipped
          ? `${color.yellow(problem)} ${muted('(skipped)')}`
          : color.red(problem)
        : pending
          ? describe(agent)
          : `${describe(agent)} ${muted('(no change)')}`;
    ui.rows([
      [agent.name.padEnd(width), `${MARKS[key][0]} ${detail}`],
      ...(notes && left && !problem ? [['', color.yellow(left)] as [string, string]] : []),
    ]);
  }
}

/**
 * `greatping setup [agent] --yes` and its non-interactive preview: the same
 * plan the interactive setup shows, with the same choices kept. Every agent
 * is checked before anything is written. A problem that writing would make
 * worse (unreadable settings, edited adapter files, a conflicting plugin), or
 * any problem of an agent named on the command line, stops the whole plan.
 * An agent found but not installed or not supported is skipped.
 */
export async function scriptedSetup(
  ids: HostId[],
  options: FlowOptions & { yes: boolean },
  explicit: boolean,
): Promise<number> {
  ui.heading('Set up your agents');
  const { agents, content } = await withProgress(
    'Looking for agents',
    async () => detectAgents(ids, options, explicit),
    { interrupted: 'Setup cancelled. Nothing changed.' },
  );
  if (!agents.length) {
    ui.info('No supported agent was found for this user.');
    ui.next(`Install one, then run ${command('greatping setup')} again.`);
    print();
    return 0;
  }
  const plan: Plan = { agents, labels: null, npx: false, skills: false };
  const blocked = agents.filter((agent) => issue(agent));
  const fatal = blocked.filter((agent) => agent.unsafe || explicit);
  // Found but absent or unsupported: reported and skipped, not a failure.
  for (const agent of blocked) agent.skipped = !fatal.includes(agent);
  const pending = agents.filter((agent) => steps(agent, content, skillOff(plan.agents)).length);
  if (fatal.length) {
    printPlan(plan, content);
    print();
    const names = listOf(fatal.map((agent) => agent.name));
    const others = agents.filter((agent) => !blocked.includes(agent));
    ui.error(
      `${names} cannot be set up, so no settings were changed.`,
      others.length
        ? `Fix the problem above, or set up the other agents one at a time, e.g. ${command(`greatping setup ${others[0]?.id} --yes`)}.`
        : undefined,
    );
    print();
    return 1;
  }
  if (!pending.length) {
    printPlan(plan, content, false);
    print();
    // Choices given on the command line are confirmed by --yes and saved,
    // even when the files already match them.
    if (options.yes) rememberPlan(agents.filter((agent) => agent.selected && !issue(agent)));
    const left = reportLeftOut(agents);
    if (left.length)
      ui.warn(`Nothing else to change; ${listOf(left.map((a) => a.name))} needs attention.`);
    else ui.success('No changes needed.');
    // Kept choices can include "no alerts"; say how to change that.
    for (const agent of agents)
      if (
        agent.selected &&
        !issue(agent) &&
        !alertWords(agent.id, agent.alerts, agent.finished).length
      )
        ui.next(
          `${agent.name} alerts on nothing. To alert on finished turns: ${command(`greatping setup ${agent.id} --finished --yes`)}`,
        );
    print();
    return left.length ? 1 : 0;
  }
  // Another tool's settings change only with consent: a prompt or --yes.
  if (!options.yes) {
    printPlan(plan, content);
    print();
    throw new UsageError(
      null,
      'Add --yes to apply this plan. No settings were changed.',
      `In a terminal, ${command('greatping setup')} lets you review and choose instead.`,
    );
  }
  for (const agent of agents) {
    const trace = traceHint(agent.report);
    if (!agent.selected && trace) ui.info(`${agent.name} skipped: ${trace}`);
  }
  return applyPlan(plan, content);
}
