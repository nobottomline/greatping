import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ENVELOPE_MAX_SKEW_MS as PROTOCOL_SKEW } from '@greatping/protocol/crypto';
import { ApiError, retryAfterMs } from '../src/api.ts';
import { configDir } from '../src/config.ts';
import { sealRequest } from '../src/content.ts';
import { ENVELOPE_MAX_SKEW_MS } from '../src/identity.ts';
import { findAllOnPath } from '../src/integrations/executables.ts';
import { HOSTS, inspectHooks, installHooks } from '../src/integrations/host-hooks.ts';
import { HOST_IDS } from '../src/integrations/host-ids.ts';
import { JsoncText } from '../src/integrations/jsonc-edit.ts';
import { readPresence } from '../src/integrations/presence.ts';
import { replaceDirectory } from '../src/integrations/replace-directory.ts';
import {
  markOpen,
  marksOf,
  pruneAlerts,
  recordClosingAndMarks,
  setMarkLockWait,
  withMarkLock,
} from '../src/integrations/state.ts';
import { followManifest } from '../src/keys.ts';
import { getAgentStatus, retryDelay, waitForAnswer } from '../src/operations.ts';

/** A disposable config folder for code that reads `configDir()` as it runs. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-hardening-'));
  const prior = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

test('the mirrored envelope tolerance is the protocol’s own', () => {
  assert.equal(ENVELOPE_MAX_SKEW_MS, PROTOCOL_SKEW);
});

// --- Locks and the state folder -------------------------------------------------

test('a mark lock is waited for with backing off polls and given up at its deadline', async (t) => {
  folder(t);
  let release;
  const held = withMarkLock('claude', 'thread-a', () => new Promise((done) => (release = done)));
  await pause(20);
  const started = Date.now();
  await assert.rejects(
    withMarkLock('claude', 'thread-a', () => 'never', 150),
    /alert marks are busy/,
  );
  const waited = Date.now() - started;
  assert.ok(waited >= 140 && waited < 1500, `waited ${waited} ms`);
  // A lock that frees in time is taken, and a process told to wait until it exits does.
  const next = withMarkLock('claude', 'thread-a', () => 'got it', 5000);
  setTimeout(() => release(), 60);
  await held;
  assert.equal(await next, 'got it');
  setMarkLockWait(Number.POSITIVE_INFINITY);
  t.after(() => setMarkLockWait(5000));
});

test('on Windows an access-denied rename of a held lock means busy, not a crash', async (t) => {
  folder(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const rename = fs.renameSync;
  let release;
  const held = withMarkLock('claude', 'thread-w', () => new Promise((done) => (release = done)));
  await pause(20);
  // The other process's attempt to move its staged lock into place is refused
  // the way Windows refuses it while the first holds the folder.
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('thread-w.marks.lock') && String(from).endsWith('.new')) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const waiting = withMarkLock('claude', 'thread-w', () => 'got it', 5000);
  await pause(50);
  fs.renameSync = rename;
  syncBuiltinESMExports();
  release();
  await held;
  assert.equal(await waiting, 'got it');
  // Elsewhere the same error is a real failure.
  Object.defineProperty(process, 'platform', platform);
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('thread-w.marks.lock') && String(from).endsWith('.new'))
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  await assert.rejects(
    withMarkLock('claude', 'thread-w', () => 'never', 500),
    /EACCES/,
  );
});

test('a closing is recorded and its marks read under one hold of the lock', async (t) => {
  folder(t);
  await markOpen('claude', 'thread-c', 'prompt-1', 1000, true);
  const holds = [];
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (path, ...rest) => {
    if (String(path).includes('marks.lock') && String(path).endsWith('.new')) holds.push(path);
    return mkdir(path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
  });
  const marks = await recordClosingAndMarks('claude', 'thread-c', { thread: 'thread' }, 2000);
  assert.equal(holds.length, 1, 'one lock for both');
  assert.deepEqual(marks, marksOf('claude', 'thread-c'));
  assert.deepEqual(
    marks.map((mark) => mark.correlation),
    ['prompt-1'],
  );
  holds.length = 0;
  await recordClosingAndMarks('claude', 'thread-c', { correlation: 'prompt-1' }, 3000, 'prompt-1');
  assert.equal(holds.length, 1);
  const closed = join(configDir(), 'hook-state', 'claude', 'thread-c.closed');
  assert.ok(readdirSync(closed).includes('prompt-1'));
  assert.ok(readdirSync(closed).some((name) => name.startsWith('.thread.2000.')));
});

test('a closing that cannot be written never hides the marks', async (t) => {
  folder(t);
  await markOpen('claude', 'thread-d', 'prompt-1', 1000, true);
  // Something that is not a folder where the closings go.
  writeFileSync(join(configDir(), 'hook-state', 'claude', 'thread-d.closed'), 'not a folder');
  const marks = await recordClosingAndMarks('claude', 'thread-d', { thread: 'thread' }, 2000);
  assert.equal(marks.length, 1);
});

test('pruning reaches the third level: the approvals of a session that never ended', (t) => {
  folder(t);
  const approvals = join(configDir(), 'hook-state', 'kimi-code', 'approvals', 'a'.repeat(64));
  mkdirSync(approvals, { recursive: true });
  const old = new Date(Date.now() - 30 * 24 * 3600_000);
  for (const name of ['request-1', '.interrupted']) {
    writeFileSync(join(approvals, name), 'x');
    utimesSync(join(approvals, name), old, old);
  }
  const fresh = join(configDir(), 'hook-state', 'kimi-code', 'approvals', 'b'.repeat(64));
  mkdirSync(fresh, { recursive: true });
  writeFileSync(join(fresh, 'request-2'), 'x');
  pruneAlerts();
  assert.equal(existsSync(approvals), false, 'old files and their emptied folder are gone');
  assert.equal(existsSync(join(fresh, 'request-2')), true, 'a recent one stays');
});

// --- Requests and the wait for an answer ----------------------------------------

test('Retry-After is read as seconds or a date, and bounds how long a retry waits', () => {
  assert.equal(retryAfterMs('7'), 7000);
  assert.equal(retryAfterMs('0'), 0);
  assert.equal(retryAfterMs(new Date(Date.now() + 5000).toUTCString()) > 3000, true);
  assert.equal(retryAfterMs(new Date(Date.now() - 5000).toUTCString()), undefined);
  for (const value of [null, undefined, '', 'soon', '-3', '1e9'])
    assert.equal(retryAfterMs(value), undefined);
  assert.equal(retryDelay(1), 1000);
  assert.equal(retryDelay(2), 2000);
  assert.equal(retryDelay(5), 16_000);
  assert.equal(retryDelay(6), 30_000);
  assert.equal(retryDelay(40), 30_000);
  assert.equal(retryDelay(1, 12_000), 12_000);
  assert.equal(retryDelay(1, 3_600_000), 60_000, 'a very long Retry-After is capped');
});

function paired(t) {
  folder(t);
  return { apiUrl: 'https://api.greatping.com', machineId: 'mc_test', machineToken: 'synthetic' };
}

test('waiting for an answer gives up at once on a refusal retrying cannot change', async (t) => {
  const config = paired(t);
  for (const status of [401, 403, 404, 426]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return Response.json({ error: { code: 'refused' } }, { status });
    });
    const started = Date.now();
    await assert.rejects(
      waitForAnswer(config, { id: 'req_x', status: 'pending', expiresAt: Date.now() + 60_000 }),
      (error) => error instanceof ApiError && error.status === status,
    );
    assert.equal(calls, 1, String(status));
    assert.ok(Date.now() - started < 800, `${status} was not retried`);
    t.mock.restoreAll();
  }
  // Through the socket too: its refusal carries the status.
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    polls++;
    return Response.json({ id: 'req_x', status: 'pending' });
  });
  const refused = async () => {
    throw new ApiError(403, 'http_error', 'Unexpected server response: 403');
  };
  await assert.rejects(
    waitForAnswer(
      config,
      { id: 'req_x', status: 'pending', expiresAt: Date.now() + 60_000 },
      undefined,
      refused,
    ),
    (error) => error.status === 403,
  );
  assert.equal(polls, 1);
});

test('waiting for an answer counts its own timeout, whatever the service’s clock says', async (t) => {
  const config = paired(t);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++reads < 2
        ? { id: 'req_skew', status: 'pending' }
        : { id: 'req_skew', status: 'answered', answerEnvelope: { id: 'sealed' } },
    ),
  );
  // A virtual machine an hour ahead: the request already looks expired.
  const request = { id: 'req_skew', status: 'pending', expiresAt: Date.now() - 3_600_000 };
  const closing = async () => {
    throw new Error('closed at once');
  };
  const state = await waitForAnswer(config, request, undefined, closing, 30);
  assert.equal(state.status, 'answered');
  assert.equal(reads, 2);
  // Without a timeout it falls back to the request's own expiry.
  reads = 0;
  await assert.rejects(waitForAnswer(config, request, undefined, closing), /closed at once|ended/);
  assert.equal(reads, 0, 'expired by its own clock: nothing is asked');
});

test('failures in a row are waited out with growing pauses, not hammered', async (t) => {
  const config = paired(t);
  const stamps = [];
  t.mock.method(globalThis, 'fetch', async () => {
    stamps.push(Date.now());
    if (stamps.length >= 3)
      return Response.json({ id: 'req_b', status: 'answered', answerEnvelope: { id: 's' } });
    throw new TypeError('network down');
  });
  const closing = async () => {
    throw new Error('closed at once');
  };
  const state = await waitForAnswer(
    config,
    { id: 'req_b', status: 'pending', expiresAt: Date.now() + 60_000 },
    undefined,
    closing,
    60,
  );
  assert.equal(state.status, 'answered');
  assert.ok(stamps[1] - stamps[0] >= 950, `first retry after ${stamps[1] - stamps[0]} ms`);
  assert.ok(stamps[2] - stamps[1] >= 1950, `second retry after ${stamps[2] - stamps[1]} ms`);
});

test('sealing a request honours the caller’s cancellation while it checks the account', async (t) => {
  const config = {
    ...paired(t),
    manifest: { version: 1, members: [{ id: 'mc_test' }] },
    keys: { sign: 'a', enc: 'b' },
  };
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    seen.push(init.signal);
    init.signal.throwIfAborted();
    return Response.json({ manifests: [] });
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    sealRequest(
      config,
      { kind: 'ask', host: 'cli', hint: 'text' },
      { body: 'q' },
      {
        fresh: true,
        signal: controller.signal,
      },
    ),
    (error) => error.name === 'AbortError',
  );
  assert.equal(seen.length, 1, 'the account was asked, with the caller’s signal');
});

test('following the manifest takes no lock and loads nothing when nothing is newer', async (t) => {
  const config = {
    ...paired(t),
    manifest: { version: 3, members: [{ id: 'mc_test' }] },
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ manifests: [] }));
  assert.deepEqual(await followManifest(config), { status: 'current', version: 3 });
  assert.equal(existsSync(configDir()), false, 'no pairing folder, lock or file was made');
  assert.deepEqual(
    await followManifest({ ...config, manifest: { version: 3, members: [{ id: 'other' }] } }),
    { status: 'removed', version: 3 },
  );
});

// --- Files that are edited or looked up -------------------------------------------

test('a CRLF settings file keeps its line breaks through adding and removing an entry', () => {
  const written = (text) => (text.endsWith('\n') ? text : `${text}\r\n`);
  for (const lf of [
    '{\n  "docs": { "command": "d" } /* docs settings */ }\n',
    '{\n  "docs": { "command": "d" } // docs\n}\n',
    '{\n  "docs": { "command": "d" }\n  // trailing note\n}\n',
    '{\n  "docs": { "command": "d" }, // docs\n}\n',
    '{\n  "docs": { "command": "d" },\n  /* closing */\n}\n',
    '{\n  // nothing yet\n}\n',
    '{\n  "a": 1,\n  "b": 2\n}\n',
  ]) {
    const text = lf.replace(/\n/g, '\r\n');
    const document = new JsoncText(text, 'settings.json');
    document.set(['greatping'], { command: 'node', args: ['x'] });
    const middle = String(document);
    assert.equal(/(?<!\r)\n/.test(middle), false, `no bare line feed in ${JSON.stringify(lf)}`);
    assert.equal(/\r\r/.test(middle), false);
    document.remove(['greatping']);
    assert.equal(String(document), written(text), JSON.stringify(lf));
  }
  for (const lf of [
    '{"Stop": [\r\n  { "hooks": [] } // mine\r\n]}\r\n',
    '{"Stop": [\r\n  { "hooks": [] },\r\n  // note\r\n]}\r\n',
  ]) {
    const document = new JsoncText(lf, 'settings.json');
    document.push(['Stop'], { hooks: [{ command: 'gp' }] });
    document.remove(['Stop', document.get(['Stop']).length - 1]);
    assert.equal(String(document), lf);
  }
});

