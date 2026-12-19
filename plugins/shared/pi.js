import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { Type } from '@earendil-works/pi-ai';
import { childEnvironment, readSettings, settingsPath } from './bridge.mjs';
import { events, mcp, prompts } from './native.mjs';

// Pi has no built-in approvals or questions: extensions ask the user through
// `ctx.ui`, and Pi reports each blocking dialog by its kind. A confirmation is
// an approval; a choice or text asks something. Custom dialogs only say that
// they wait. Nothing from the dialog (its title included) leaves the computer.
const REASONS = {
  confirm: 'permission',
  select: 'question',
  input: 'question',
  editor: 'question',
};

// A Pi started by a Pi agent (a subagent extension's `pi -p`, a run from the
// bash tool) inherits its parent's process id here, and the parent alerts for
// that work while it runs. A Pi started later from something the agent left
// running (a tmux server) is on its own once that parent is gone. The first
// load in a process decides: Pi reloads extensions on /new and /resume.
const PARENT = 'GREATPING_PI_PARENT';
const NESTED = Symbol.for('greatping.pi.nested');
// Sessions that ran a turn in this process, so an alert of theirs may be open:
// kept across /reload, which loads the extension afresh for the same session.
const USED = Symbol.for('greatping.pi.used');
const TOOLS = Symbol.for('greatping.pi.tools');

function toolsCachePath() {
  return join(dirname(settingsPath('pi')), 'pi.tools.json');
}

const VERSION_PROBE_MS = 3000;
const JS_ENTRYPOINT = /\.(?:c|m)?js$/i;

function resolveScript(path) {
  if (!isAbsolute(path)) return null;
  try {
    const real = realpathSync(path);
    return JS_ENTRYPOINT.test(real) ? real : null;
  } catch {
    return null;
  }
}

function launcherStamp(settings) {
  const stamp = (part) => {
    if (!isAbsolute(part)) return part;
    try {
      const real = realpathSync(part);
      const info = statSync(real);
      return `${real}@${info.mtimeMs}:${info.size}`;
    } catch {
      return part;
    }
  };
  return JSON.stringify({
    command: stamp(settings.launcher.command),
    args: settings.launcher.args.map(stamp),
  });
}

function cliVersion(launcher) {
  try {
    const result = spawnSync(launcher.command, [...launcher.args, '--version'], {
      encoding: 'utf8',
      timeout: VERSION_PROBE_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnvironment(launcher),
      windowsHide: true,
    });
    if (result.status !== 0) return null;
    const version = result.stdout?.trim();
    return version ? version : null;
  } catch {
    return null;
  }
}

/**
 * Cache key for `pi.tools.json`. Direct JS launchers (`node /path/dist/index.js`
 * or symlinks to it) change `realpath`/`mtime`/`size` on every upgrade with zero
 * subprocesses. Opaque shims (e.g. Volta's stable binary shim) can upgrade the
 * CLI behind an unchanged file, so they include the CLI's fast `--version`
 * output (and skip the disk cache if `--version` cannot be read).
 */
function launcherIdentity(settings) {
  const base = launcherStamp(settings);
  const directJs =
    resolveScript(settings.launcher.args[0] ?? '') !== null ||
    (settings.launcher.args.length === 0 && resolveScript(settings.launcher.command) !== null);
  if (directJs) return { memKey: base, diskKey: base };
  const mem = globalThis[TOOLS];
  if (mem?.memKey === base && validTools(mem.tools)) return { memKey: base, diskKey: mem.diskKey };
  const version = cliVersion(settings.launcher);
  return { memKey: base, diskKey: version ? `${base}#v=${version}` : null };
}

function validTools(tools) {
  return (
    Array.isArray(tools) &&
    tools.every(
      (tool) =>
        tool &&
        typeof tool === 'object' &&
        !Array.isArray(tool) &&
        typeof tool.name === 'string' &&
        tool.name.length > 0 &&
        (tool.description === undefined || typeof tool.description === 'string') &&
        tool.inputSchema &&
        typeof tool.inputSchema === 'object' &&
        !Array.isArray(tool.inputSchema),
    )
  );
}

function readCachedTools(identity) {
  const mem = globalThis[TOOLS];
  if (mem?.memKey === identity.memKey && validTools(mem.tools)) return mem.tools;
  if (!identity.diskKey) return null;
  try {
    const stored = JSON.parse(readFileSync(toolsCachePath(), 'utf8'));
    if (stored?.version === 2 && stored.key === identity.diskKey && validTools(stored.tools)) {
      globalThis[TOOLS] = {
        memKey: identity.memKey,
        diskKey: identity.diskKey,
        tools: stored.tools,
      };
      return stored.tools;
    }
  } catch {
    /* Missing or corrupt cache; query the CLI below. */
  }
  return null;
}

