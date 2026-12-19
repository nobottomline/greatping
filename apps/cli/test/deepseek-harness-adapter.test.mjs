import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { apply, qualifiedVersion } from '../../../plugins/deepseek-harness/greatping/index.js';
import { lifecycle } from '../../../plugins/deepseek-harness/greatping/lifecycle.mjs';
import { PROMPT_DELAY_MS } from '../../../plugins/deepseek-harness/greatping/native.mjs';

const captured = JSON.parse(
  readFileSync(
    new URL('./fixtures/hosts/deepseek-harness/web-events.json', import.meta.url),
    'utf8',
  ),
);
const terminal = (type, kind) =>
  captured.find(
    (event) => event.type === type && (kind === undefined || event.data.reason.kind === kind),
  );
const start = terminal('turn/start');
const idle = terminal('agent/status');
const asked = captured.find(({ type }) => type === 'approval/asked');
const decided = captured.find(
  ({ type, data }) => type === 'approval/decided' && data.id === asked.data.id,
);
const withTurn = (event, turn) => ({ ...event, data: { ...event.data, turn } });

function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const output = [];
  let count = 1;
  const observer = lifecycle({ send: (input) => output.push(input), close() {} }, () => count);
  return {
    observer,
    output,
    setPending: (value) => {
      count = value;
    },
    record: (record, session = start.session) => observer.event(session, record),
    show: (card, tab = 'tab') => observer.view(start.session.id, tab, true, Date.now(), card),
    hide: (tab = 'tab') => observer.view(start.session.id, tab, false, Date.now()),
    advance: (ms = PROMPT_DELAY_MS) => t.mock.timers.tick(ms),
    names: () => output.map((event) => event.hook_event_name),
  };
}

test('only a completed watched turn that settles idle is finished', (t) => {
  const h = harness(t);
  const ok = terminal('turn/end', 'completed');
  const error = terminal('turn/end', 'error');
  h.show();
  h.record(start);
  h.record(start); // a duplicate start does not clear alerts twice
  h.record(withTurn(ok, start.data.turn));
  assert.deepEqual(h.names(), ['Started']);
  // A continuation starts before the first turn ever becomes idle.
  h.record(withTurn(start, start.data.turn + 1));
  h.record(withTurn(ok, start.data.turn + 1));
  h.observer.idle(idle.session);
  h.observer.idle(idle.session);
  assert.deepEqual(h.names(), ['Started', 'Started', 'Finished']);
  h.record(withTurn(start, start.data.turn + 2));
  h.record(withTurn(error, start.data.turn + 2));
  h.observer.idle(idle.session);
  assert.deepEqual(h.names(), ['Started', 'Started', 'Finished', 'Started', 'Error']);
});

test('an audit or a forwarded approval alone cannot open an alert', (t) => {
  const h = harness(t);
  h.show();
  h.record(start);
  h.record(asked);
  h.advance();
  h.setPending(0);
  h.show('card');
  h.advance();
  assert.deepEqual(h.names(), ['Started']);
  h.record(decided);
});

test('display, hold and exact resolution for decisions in the captured session', (t) => {
  const h = harness(t);
  h.show();
  h.record(start);
  for (const outcome of ['allowed-once', 'rejected', 'cancelled']) {
    const resolution = captured.find(
      (event) => event.type === 'approval/decided' && event.data.outcome === outcome,
    );
    const request = captured.find(
      (event) => event.type === 'approval/asked' && event.data.id === resolution.data.id,
    );
    h.record(request);
    h.show(outcome);
    h.advance(PROMPT_DELAY_MS - 1);
    assert.notEqual(h.names().at(-1), 'PromptOpen');
    h.advance(1);
    const open = h.output.at(-1);
    assert.deepEqual(open, {
      hook_event_name: 'PromptOpen',
      session_id: start.session.id,
      correlation: `permission:${request.data.id}`,
      reason: 'permission',
    });
    h.show('same card from another tab');
    h.advance();
    assert.equal(h.output.at(-1), open);
    h.record(resolution);
    assert.deepEqual(h.output.at(-1), {
      hook_event_name: 'PromptClose',
      session_id: start.session.id,
      correlation: open.correlation,
    });
  }
});

test('quick answers, ambiguous cards and sessions without a qualified view stay quiet', (t) => {
  const h = harness(t);
  h.record(start, { ...start.session, header: { origin: 'subagent' } });
  h.record(start, { ...start.session, id: 'untrusted-session-id' });
  assert.deepEqual(h.names(), []);
  h.record(start);
  h.record(asked);
  h.advance();
  assert.deepEqual(h.names(), []);
  h.setPending(2);
  h.show('ambiguous');
  h.advance();
  h.setPending(1);
  h.show('brief');
  h.record(decided);
  h.advance();
  assert.deepEqual(h.names(), ['Started']);
});

test('turn end closes the shown permission even without a decision audit', (t) => {
  const h = harness(t);
  h.show();
  h.record(start);
  h.record(asked);
  h.show('card');
  h.advance();
  h.record(withTurn(terminal('turn/end', 'aborted'), start.data.turn));
  assert.deepEqual(h.names(), ['Started', 'PromptOpen', 'PromptClose', 'SessionEnd']);
});

test('a renewed view does not let an old card identify a new approval', (t) => {
  const h = harness(t);
  h.show();
  h.record(start);
  const earlierCard = Date.now();
  h.advance(10);
  h.record(asked);
  h.observer.view(start.session.id, 'tab', true, Date.now(), 'earlier-card', earlierCard);
  h.advance();
  assert.deepEqual(h.names(), ['Started']);
});

test('an expired view cannot qualify future background turns', (t) => {
  const h = harness(t);
  h.show();
  h.advance(16000);
  h.record(start);
  h.record(withTurn(terminal('turn/end', 'completed'), start.data.turn));
  h.observer.idle(start.session);
  assert.deepEqual(h.names(), []);
});

test('revocation is per tab, and a late heartbeat cannot re-enable a hidden view', (t) => {
  const h = harness(t);
  h.show();
  h.show(undefined, 'another-tab');
  const beforeHide = Date.now();
  h.advance(1);
  h.hide();
  h.record(start);
  h.record(withTurn(terminal('turn/end', 'completed'), start.data.turn));
  h.observer.idle(start.session);
  assert.deepEqual(h.names(), ['Started', 'Finished']);
  h.hide('another-tab');
  h.observer.view(start.session.id, 'tab', true, beforeHide);
  h.record(withTurn(start, start.data.turn + 1));
  h.record(withTurn(terminal('turn/end', 'completed'), start.data.turn + 1));
  h.observer.idle(start.session);
  assert.deepEqual(h.names(), ['Started', 'Finished']);
});

test('the runtime guard fails open before accessing unsupported host services', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const effect = t.mock.fn();
  const applyProfile = (name, host) =>
    apply({
      profileContext: { name, installAnchor: '/not-a-dsh-install-anchor' },
      webStartup: { host: '127.0.0.1' },
      webServer: { host },
      on: effect,
      effect,
    });
  applyProfile('headless', '127.0.0.1');
  applyProfile('web', '192.0.2.1');
  assert.equal(warn.mock.callCount(), 0);
  applyProfile('web', '127.0.0.1');
  assert.match(
    warn.mock.calls[0].arguments[0],
    new RegExp(qualifiedVersion.replaceAll('.', '\\.')),
  );
  assert.equal(effect.mock.callCount(), 0);
});