test('on Windows a quoted PATH entry is searched and a name with an extension is a file as it is', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-path-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const extensions = process.env.PATHEXT;
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    if (extensions === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = extensions;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = join(root, 'My Tools;v1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'node.exe'), '');
  writeFileSync(join(dir, 'tool.cmd'), '');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env.PATHEXT = '.exe;.cmd';
  const windowsPath = `/nonexistent-one;"${dir}";/nonexistent-two`;
  assert.deepEqual(findAllOnPath('node.exe', windowsPath), [join(dir, 'node.exe')]);
  assert.deepEqual(findAllOnPath('tool', windowsPath), [join(dir, 'tool.cmd')]);
  assert.deepEqual(findAllOnPath('node', windowsPath), [join(dir, 'node.exe')]);
  // Elsewhere quotes belong to the name of a folder.
  Object.defineProperty(process, 'platform', platform);
  assert.deepEqual(findAllOnPath('tool.cmd', `/nonexistent-one:"${dir}"`), []);
});

test('the presence of the user is read with as few ioreg runs as the answer needs', (t) => {
  const platform = os.platform;
  const exec = childProcess.execFileSync;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const calls = [];
  let console = `    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${uid}})`;
  let idle = 300 * 1e9;
  childProcess.execFileSync = (_command, args) => {
    const what = args.includes('IOHIDSystem')
      ? 'idle'
      : args.includes('Root')
        ? 'console'
        : 'power';
    calls.push(what);
    return what === 'idle'
      ? `"HIDIdleTime" = ${idle}`
      : what === 'console'
        ? console
        : '"AppleClamshellState" = No';
  };
  os.platform = () => 'darwin';
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFileSync = exec;
    os.platform = platform;
    syncBuiltinESMExports();
  });
  const read = (options) => {
    calls.length = 0;
    return [readPresence(options), [...calls]];
  };
  // Idle for five minutes: the user is away whatever else says, if only that is asked.
  assert.deepEqual(read({ reasons: false }), [{ idle: 300 }, ['idle']]);
  // Doctor wants the reason: the console is asked, and the lid too when it says nothing.
  assert.deepEqual(read(), [{ idle: 300 }, ['idle', 'console', 'power']]);
  // Someone was here a moment ago: nothing can be skipped.
  idle = 5 * 1e9;
  assert.deepEqual(read({ reasons: false }), [{ idle: 5 }, ['idle', 'console', 'power']]);
  // A locked screen is the answer: the lid is not asked.
  console = `    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${uid},"CGSSessionScreenIsLocked"=Yes})`;
  assert.deepEqual(read({ reasons: false }), [{ idle: 5, away: 'locked' }, ['idle', 'console']]);
});

