// OpenCode 2 server plugin (`Plugin.define({ id, setup })` without the import:
// the loader accepts the plain default object). One instance runs per
// location (directory and workspace) inside the host's server process: the
// shared background service, or the private server of `--standalone` runs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './bridge.mjs';
import { events, prompts } from './native.mjs';

const EVENTS = [
  'session.created',
  'session.archived',
  'session.unarchived',
  'session.deleted',
  'session.moved',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'permission.asked',
  'permission.replied',
  'form.created',
  'form.replied',
  'form.cancelled',
];
const LOOKUP_MS = 2000;
const RESUBSCRIBE_MS = 1000;
/** Sessions remembered per location; the service can live for weeks. */
const KNOWN_LIMIT = 4096;
const ANCESTORS_LIMIT = 64;

/** The bundled skill as OpenCode's own SKILL.md parser would read it. */
function bundledSkill(here) {
  const path = join(here, 'skills', 'greatping', 'SKILL.md');
  const text = readFileSync(path, 'utf8');
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!header) return null;
  const field = (key) =>
    new RegExp(`^${key}:[ \\t]*(.+)$`, 'm')
      .exec(header[1])?.[1]
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
  const name = field('name');
  if (!name) return null;
  const description = field('description');
  return {
    id: name,
    name,
    ...(description ? { description } : {}),
    path,
    content: text.slice(header[0].length),
  };
}

/** Tools and skill for this location; a user's own `greatping` entries win. */
async function contribute(ctx, here) {
  let settings;
  try {
    settings = readSettings('opencode');
  } catch {
    return;
  }
  if (!settings) return;
  const command = [settings.launcher.command, ...settings.launcher.args, 'mcp'];
  // A transform that throws disables the whole plugin, alerts included.
  try {
    await ctx.mcp.transform((editor) => {
      try {
        if (!editor.get('greatping')) editor.set('greatping', { type: 'local', command });
      } catch {
        /* Tools are optional; alerts keep working. */
      }
    });
  } catch {
    /* As above. */
  }
  let skill = null;
  try {
    skill = bundledSkill(here);
  } catch {
    /* A missing skill file leaves alerts and tools working. */
  }
  if (!skill) return;
  try {
    await ctx.skill.transform((editor) => {
      try {
        // Skills found on disk load later and replace one with the same id.
        if (!editor.get(skill.id)) editor.add(skill);
      } catch {
        /* As above. */
      }
    });
  } catch {
    /* As above. */
  }
}

