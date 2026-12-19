import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAway,
  isPresent,
  logindAway,
  logindIdle,
  macConsoleAway,
  macLidAway,
  parseMutterIdle,
} from '../src/integrations/presence.ts';

// Shapes of `ioreg -n Root -d1` on macOS 26: the key is absent while unlocked.
const session = (uid, extra = '') =>
  `{"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${uid},"kCGSessionLoginDoneKey"=Yes${extra}}`;
const root = (...sessions) =>
  `    "IOConsoleLocked" = No\n    "IOConsoleUsers" = (${sessions.join(',')})\n    "IORegistryPlanes" = {"IOService"="IOService"}`;

test('macOS console: only this user’s locked or switched-out session is away', () => {
  assert.equal(macConsoleAway(root(session(501)), 501), undefined);
  assert.equal(
    macConsoleAway(root(session(501, ',"CGSSessionScreenIsLocked"=Yes')), 501),
    'locked',
  );
  const switched = session(501).replace(
    '"kCGSSessionOnConsoleKey"=Yes',
    '"kCGSSessionOnConsoleKey"=No',
  );
  assert.equal(macConsoleAway(root(switched, session(502)), 501), 'switched');
  // Another user's lock says nothing about this one.
  assert.equal(
    macConsoleAway(root(session(501), session(502, ',"CGSSessionScreenIsLocked"=Yes')), 501),
    undefined,
  );
  // No session of this user (an SSH login): unknown, not away.
  assert.equal(macConsoleAway(root(session(502)), 501), undefined);
  assert.equal(macConsoleAway('', 501), undefined);
  // A full name with brackets does not end the list early.
  assert.equal(
    macConsoleAway(
      root(
        session(502, ',"kCGSessionLongUserNameKey"="Ann (Work) {x}"'),
        session(501, ',"CGSSessionScreenIsLocked"=Yes'),
      ),
      501,
    ),
    'locked',
  );
  // A uid that only starts like ours is not ours.
  assert.equal(
    macConsoleAway(root(session(5011, ',"CGSSessionScreenIsLocked"=Yes')), 501),
    undefined,
  );
});

test('macOS lid: closed counts only when closing would sleep (no external display)', () => {
  const pm = (state, sleeps) =>
    `  "AppleClamshellState" = ${state}\n  "AppleClamshellCausesSleep" = ${sleeps}\n`;
  assert.equal(macLidAway(pm('Yes', 'Yes')), 'lid');
  assert.equal(macLidAway(pm('Yes', 'No')), undefined);
  assert.equal(macLidAway(pm('No', 'Yes')), undefined);
  // Desktop Macs have neither key.
  assert.equal(macLidAway('  "SleepWakeUUID" = "x"\n'), undefined);
});

test('logind: a local graphical session reports its lock and seat', () => {
  const show = (fields) =>
    Object.entries({ Type: 'wayland', Remote: 'no', Active: 'yes', LockedHint: 'no', ...fields })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
  assert.equal(logindAway(show({})), undefined);
  assert.equal(logindAway(show({ LockedHint: 'yes' })), 'locked');
  assert.equal(logindAway(show({ Type: 'x11', Active: 'no' })), 'switched');
  // SSH and text sessions say nothing about the screen.
  assert.equal(logindAway(show({ Type: 'tty', LockedHint: 'yes' })), undefined);
  assert.equal(logindAway(show({ Remote: 'yes', LockedHint: 'yes' })), undefined);
});

test('logind idle is a lower bound, trusted only once it means away', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const since = (seconds) =>
    `Type=wayland\nRemote=no\nIdleHint=yes\nIdleSinceHint=${(now - seconds * 1000) * 1000}`;
  assert.equal(logindIdle(since(600), now), 600);
  assert.equal(logindIdle(since(30), now), null);
  assert.equal(logindIdle('Type=x11\nRemote=no\nIdleHint=no\nIdleSinceHint=0', now), null);
  assert.equal(logindIdle('Type=x11\nRemote=no\nIdleHint=yes\nIdleSinceHint=0', now), null);
  // A text console's idle hint says nothing about the screen.
  assert.equal(logindIdle(since(600).replace('Type=wayland', 'Type=tty'), now), null);
});

test('Mutter idle time is milliseconds in a GVariant tuple', () => {
  assert.equal(parseMutterIdle('(uint64 14250,)'), 14);
  assert.equal(parseMutterIdle('(uint64 0,)'), 0);
  assert.equal(
    parseMutterIdle('Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown'),
    null,
  );
});

test('a lock or closed lid is away even right after the last input, and never present', () => {
  assert.equal(isAway({ idle: 3, away: 'locked' }), true);
  assert.equal(isPresent({ idle: 3, away: 'locked' }), false);
  assert.equal(isAway({ idle: null, away: 'lid' }), true);
  assert.equal(isPresent({ idle: 3 }), true);
  assert.equal(isAway({ idle: 120 }), true);
  // Unknown is neither.
  assert.equal(isAway({ idle: null }), false);
  assert.equal(isPresent({ idle: null }), false);
});