test('an adapter replaces its folder whole: stale files go, nothing half-written is seen', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-swap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const target = join(root, 'adapters', 'pi');
  mkdirSync(join(source, 'lib'), { recursive: true });
  writeFileSync(join(source, 'index.js'), 'new');
  writeFileSync(join(source, 'lib', 'a.js'), 'new');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'index.js'), 'old');
  writeFileSync(join(target, 'removed-in-this-version.js'), 'old');
  replaceDirectory(source, target);
  assert.deepEqual(readdirSync(target).sort(), ['index.js', 'lib']);
  assert.equal(readFileSync(join(target, 'index.js'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(join(root, 'adapters')), ['pi'], 'no temporary sibling is left');
  // A copy that fails leaves what was there, and nothing beside it.
  assert.throws(() => replaceDirectory(join(root, 'missing'), target));
  assert.equal(readFileSync(join(target, 'index.js'), 'utf8'), 'new');
  assert.deepEqual(readdirSync(join(root, 'adapters')), ['pi']);
  // Nothing installed yet.
  const fresh = join(root, 'adapters', 'cursor');
  replaceDirectory(source, fresh);
  assert.equal(readFileSync(join(fresh, 'index.js'), 'utf8'), 'new');
  assert.equal(statSync(fresh).isDirectory(), true);
});

