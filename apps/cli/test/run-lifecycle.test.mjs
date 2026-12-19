import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const cli = process.env.GREATPING_TEST_CLI ?? new URL('../dist/index.js', import.meta.url).pathname;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * Resolves with `promise`, or fails with `what` after `ms`: a guard against a
 * hang, far above anything the command waits for, so load cannot trip it.
 */
async function within(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(what)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** Resolves once a stream's text so far matches `pattern`; rejects if it ends first. */
function output(stream, pattern) {
  let text = '';
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => {
      text += chunk;
      if (pattern.test(text)) resolve(text);
    });
    stream.once('end', () => reject(new Error(`ended before ${pattern}: ${text}`)));
  });
}
const GUARD_MS = 30_000;
function environment(root) {
  return { ...process.env, XDG_CONFIG_HOME: root, NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
}
test('run preserves every child argument after --, including global-looking flags', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping run argv '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'argv.json');
  const args = ['--no-color', '--no-update-check', '--help', '--', '--no-color'];
  const result = spawnSync(
    process.execPath,
    [
      cli,
      '--no-color',
      'run',
      '--on-fail',
      '--',
      process.execPath,
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(file)},JSON.stringify(process.argv.slice(1)))`,
      '--',
      ...args,
    ],
    { env: environment(root), encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), args);
});
for (const signal of ['SIGTERM', 'SIGINT'])
  test(`wrapper-targeted ${signal} stops an owned process group and suppresses completion after exit 0`, {
    skip: process.platform === 'win32',
  }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'greatping run signal '));
    const log = join(root, 'signals.json');
    const script = join(root, 'command.mjs');
    writeFileSync(
      script,
      `import {spawn} from 'node:child_process';import {writeFileSync} from 'node:fs';
const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
process.on(${JSON.stringify(signal)},()=>{writeFileSync(${JSON.stringify(log)},'received');process.exit(0)});
console.log(JSON.stringify({child:process.pid,grandchild:grandchild.pid}));setInterval(()=>{},1000);`,
    );
    const wrapper = spawn(process.execPath, [cli, 'run', '--', process.execPath, script], {
      env: environment(root),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '',
      pids;
    wrapper.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const ready = output(wrapper.stdout, /\n/);
    const closed = new Promise((resolve) => wrapper.once('close', (code) => resolve(code)));
    t.after(() => {
      wrapper.kill('SIGKILL');
      for (const pid of Object.values(pids ?? {})) if (alive(pid)) process.kill(pid, 'SIGKILL');
      rmSync(root, { recursive: true, force: true });
    });
    // The command prints its pids once its signal handler and grandchild exist.
    pids = JSON.parse((await within(ready, GUARD_MS, `never ready: ${stderr}`)).trim());
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      stdio: 'ignore',
    });
    t.after(() => unrelated.kill('SIGKILL'));
    wrapper.kill(signal);
    assert.equal(
      await within(closed, GUARD_MS, `wrapper never exited: ${stderr}`),
      signal === 'SIGINT' ? 130 : 143,
    );
    assert.equal(existsSync(log), true, stderr);
    assert.equal(alive(pids.child), false);
    for (const start = Date.now(); alive(pids.grandchild) && Date.now() - start < GUARD_MS; )
      await delay(10);
    assert.equal(alive(pids.grandchild), false, 'owned grandchild must stop');
    assert.equal(alive(unrelated.pid), true, 'unrelated process must remain alive');
    assert.doesNotMatch(stderr, /Sending completion|could not send|succeeded|failed/);
  });
test('run escalates an ignored cancellation within its bounded shutdown policy', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping run escalation '));
  const wrapper = spawn(
    process.execPath,
    [
      cli,
      'run',
      '--',
      process.execPath,
      '-e',
      "process.on('SIGTERM',()=>{});console.log('READY '+process.pid);setInterval(()=>{},1000)",
    ],
    { env: environment(root), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let child;
  t.after(() => {
    wrapper.kill('SIGKILL');
    // If escalation failed, the command (its own process group, ignoring
    // SIGTERM) would outlive the wrapper and keep the pipes open.
    if (child && alive(child)) {
      try {
        process.kill(-child, 'SIGKILL');
      } catch {
        process.kill(child, 'SIGKILL');
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  const ready = output(wrapper.stdout, /READY \d+\n/);
  const closed = new Promise((resolve) => wrapper.once('close', resolve));
  child = Number(/READY (\d+)/.exec(await within(ready, GUARD_MS, 'the command never started'))[1]);
  const signalled = performance.now();
  wrapper.kill('SIGTERM');
  assert.equal(await within(closed, GUARD_MS, 'the wrapper never escalated'), 143);
  // The command ignores SIGTERM: the wrapper waits its 5 s grace, then kills
  // it. The upper bound leaves load 10 s of slack and still fails a grace
  // that grew to 20 s.
  const waited = performance.now() - signalled;
  assert.ok(waited >= 4900 && waited < 15_000, `escalated after ${waited} ms`);
});
