import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { qoderSteps } from '../src/integrations/hosts/qoder.ts';

const event = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/qoder/${name}.json`, import.meta.url)));
const steps = (name, finished = true) => qoderSteps(event(name), { finished });
const ended = { op: 'resolve-session' };

test('Qoder opens only a shown permission or question and closes by the matching call', () => {
  assert.deepEqual(steps('11-permission-Notification'), [
    { op: 'notify', correlation: '["call","call_fixture1"]', reason: 'permission' },
  ]);
  assert.deepEqual(steps('20-question-Notification'), [
    { op: 'notify', correlation: '["call","call_fixture2"]', reason: 'question' },
  ]);
  for (const name of [
    '13-permission-approved-PostToolUse',
    '14-permission-failed-PostToolUseFailure',
  ])
    assert.deepEqual(steps(name), [{ op: 'resolve', correlation: '["call","call_fixture1"]' }]);
  const classified = event('15-auto-mode-denied-PermissionDenied');
  assert.deepEqual(qoderSteps(classified, { finished: true }), [
    { op: 'resolve', correlation: JSON.stringify(['call', classified.tool_use_id]) },
  ]);
  assert.deepEqual(steps('22-question-answered-PostToolUse'), [
    { op: 'resolve', correlation: '["call","call_fixture2"]' },
  ]);
  for (const name of [
    '10-permission-PreToolUse',
    '12-permission-PermissionRequest',
    '21-question-PermissionRequest',
    '43-finished-Notification-idle',
  ])
    assert.deepEqual(steps(name), [], name);
});

test('Qoder input closes on the result and uses the optional id when present', () => {
  const dialog = event('30-elicitation-Notification');
  const result = event('32-elicitation-ElicitationResult');
  // The source examples include the optional placeholder in the notification
  // but omit it in the result. The bundle copies the same id to both.
  const id = dialog.details.elicitationId;
  for (const optionalId of [id, undefined]) {
    dialog.details.elicitationId = optionalId;
    result.elicitation_id = optionalId;
    const correlation = JSON.stringify(['elicitation', '<server>', 'form', optionalId ?? null]);
    assert.deepEqual(qoderSteps(dialog, { finished: true }), [
      { op: 'notify', correlation, reason: 'input' },
    ]);
    for (const action of ['accept', 'decline', 'cancel'])
      assert.deepEqual(qoderSteps({ ...result, action }, { finished: true }), [
        { op: 'resolve', correlation },
      ]);
  }
  assert.deepEqual(steps('31-elicitation-Elicitation'), []);
  assert.deepEqual(steps('33-elicitation-result-Notification'), []);
});

test('turn completion and errors alert once; an aborted query closes without alerting', () => {
  assert.deepEqual(steps('41-finished-Stop'), [
    ended,
    { op: 'notify', correlation: 'finished', reason: 'finished' },
  ]);
  assert.deepEqual(steps('50-api-error-StopFailure'), [
    ended,
    { op: 'notify', correlation: 'stopped', reason: 'error' },
  ]);
  for (const name of ['41-finished-Stop', '50-api-error-StopFailure'])
    assert.deepEqual(steps(name, false), [ended]);
  for (const name of ['42-finished-QueryEnd', '51-api-error-QueryEnd'])
    assert.deepEqual(steps(name), [{ op: 'resolve-session', prompts: true }]);
  assert.deepEqual(steps('60-interrupt-QueryEnd'), [ended]);
  assert.deepEqual(steps('40-finished-UserPromptSubmit'), [{ op: 'resolve-session' }]);
  assert.deepEqual(steps('01-session-SessionStart'), []);
  assert.deepEqual(steps('02-session-SessionEnd'), [{ ...ended, unattended: true }]);
  for (const name of ['41-finished-Stop', '50-api-error-StopFailure', '60-interrupt-QueryEnd'])
    assert.deepEqual(qoderSteps({ ...event(name), agent_id: 'subagent' }, { finished: true }), []);
});