export async function setup(ctx) {
  const here = dirname(fileURLToPath(import.meta.url));
  const location = ctx.location;
  const directory = location.directory;
  await contribute(ctx, here);

  const queue = events('opencode');
  const waiting = prompts(queue);
  const controller = new AbortController();
  /** Sessions seen so far: { own, parent, archived, fresh }. */
  const known = new Map();
  /** This location's sessions with an execution in progress. */
  const running = new Set();
  /**
   * OpenCode's reports, per session, of whether work it started in the
   * background (a subagent, media or code job; not a shell, which may serve
   * for hours) was still running as it went idle: `{ at, busy }` in order.
   * The hook runs inside an execution, before its end is published, while
   * events are read later: an execution's reports are those made before its
   * end event was created, and the last of them is its final word (one
   * execution can take in a job's report and go idle again).
   */
  const backgrounded = new Map();
  /** Takes an execution's reports; true when its final one saw work running. */
  const backgroundAt = (id, end) => {
    const reports = backgrounded.get(id) ?? [];
    const cut = typeof end === 'number' ? end : Number.POSITIVE_INFINITY;
    const own = reports.filter((report) => report.at <= cut);
    const later = reports.filter((report) => report.at > cut);
    if (later.length) backgrounded.set(id, later);
    else backgrounded.delete(id);
    return own.at(-1)?.busy === true;
  };
  try {
    await ctx.session.hook('experimental.idle', (event) => {
      try {
        const reports = backgrounded.get(event.sessionID) ?? [];
        reports.push({
          at: Date.now(),
          busy: event.background.some((work) => work.kind !== 'shell'),
        });
        // Bounded: a session's reports are taken by its next end.
        backgrounded.set(event.sessionID, reports.slice(-16));
      } catch {
        /* A failing hook would fail the execution. */
      }
    });
  } catch {
    /* Experimental; the adapter's own tracking stands in. */
  }

  // Events may reach every location's instance: each handles only the
  // sessions of its own location, so one event alerts once. OpenCode keeps a
  // location per spelling of a path, and so does this: another spelling of the
  // same folder is another location's.
  const local = (ref) =>
    ref?.directory === directory && (ref.workspaceID ?? null) === (location.workspaceID ?? null);

  function remember(id, entry) {
    known.delete(id);
    known.set(id, entry);
    if (known.size <= KNOWN_LIMIT) return entry;
    // Forget the oldest sessions that are neither working nor an ancestor of
    // one that is: a working subagent's root must stay findable.
    const kept = new Set();
    for (const working of running) {
      let current = working;
      for (let depth = 0; current && depth < ANCESTORS_LIMIT && !kept.has(current); depth++) {
        kept.add(current);
        current = known.get(current)?.parent;
      }
    }
    for (const old of known.keys()) {
      if (known.size <= KNOWN_LIMIT) break;
      if (!kept.has(old)) known.delete(old);
    }
    return entry;
  }

  // Sessions from before this instance started are looked up once; a failed
  // lookup is not cached, and an unknown session never alerts.
  async function describe(id) {
    const cached = known.get(id);
    if (cached) return cached;
    let timer;
    try {
      const info = await Promise.race([
        ctx.session.get({ sessionID: id }),
        new Promise((done) => {
          timer = setTimeout(done, LOOKUP_MS, null);
        }),
      ]);
      if (!info || typeof info !== 'object' || info.id !== id) return null;
      return remember(id, {
        own: local(info.location),
        parent: info.parentID ?? null,
        archived: Boolean(info.time?.archived),
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Learns a working session's ancestors, so its root can be found later. */
  async function ancestors(session) {
    let parent = session.parent;
    for (let depth = 0; parent && depth < ANCESTORS_LIMIT; depth++)
      parent = (await describe(parent))?.parent;
  }

  /**
   * Whether a descendant of `root` (a background subagent) is still working.
   * A working session whose ancestry is unknown counts: a finished alert waits
   * for the root's next success rather than arriving early.
   */
  function descendantRunning(root) {
    for (const id of running) {
      if (id === root) continue;
      let parent = known.get(id)?.parent;
      for (let depth = 0; depth < ANCESTORS_LIMIT; depth++) {
        if (parent === root) return true;
        if (!parent) break;
        const entry = known.get(parent);
        if (!entry) return true;
        parent = entry.parent;
      }
    }
    return false;
  }

  async function handle(event) {
    const data = event.data ?? {};
    switch (event.type) {
      case 'session.created': {
        if (typeof data.sessionID !== 'string') return;
        const parent = typeof data.parentID === 'string' ? data.parentID : null;
        let own;
        if (data.location) own = local(data.location);
        else if (parent) {
          const parentEntry = await describe(parent);
          if (!parentEntry || controller.signal.aborted) return;
          own = parentEntry.own;
        } else return;
        // A new session's first turn has nothing to clear.
        remember(data.sessionID, { own, parent, archived: false, fresh: true });
        return;
      }
      case 'session.moved': {
        // Both locations see the move; from now on the destination handles it.
        const entry = known.get(data.sessionID);
        if (entry && data.location) entry.own = local(data.location);
        return;
      }
      case 'session.archived':
      case 'session.unarchived': {
        if (typeof data.sessionID !== 'string') return;
        // Sessions from before a restart are looked up, archived state included.
        const entry = await describe(data.sessionID);
        if (!entry) return;
        entry.archived = event.type === 'session.archived';
        // An archived session alerts nothing more: prompts still within their
        // delay are dropped and its open alerts, a finished one included, close.
        if (entry.own && entry.archived) {
          const alerted = waiting.end(data.sessionID);
          // A session archived as it is created (`opencode run --archived`)
          // has nothing to close.
          if (alerted || !entry.fresh)
            queue.send({
              session_id: data.sessionID,
              cwd: directory,
              hook_event_name: 'SessionEnd',
            });
        }
        return;
      }
    }
    const id = event.type === 'form.created' ? data.form?.sessionID : data.sessionID;
    if (typeof id !== 'string') return;
    if (event.type === 'session.deleted') {
      // A deleted session can no longer be looked up: its own event says
      // where it was. Closing a thread twice is harmless.
      const entry = known.get(id);
      known.delete(id);
      running.delete(id);
      backgrounded.delete(id);
      const alerted = waiting.end(id);
      const own = entry ? entry.own : !event.location || local(event.location);
      if (own && (alerted || !entry || entry.parent === null))
        queue.send({ session_id: id, cwd: directory, hook_event_name: 'SessionEnd' });
      return;
    }
    const session = await describe(id);
    if (!session) return;
    // Work is followed wherever it runs: a root moved to this location still
    // waits for subagents left working in another one.
    if (event.type === 'session.execution.started') {
      running.add(id);
      if (session.parent !== null) await ancestors(session);
    } else if (event.type.startsWith('session.execution.')) running.delete(id);
    if (!session.own) return;
    const root = session.parent === null;
    const base = { session_id: id, cwd: directory };
    const send = (name) => queue.send({ ...base, hook_event_name: name });
    switch (event.type) {
      case 'permission.asked':
        // Archived sessions are scripted runs (`opencode run --archived`).
        if (!session.archived && typeof data.id === 'string')
          waiting.open({ ...base, correlation: `permission:${data.id}`, reason: 'permission' });
        return;
      case 'permission.replied':
        if (typeof data.requestID === 'string')
          waiting.close({ ...base, correlation: `permission:${data.requestID}` });
        return;
      case 'form.created': {
        const form = data.form;
        if (session.archived || typeof form?.id !== 'string') return;
        // The question tool's forms ask the user something; any other form
        // in a session (a web search provider choice, a client's form) waits
        // for input. Nothing from the form leaves the computer.
        const reason = form.metadata?.kind === 'question' ? 'question' : 'input';
        waiting.open({ ...base, correlation: `form:${form.id}`, reason });
        return;
      }
      case 'form.replied':
      case 'form.cancelled':
        if (typeof data.id === 'string') waiting.close({ ...base, correlation: `form:${data.id}` });
        return;
      case 'session.execution.started':
        if (root && !session.archived && !session.fresh) send('Started');
        session.fresh = false;
        return;
      case 'session.execution.succeeded': {
        const alerted = waiting.end(id);
        // A root that went idle while its background work runs is woken by
        // its reports and finishes again later; that one alerts. OpenCode's
        // account (from the idle hook, which runs before this event) lists
        // background jobs; descendants prompted on their own are only in the
        // adapter's tracking. Either one holds the alert.
        const background = backgroundAt(id, event.created) || descendantRunning(id);
        if (root && !session.archived && !background) send('Finished');
        else if (alerted) send('SessionEnd');
        return;
      }
      case 'session.execution.failed':
      case 'session.execution.interrupted': {
        // An interrupted execution leaves its permission requests without a
        // reply event: ending the session thread closes them.
        backgroundAt(id, event.created);
        const alerted = waiting.end(id);
        if (root || alerted) send('SessionEnd');
        return;
      }
    }
  }

  // Each event is handled before the next, so a prompt's close never
  // overtakes its opening. A new subscription receives no history.
  (async () => {
    while (!controller.signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({
          types: EVENTS,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted) break;
          try {
            await handle(event);
          } catch {
            /* Alerts fail open; the host is never affected. */
          }
        }
      } catch {
        /* Resubscribe below. */
      }
      // Events missed meanwhile cannot be replayed: start over rather than
      // act on what may have changed (a reply, an archive, a move, an end).
      // Prompts asked before the gap no longer alert; those that already
      // alerted stay known, so their session's next end closes them.
      running.clear();
      known.clear();
      backgrounded.clear();
      waiting.cancelPending();
      if (controller.signal.aborted) break;
      await new Promise((done) => {
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          done();
        }, RESUBSCRIBE_MS);
        const onAbort = () => {
          clearTimeout(timer);
          done();
        };
        timer.unref?.();
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  })();

  return async () => {
    controller.abort();
    waiting.clear();
    await queue.close();
  };
}