function writeCachedTools(identity, tools) {
  globalThis[TOOLS] = { memKey: identity.memKey, diskKey: identity.diskKey, tools };
  if (!identity.diskKey) return;
  const file = toolsCachePath();
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ version: 2, key: identity.diskKey, tools }), {
      mode: 0o600,
    });
    renameSync(temporary, file);
  } catch {
    /* Read-only config dir or transient FS error; tools still registered in memory. */
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* Best-effort cleanup never blocks loading the extension. */
    }
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export default async function GreatPing(pi) {
  const parent = Number(process.env[PARENT]);
  globalThis[NESTED] ??=
    Number.isInteger(parent) && parent > 0 && parent !== process.pid && alive(parent);
  globalThis[USED] ??= new Set();
  const nested = globalThis[NESTED];
  const used = globalThis[USED];
  process.env[PARENT] = String(process.pid);
  const queue = nested ? { send() {}, async close() {} } : events('pi');
  const waiting = prompts(queue);
  // Dialogs may overlap (one asks while another waits): each is closed in turn, newest first.
  const dialogs = [];
  let failed = true;
  let running = false;
  const base = (ctx) => ({ session_id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
  const send = (ctx, name) => {
    if (!nested) queue.send({ ...base(ctx), hook_event_name: name });
  };
  pi.on('agent_start', (_event, ctx) => {
    failed = true;
    running = true;
    used.add(ctx.sessionManager.getSessionId());
    send(ctx, 'Started');
  });
  pi.on('message_end', (event) => {
    if (event.message.role === 'assistant')
      // Only a terminal successful response counts as completion. Aborting
      // before a response or between tool calls must not look like success.
      failed = event.message.stopReason !== 'stop';
  });
  // After retries, compaction and queued continuations: the response is done.
  pi.on('agent_settled', (event, ctx) => {
    running = false;
    // Pi 1.1+ reports an abort here; a provider error still settles unaborted.
    if (event?.aborted) failed = true;
    if (dialogs.length === 0) send(ctx, failed ? 'SessionEnd' : 'Finished');
  });
  pi.on('ui_prompt_start', (event, ctx) => {
    if (nested) return;
    const correlation = `ui:${randomUUID()}`;
    dialogs.push(correlation);
    waiting.open({
      ...base(ctx),
      correlation,
      reason: Object.hasOwn(REASONS, event?.kind) ? REASONS[event.kind] : 'input',
    });
  });
  pi.on('ui_prompt_end', (_event, ctx) => {
    const correlation = dialogs.pop();
    if (correlation) waiting.close({ ...base(ctx), correlation });
  });
  // Leaving this session for another (/new, /resume, /fork) ends its thread,
  // a finished alert included. Quitting (as `pi -p` does after its turn) is an
  // exit: the CLI keeps a finished alert unless the user is at the computer.
  // A reload keeps the session.
  pi.on('session_shutdown', async (event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const alerted = waiting.end(id);
    if (event?.reason !== 'reload') {
      if (used.has(id) || running || dialogs.length > 0 || alerted)
        send(ctx, event?.reason === 'quit' ? 'SessionExit' : 'SessionEnd');
      used.delete(id);
    }
    dialogs.length = 0;
    await queue.close();
  });
  // Use the runtime's actual MCP schemas rather than maintain a second set.
  // An unconfigured extension still loads safely; setup takes effect on reload.
  try {
    const settings = readSettings('pi');
    if (settings) {
      const key = launcherIdentity(settings);
      let tools = readCachedTools(key);
      if (!tools) {
        const listed = await mcp('pi', 'tools/list', {});
        if (validTools(listed?.tools)) {
          tools = listed.tools;
          writeCachedTools(key, tools);
        }
      }
      for (const tool of tools ?? [])
        pi.registerTool({
          name: `greatping_${tool.name}`,
          label: `GreatPing ${tool.name}`,
          description: tool.description,
          parameters: Type.Unsafe(tool.inputSchema),
          async execute(_id, args, signal, _update, ctx) {
            const result = await mcp(
              'pi',
              'tools/call',
              { name: tool.name, arguments: args },
              { signal, cwd: ctx.cwd },
            );
            if (result.isError)
              throw new Error(
                result.content
                  .filter((item) => item.type === 'text')
                  .map((item) => item.text)
                  .join('\n') || 'GreatPing operation failed.',
              );
            return {
              content: result.content,
              details: result.structuredContent ?? {},
            };
          },
        });
    }
  } catch {
    /* Pairing and repair remain explicit CLI operations. */
  }
}
