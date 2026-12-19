import { existsSync, statSync } from 'node:fs';
import type { HostIntegration } from '@greatping/protocol';
import { alertHostOf } from './alert-hosts';
import { hostCoverage } from './coverage';
import type { Detection } from './detection';
import { HOSTS, type HooksState, type HostHooks, inspectHooks } from './host-hooks';
import { HOST_IDS } from './host-ids';
import { profileOf } from './hosts';
import { inspectMcp, type McpState } from './mcp';
import { installersOf, type OwnedAsset, ownedAssets } from './ownership';
import { inspectPlugin, type PluginState } from './plugins';
import { skillDir, skillInstalled } from './skill';
import { type AlertAttempt, type HostId, lastAlert, lastHookAt } from './state';

export { HOST_IDS };

export interface HostReport {
  host: HostHooks;
  detection: Detection;
  directHooks: boolean;
  configured: boolean;
  recorded: boolean;
  hooks: HooksState;
  mcp: McpState;
  skill: boolean;
  lastHookAt: number | null;
  lastAlert: AlertAttempt | null;
  plugin: PluginState;
  conflicts: string[];
}

export function sharedSkill(id: HostId): boolean {
  const path = skillDir(id);
  return HOST_IDS.some(
    (other) =>
      other !== id &&
      !(profileOf(other)?.native && !profileOf(other)?.skillDir) &&
      skillDir(other) === path,
  );
}

function recordedFor(id: HostId): OwnedAsset[] {
  try {
    return ownedAssets().filter(
      (asset) => asset.kind !== 'backup' && installersOf(asset).includes(id),
    );
  } catch {
    // An unreadable journal cannot attribute an asset to a host.
    return [];
  }
}

export function inspectHost(id: HostId, native = false): HostReport {
  const host = HOSTS[id];
  const hooks = inspectHooks(host);
  const mcp = inspectMcp(id);
  const plugin = inspectPlugin(id, native);
  const assets = recordedFor(id);
  const skillPath = skillDir(id);
  let skillDirectory = false;
  if (assets.some((asset) => asset.kind === 'skill' && asset.path === skillPath)) {
    try {
      skillDirectory = statSync(skillPath).isDirectory();
    } catch {}
  }
  // A skill directory another host reads too (Codex and Gemini CLI share
  // ~/.agents/skills) belongs to a host only when the journal names it. A
  // host's own directory needs no record: `npx skills`, an older CLI or a
  // person may have put the skill there.
  const shared = sharedSkill(id);
  const skill = (!shared || skillDirectory) && skillInstalled(id);
  // Unreadable foreign settings or an unowned file at the expected path
  // prevent setup but do not prove that GreatPing was ever configured.
  const directHooks =
    hooks.status !== 'off' &&
    (hooks.invocation !== null ||
      assets.some((asset) => asset.kind === 'hooks' && asset.path === host.settingsPath()));
  return {
    host,
    detection: host.detect(),
    directHooks,
    configured:
      directHooks || mcp.registered || skill || (!shared && skillDirectory) || plugin.present,
    recorded: assets.some((asset) => existsSync(asset.path)),
    hooks,
    mcp,
    skill,
    plugin,
    conflicts: !plugin.present
      ? []
      : [
          ...(directHooks ? ['direct CLI hooks (plugin hooks stand by)'] : []),
          ...(mcp.registered ? ['separate GreatPing MCP registration'] : []),
          ...(skillInstalled(id) && !profileOf(id)?.native?.userSkill
            ? ['separate GreatPing skill']
            : []),
        ],
    lastHookAt: lastHookAt(id),
    lastAlert: lastAlert(id),
  };
}

/** Local diagnostics also show installed hosts not set up for GreatPing. */
export function relevant(report: HostReport): boolean {
  return report.detection.level === 'installed' || report.configured;
}

export function toHostIntegration(report: HostReport): HostIntegration {
  const { host, plugin, mcp } = report;
  const direct = report.hooks;
  // Claude and Codex's packaged hooks stand by while direct hooks exist.
  const packaged = plugin.present && !report.directHooks;
  const disabled = packaged ? plugin.status === 'disabled' : Boolean(direct.disabled);
  const ready = plugin.status === 'ready';
  const broken = disabled || (packaged ? !ready : report.directHooks && direct.status === 'broken');
  const coverage = hostCoverage(
    host.id,
    (event) => {
      if (broken) return undefined;
      if (!packaged) return direct.signals?.[event];
      return !plugin.events || plugin.events.includes(event) ? plugin : undefined;
    },
    plugin.hostMajor,
  );
  const hooks = broken ? 'broken' : Object.values(coverage).includes('on') ? 'ok' : 'off';
  const native = profileOf(host.id)?.native;
  const tools = !native || native.bundledTools;
  const mcpState = mcp.registered
    ? mcp.problem
      ? 'broken'
      : 'ok'
    : tools && ready
      ? 'ok'
      : tools && plugin.present && plugin.status !== 'disabled'
        ? 'broken'
        : 'off';
  return {
    id: alertHostOf(host.id),
    // Only what alerts on its own: MCP tools or a skill alone connect nothing.
    integration: host.native
      ? plugin.present
        ? 'adapter'
        : undefined
      : packaged || (host.plugin && report.directHooks)
        ? 'plugin'
        : report.directHooks
          ? 'hooks'
          : undefined,
    hooks,
    coverage,
    finished: coverage.finished === 'on',
    mcp: mcpState === 'ok',
    mcpState,
    disabled,
    skill: report.skill || Boolean(tools && ready),
    lastHookAt: report.lastHookAt,
    lastAlert: report.lastAlert,
    // Set up, but the host's command or app is gone or never was here.
    installed: report.detection.level === 'installed',
  };
}

/** Every host inspected once; the views below take it to share the work. */
export function inspectHosts(native = false): HostReport[] {
  return HOST_IDS.map((id) => inspectHost(id, native));
}

/** Local detail; package paths and host configuration never enter device reports. */
export function pluginDiagnostics(native = false, reports = inspectHosts(native)) {
  return reports.filter(relevant).map((report) => {
    const {
      path: _path,
      present: _present,
      events: _events,
      hostMajor: _hostMajor,
      ...plugin
    } = report.plugin;
    return {
      id: report.host.id,
      ...plugin,
      conflicts: report.conflicts,
      hookTrust: 'host-managed' as const,
      lastAlert: report.lastAlert,
    };
  });
}

/** Keep unconfigured installations separate for devices using the old host list. */
export function integrationDescription(native = false, reports = inspectHosts(native)) {
  return {
    hosts: reports.filter((report) => report.configured).map(toHostIntegration),
    availableHosts: reports
      .filter((report) => report.detection.level === 'installed' && !report.configured)
      .map((report) => alertHostOf(report.host.id)),
  };
}

export function hostIntegrations(
  native = false,
  reports = inspectHosts(native),
): HostIntegration[] {
  return integrationDescription(native, reports).hosts;
}

/** The older flat list, kept for apps that predate per-host detail. */
export function legacyIntegrations(hosts: HostIntegration[]): string[] {
  return hosts.filter((host) => host.hooks !== 'off' || host.mcp).map((host) => host.id);
}
