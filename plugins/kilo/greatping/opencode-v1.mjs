import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSettings } from './bridge.mjs';
import { events, prompts } from './native.mjs';

/** Sessions remembered per table; the server can live for weeks. */
const KNOWN_LIMIT = 4096;

// OpenCode 1.x's server plugin API forwards event data as `properties`.
export function opencodeV1(
  { directory, client },
  { host, reportErrors = false, userSkill = false },
) {
  const queue = events(host);
  const waiting = prompts(queue);
  const active = new Set();
  const errored = new Set();
  const parents = new Map();
  const generation = new Map();
  const pendingParents = new Map();
  const openSessions = new Map();
  let disposed = false;
  // The oldest entries go first, never a session that is working, has an open
  // prompt or is being looked up (a handler awaits it); a session forgotten
  // here is looked up again when it speaks.
  const live = (session) =>
    active.has(session) || openSessions.has(session) || pendingParents.has(session);
  function trim(table) {
    for (const old of table.keys()) {
      if (table.size <= KNOWN_LIMIT) break;
      if (!live(old)) table.delete(old);
    }
  }
  function remember(session, isChild) {
    parents.delete(session);
    parents.set(session, isChild);
    trim(parents);
  }
  async function findParent(session) {
    if (!pendingParents.has(session)) {
      const lookup = (async () => {
        let timer;
        try {
          const info = await Promise.race([
            client.session.get({ path: { id: session } }),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), 2000);
              timer.unref?.();
            }),
          ]);
          if (!disposed && info?.data && !parents.has(session))
            remember(session, Boolean(info.data.parentID));
        } catch {
          // Unknown sessions cannot report a root alert.
        } finally {
          clearTimeout(timer);
        }
      })();
      pendingParents.set(session, lookup);
      // Keep the barrier until the handlers already awaiting it have run.
      // A microtask cleanup could let a new event overtake those handlers.
      void lookup.then(() => {
        setImmediate(() => pendingParents.delete(session)).unref();
      });
    }
    await pendingParents.get(session);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    async config(config) {
      // Merge the effective config, never rewrite user JSON/JSONC or replace an
      // existing server. The skill documents the duplicate-registration case.
      let settings;
      try {
        settings = readSettings(host);
      } catch {
        return;
      }
      if (!settings) return;
      config.mcp ??= {};
      config.mcp.greatping ??= {
        type: 'local',
        command: [settings.launcher.command, ...settings.launcher.args, 'mcp'],
        enabled: true,
      };
      if (!userSkill) {
        config.skills ??= {};
        config.skills.paths = [...(config.skills.paths ?? []), join(here, 'skills')];
      }
    },
    async event({ event }) {
      const p = event.properties ?? {};
      if (event.type === 'session.created' || event.type === 'session.updated') {
        if (p.info?.id) remember(p.info.id, Boolean(p.info.parentID));
        return;
      }
      const session = p.sessionID ?? (event.type === 'session.deleted' ? p.info?.id : undefined);
      if (disposed || typeof session !== 'string') return;
      // Kilo reports subagent lifecycle too. Resolve the identity of resumed
      // sessions once; dispatch events awaiting the same lookup in arrival order.
      if (reportErrors) {
        if (pendingParents.has(session) || !parents.has(session)) await findParent(session);
        if (disposed || parents.get(session) !== false) return;
      }
      const base = { session_id: session, cwd: directory };
      const send = (name) => queue.send({ ...base, hook_event_name: name });
      switch (event.type) {
        case 'permission.asked':
        case 'question.asked':
          if (typeof p.id === 'string') {
            waiting.open({
              ...base,
              correlation: `${event.type}:${p.id}`,
              reason: event.type === 'permission.asked' ? 'permission' : 'question',
            });
            openSessions.set(session, base);
          }
          break;
        case 'permission.replied':
        case 'question.replied':
        case 'question.rejected':
          if (typeof p.requestID === 'string')
            waiting.close({
              ...base,
              correlation: `${event.type.startsWith('permission') ? 'permission' : 'question'}.asked:${p.requestID}`,
            });
          break;
        case 'session.status':
          if (p.status?.type === 'busy' || p.status?.type === 'retry') {
            if (!active.has(session)) {
              active.add(session);
              generation.set(session, (generation.get(session) ?? 0) + 1);
              trim(generation);
              errored.delete(session);
              send('Started');
            }
          }
          // `session.idle` also fires, so consume only one completion signal.
          break;
        case 'session.error':
          if (reportErrors && errored.has(session)) break;
          errored.add(session);
          trim(errored);
          waiting.end(session);
          openSessions.delete(session);
          // Kilo uses session.error for user interruption too, followed by
          // one or more idle events. Its offline/retry state isn't terminal.
          send(
            reportErrors &&
              typeof p.error?.name === 'string' &&
              p.error.name !== 'MessageAbortedError'
              ? 'Error'
              : 'SessionEnd',
          );
          break;
        case 'session.deleted':
          active.delete(session);
          generation.delete(session);
          parents.delete(session);
          errored.delete(session);
          waiting.end(session);
          openSessions.delete(session);
          send('SessionEnd');
          break;
        case 'session.idle': {
          const wasActive = active.delete(session);
          const alerted = waiting.end(session);
          openSessions.delete(session);
          if (!wasActive) {
            if (!disposed && alerted) send('SessionEnd');
            return;
          }
          const turn = generation.get(session);
          if (errored.delete(session)) {
            // Kilo already closed the prompts and reported Error/interrupt.
            if (!reportErrors) send('SessionEnd');
            return;
          }
          if (!parents.has(session)) await findParent(session);
          if (
            !disposed &&
            !active.has(session) &&
            !errored.has(session) &&
            generation.get(session) === turn
          ) {
            if (parents.get(session) === false) send('Finished');
            else if (alerted) send('SessionEnd');
          }
          break;
        }
      }
    },
    dispose: () => {
      disposed = true;
      // Close any session that still has an open prompt, leaving the last
      // finished/error alert in the inbox.
      for (const [session, base] of openSessions)
        if (waiting.end(session)) queue.send({ ...base, hook_event_name: 'SessionEnd' });
      openSessions.clear();
      waiting.clear();
      return queue.close();
    },
  };
}
