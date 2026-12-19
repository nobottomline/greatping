import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codebuddySteps } from '../src/integrations/hosts/codebuddy.ts';

// Events recorded from CodeBuddy Code 2.188.1 (fixtures/hosts/codebuddy, content removed).
const event = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/hosts/codebuddy/${name}.json`, import.meta.url)));
const on = { finished: true };
const off = { finished: false };

test('a CodeBuddy permission opens on its dialog and closes when the approved call ends', () => {
  const asked = codebuddySteps(event('15-tui-permission-approved-PermissionRequest'), on);
  assert.deepEqual(asked, [
    { op: 'notify', correlation: '["call","call_fixture4"]', reason: 'permission' },
  ]);
  // The notification after it is the same dialog, not a question.
  assert.deepEqual(codebuddySteps(event('16-tui-permission-approved-Notification'), on), []);
  assert.deepEqual(codebuddySteps(event('17-tui-permission-approved-PostToolUse'), on), [
    { op: 'resolve', correlation: '["call","call_fixture4"]' },
  ]);
});

test('its question dialog opens on the notification naming AskUserQuestion and closes when answered', () => {
  const notification = event('24-tui-question-answered-Notification');
  // The fixture's text was removed; CodeBuddy names the tool there.
  notification.message = 'CodeBuddy needs your permission to use AskUserQuestion';
  assert.deepEqual(codebuddySteps(notification, on), [
    { op: 'notify', correlation: 'question', reason: 'question' },
  ]);
  assert.deepEqual(codebuddySteps(event('25-tui-question-answered-PreToolUse'), on), []);
  assert.deepEqual(codebuddySteps(event('26-tui-question-answered-PostToolUse'), on), [
    { op: 'resolve', correlation: 'question' },
  ]);
  // A deferred question asks through PermissionRequest too: the notification opens it.
  assert.deepEqual(codebuddySteps(event('28-tui-question-via-defer-PermissionRequest'), on), []);
});

test('a turn ends as finished, as an error on an API failure, and closes quietly on Esc', () => {
  const ended = { op: 'resolve-session' };
  assert.deepEqual(codebuddySteps(event('04-print-finished-Stop'), on), [
    ended,
    { op: 'notify', correlation: 'finished', reason: 'finished' },
  ]);
  assert.deepEqual(codebuddySteps(event('04-print-finished-Stop'), off), [ended]);
  for (const name of ['07-print-api-error-400-Stop', '08-print-api-error-500-Stop'])
    assert.deepEqual(codebuddySteps(event(name), on), [
      ended,
      { op: 'notify', correlation: 'stopped', reason: 'error' },
    ]);
  assert.deepEqual(codebuddySteps(event('23-tui-interrupt-esc-Stop'), on), [ended]);
  assert.deepEqual(codebuddySteps(event('19-tui-session-end-SessionEnd'), on), [ended]);
  assert.deepEqual(codebuddySteps(event('13-tui-permission-approved-UserPromptSubmit'), on), [
    { op: 'resolve-session' },
  ]);
  // A -p run's automatic denial closes its call.
  assert.deepEqual(codebuddySteps(event('05-print-permission-auto-denied-PermissionDenied'), on), [
    { op: 'resolve', correlation: '["call","call_fixture4"]' },
  ]);
});

test('events that say nothing about waiting alert nothing', () => {
  for (const name of [
    '02-print-finished-Setup',
    '03-print-finished-SessionStart',
    '09-tui-startup-ConfigChange',
    '10-tui-startup-Notification',
    '14-tui-permission-approved-PreToolUse',
    '36-tui-idle-Notification',
  ])
    assert.deepEqual(codebuddySteps(event(name), on), [], name);
});
