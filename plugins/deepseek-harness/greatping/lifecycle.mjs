// Live DSH event observer. All data passed to the queue is constructed here.
import { prompts } from './native.mjs';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const approvalId = new RegExp(`^${uuid}$`);
// The stock Web controller generates these IDs, including blank sessions.
// Do not forward caller-chosen IDs from the SDK or imported sessions.
const webSessionId = new RegExp(`^session-${uuid}$`);
const VIEW_LEASE_MS = 15000;
const LIMIT = 512;
const TAB_LIMIT = 16;

const isRoot = (session) =>
  webSessionId.test(session?.id) &&
  session.header &&
  session.header.origin === undefined &&
  !session.header.delegationDepth;

export function lifecycle(queue, pending, { now = Date.now, delay } = {}) {
  const waiting = prompts(queue, delay);
  const views = new Map();
  const turns = new Map();
  const watched = (id) => {
    const tabs = views.get(id);
    const time = now();
    return tabs && [...tabs.values()].some((tab) => tab.visible && time - tab.at < VIEW_LEASE_MS);
  };
  const send = (session_id, hook_event_name) => queue.send({ session_id, hook_event_name });
  const starts = (id, turn) => {
    if (turn.watched) return;
    turn.watched = true;
    send(id, 'Started');
  };
  const close = (id, turn) => {
    if (!turn.shown) return;
    waiting.close({ session_id: id, correlation: `permission:${turn.shown}` });
    turn.shown = undefined;
  };
  return {
    view(id, tab, visible, seenAt, card, cardAt = seenAt) {
      const time = now();
      if (!webSessionId.test(id) || time - seenAt >= VIEW_LEASE_MS || seenAt > time) return;
      const tabs = views.get(id) ?? new Map();
      const previous = tabs.get(tab);
      // Keep a short-lived revocation so a delayed earlier request cannot
      // make a hidden tab look visible again. Revoke wins in the same ms.
      if (previous && (seenAt < previous.at || (seenAt === previous.at && !previous.visible)))
        return;
      tabs.delete(tab);
      tabs.set(tab, { visible, at: seenAt });
      if (tabs.size > TAB_LIMIT) tabs.delete(tabs.keys().next().value);
      views.delete(id);
      views.set(id, tabs);
      if (views.size > LIMIT) views.delete(views.keys().next().value);
      if (!visible) return;
      const turn = turns.get(id);
      if (!turn || turn.ended) return;
      starts(id, turn);
      // Exactly one audit request and one forwarded Web request. The audit
      // fires before policy; alone it cannot prove that a card was rendered.
      if (!card || turn.shown || turn.ambiguous || turn.asks.size !== 1 || pending(id) !== 1)
        return;
      const [[ask, askedAt]] = turn.asks;
      const cardKey = `${tab}:${card}`;
      if (
        cardAt < askedAt ||
        cardAt > seenAt ||
        turn.presented.size >= LIMIT ||
        turn.presented.has(cardKey)
      )
        return;
      turn.presented.add(cardKey);
      turn.shown = ask;
      waiting.open({ session_id: id, reason: 'permission', correlation: `permission:${ask}` });
    },
    event(session, event) {
      if (!isRoot(session)) return;
      const id = session.id;
      if (event.type === 'turn/start') {
        const previous = turns.get(id);
        if (previous?.number === event.data.turn) return;
        if (previous) close(id, previous);
        if (turns.size >= LIMIT && !turns.has(id)) return;
        const turn = {
          number: event.data.turn,
          watched: false,
          asks: new Map(),
          presented: new Set(),
        };
        turns.set(id, turn);
        if (watched(id)) starts(id, turn);
        return;
      }
      const turn = turns.get(id);
      if (!turn || turn.ended) return;
      if (event.type === 'approval/asked') {
        if (!turn.ambiguous && approvalId.test(event.data.id)) {
          if (turn.asks.size < 16) turn.asks.set(event.data.id, now());
          else turn.ambiguous = true;
        }
      } else if (event.type === 'approval/decided') {
        turn.asks.delete(event.data.id);
        if (event.data.id === turn.shown) close(id, turn);
      } else if (event.type === 'turn/end' && event.data.turn === turn.number) {
        close(id, turn);
        if (!turn.watched) {
          turns.delete(id);
          return;
        }
        switch (event.data.reason.kind) {
          case 'completed':
            // turn/end also fires between two automatically queued turns.
            turn.ended = true;
            break;
          case 'error':
            turns.delete(id);
            send(id, 'Error');
            break;
          default:
            turns.delete(id);
            send(id, 'SessionEnd');
        }
      }
    },
    idle(session) {
      if (!isRoot(session) || !turns.get(session.id)?.ended) return;
      turns.delete(session.id);
      send(session.id, 'Finished');
    },
    dispose(session) {
      if (!isRoot(session)) return;
      const id = session.id;
      const turn = turns.get(id);
      if (turn) close(id, turn);
      turns.delete(id);
      views.delete(id);
    },
    shutdown() {
      for (const [id, turn] of turns) close(id, turn);
      turns.clear();
      views.clear();
      waiting.clear();
      return queue.close();
    },
  };
}