// --- Looking at the agents ------------------------------------------------------

test('looking at an agent’s hooks reads the installation journal once, not once per handler', (t) => {
  const root = folder(t);
  const prior = {
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
  };
  process.env.CODEX_HOME = join(root, '.codex');
  process.env.CLAUDE_CONFIG_DIR = join(root, '.claude');
  process.env.GEMINI_CLI_HOME = root;
  const command = join(root, 'node');
  const script = join(root, 'cli.js');
  // Inspection checks the file and its path without running the launcher.
  writeFileSync(command, '', { mode: 0o755 });
  writeFileSync(script, '');
  const launcher = { command, args: [script] };
  const read = fs.readFileSync;
  t.after(() => {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const id of ['claude', 'codex', 'gemini']) {
    installHooks(HOSTS[id], launcher, true);
    let reads = 0;
    fs.readFileSync = (path, ...rest) => {
      if (String(path).endsWith('installation.json')) reads++;
      return read(path, ...rest);
    };
    syncBuiltinESMExports();
    assert.equal(inspectHooks(HOSTS[id]).status, 'ok', id);
    fs.readFileSync = read;
    syncBuiltinESMExports();
    assert.ok(reads >= 1 && reads <= 3, `${id}: ${reads} reads of the journal`);
  }
});

test('the agent status inspects each agent once, for its integrations and its plugin details', async (t) => {
  folder(t);
  const detections = new Map();
  for (const id of HOST_IDS) {
    const detect = HOSTS[id].detect;
    HOSTS[id].detect = () => {
      detections.set(id, (detections.get(id) ?? 0) + 1);
      return detect();
    };
    t.after(() => {
      HOSTS[id].detect = detect;
    });
  }
  const status = await getAgentStatus();
  assert.equal(status.paired, false);
  assert.ok(Array.isArray(status.integrations) && Array.isArray(status.plugins));
  assert.deepEqual(
    HOST_IDS.filter((id) => detections.get(id) !== 1),
    [],
    'every host exactly once',
  );
});
