import assert from 'node:assert/strict';
import test from 'node:test';
import { attribute, RULES } from '../src/integrations/attribution.ts';

const none = { covers: () => false, reads: () => false };

test('an event with no marker stays with its handler, whatever the Agent SDK says', () => {
  for (const env of [{}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }, { OPENCLAW_SHELL: 'tui-local' }])
    assert.deepEqual(attribute('claude', { session_id: 's' }, none, env), { action: 'keep' });
});

test('known foreign hosts and drivers are dropped with their rule', () => {
  assert.deepEqual(attribute('claude', {}, none, { COPILOT_HOOK_DEPTH: '1' }), {
    action: 'drop',
    host: 'copilot',
    rule: 'foreign',
  });
  assert.deepEqual(attribute('claude', { cursor_version: '3.20.1' }, none, {}), {
    action: 'drop',
    host: 'cursor',
    rule: 'foreign',
  });
  assert.deepEqual(attribute('codex', {}, none, { OPENCLAW_SHELL: 'exec' }), {
    action: 'drop',
    host: 'openclaw',
    rule: 'driver',
  });
  assert.deepEqual(attribute('claude', {}, none, { HERMES_SESSION_PLATFORM: 'slack' }), {
    action: 'drop',
    host: 'hermes',
    rule: 'driver',
  });
  // A marker counts only for the handlers whose hooks that host runs.
  assert.deepEqual(attribute('gemini', {}, none, { COPILOT_HOOK_DEPTH: '1' }), {
    action: 'keep',
  });
});

test('a host whose profile reads the events moves there, or drops when its own hooks cover it', () => {
  const rules = [
    ...RULES,
    { host: 'devin', handlers: ['claude'], matches: (_env, input) => 'prompt_id' in input },
  ];
  const reads = (host, handler) => host === 'devin' && handler === 'claude';
  const event = { session_id: 's', prompt_id: 'p' };
  assert.deepEqual(attribute('claude', event, { covers: () => false, reads }, {}, rules), {
    action: 'move',
    host: 'devin',
  });
  assert.deepEqual(attribute('claude', event, { covers: () => true, reads }, {}, rules), {
    action: 'drop',
    host: 'devin',
    rule: 'covered',
  });
  assert.deepEqual(attribute('claude', event, none, {}, rules), {
    action: 'drop',
    host: 'devin',
    rule: 'foreign',
  });
});
