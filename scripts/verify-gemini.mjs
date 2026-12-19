#!/usr/bin/env node
// Qualifies the Gemini CLI hooks against a real Gemini CLI: installed into a
// scratch directory, disposable homes, a loopback fixture model and a
// recording GreatPing transport. Every other connection is refused, so no
// Google endpoint, model account, GreatPing service or phone is used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.env.GREATPING_TEST_GEMINI_VERSION || '0.71.1';
const temporary = mkdtempSync(join(tmpdir(), 'greatping gemini qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const record = join(temporary, 'requests.ndjson');
const blocked = join(temporary, 'blocked.log');
const project = join(temporary, 'project');
const settingsPath = join(home, '.gemini', 'settings.json');
const env = {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(temporary, 'cache'),
  XDG_DATA_HOME: join(temporary, 'data'),
  XDG_STATE_HOME: join(temporary, 'state'),
  TMPDIR: join(temporary, 'tmp'),
  LANG: 'en_US.UTF-8',
  TERM: 'xterm-256color',
  NO_COLOR: '1',
  GEMINI_API_KEY: 'fixture-key',
  // Gemini otherwise refuses a headless run in a folder it was never told to trust.
  GEMINI_CLI_TRUST_WORKSPACE: 'true',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
  GREATPING_TEST_BLOCKED: blocked,
};
// On macOS every process the harness starts (Gemini, its hooks and MCP
// server, the CLI) runs in a sandbox that allows outbound connections to
// loopback only; the preload below refuses the rest in every Node process too.
const SANDBOX = '/usr/bin/sandbox-exec';
const confined =
  process.platform === 'darwin' && existsSync(SANDBOX) && !process.env.GREATPING_TEST_NO_SANDBOX;
// Elsewhere only Node processes are guarded (the preload); a non-Node child
// could still reach the network, so running unconfined is an explicit choice.
if (!confined && !process.env.GREATPING_TEST_NO_SANDBOX) {
  console.error(
    'This harness confines Gemini CLI with macOS sandbox-exec. Elsewhere, set GREATPING_TEST_NO_SANDBOX=1 to run with the Node preload guard only.',
  );
  rmSync(temporary, { recursive: true, force: true });
  process.exit(1);
}
const PROFILE =
  '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';
const confine = (command, args) =>
  confined ? [SANDBOX, ['-p', PROFILE, command, ...args]] : [command, args];
const children = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const json = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const calls = () =>
  existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
const alerts = (reason) =>
  calls().filter(
    (c) => c.path === '/v1/requests' && c.body?.host === 'gemini-cli' && c.body.reason === reason,
  );
const resolves = () => calls().filter((c) => c.path === '/v1/requests/resolve');
/** The service's closes of an alert: its prompt's, or its thread's dated after it. */
const closesOf = (alert) => calls().filter((c) => closing(c, alert));
function closing(c, alert) {
  return (
    c.path === '/v1/requests/resolve' &&
    c.body?.thread === alert?.thread &&
    (c.body.correlation === undefined || c.body.correlation === alert.correlation) &&
    // A closing of the thread's prompts only leaves a turn's finished or error alert.
    (c.body.prompts !== true || ['permission', 'question', 'input'].includes(alert.reason)) &&
    (c.body.before === undefined || alert.at === undefined || alert.at < c.body.before)
  );
}
function run(command, args, options = {}) {
  const [program, argv] = options.unconfined ? [command, args] : confine(command, args);
  const result = spawnSync(program, argv, {
    env: options.env ?? env,
    cwd: options.cwd ?? temporary,
    input: '',
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
  });
  if (options.check !== false)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}
// The fixture model answers from this process: runs must not block it.
async function runAsync(command, args, cwd, ms = 120000) {
  const child = spawn(...confine(command, args), { env, cwd, stdio: 'pipe' });
  children.add(child);
  child.once('close', () => children.delete(child));
  child.stdin.end();
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      output += chunk;
    });
  let timer;
  try {
    const [code] = await Promise.race([
      once(child, 'close'),
      new Promise((_done, reject) => {
        timer = setTimeout(() => reject(new Error(`${args.join(' ')} timed out: ${output}`)), ms);
      }),
    ]);
    return { code, output };
  } finally {
    clearTimeout(timer);
  }
}
/** Whether someone used this Mac in the last two minutes, as the CLI decides. */
function present() {
  if (process.platform !== 'darwin') return false;
  const out = spawnSync(
    '/usr/sbin/ioreg',
    ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'],
    {
      encoding: 'utf8',
    },
  ).stdout;
  const match = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  return match ? Number(match[1]) / 1e9 < 120 : false;
}
/**
 * Waits for a finished turn's alert. A `-p` run ends its session right after
 * the turn; with someone at the computer that end closes the turn, so its
 * alert may correctly never be sent. Returns whether it was.
 */
async function finishedAlert(before, label, wasPresent) {
  try {
    await until(() => alerts('finished').length > before, label, 20000);
    return true;
  } catch (error) {
    if (wasPresent || present()) return false;
    throw error;
  }
}
async function until(predicate, label, ms = 30000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (await predicate()) return;
    await pause(100);
  }
  throw new Error(`Timed out: ${label}`);
}

// The Gemini API as the CLI uses it: one scripted turn per marker. A tool is
// called once; after its response (or its denial) the model ends the turn.
const modelPaths = [];
/** Per answered prompt: whether its alert was closed before the model's next answer. */
const closedByTool = [];
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const url = new URL(req.url, 'http://fixture');
  modelPaths.push(url.pathname);
  const body = JSON.parse(text || '{}');
  if (url.pathname.endsWith(':countTokens')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ totalTokens: 10 }));
    return;
  }
  const answer = (parts) => ({
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: 'fixture',
  });
  if (url.pathname.endsWith(':generateContent')) {
    // Auxiliary calls (routing, next-speaker checks) get a neutral answer.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer([{ text: '{}' }])));
    return;
  }
  if (!url.pathname.endsWith(':streamGenerateContent')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 404, message: 'fixture', status: 'NOT_FOUND' } }));
    return;
  }
  const contents = body.contents ?? [];
  const prompts = JSON.stringify(contents.filter((c) => c.role === 'user'));
  const last = contents.at(-1)?.parts ?? [];
  const answered = last.some((part) => part.functionResponse);
  const wanted = prompts.includes('native-question')
    ? 'ask_user'
    : prompts.includes('native-permission')
      ? 'run_shell_command'
      : null;
  const call =
    // Called even where Gemini does not offer the tool (a `-p` run offers no
    // tool that needs confirmation), so a run must refuse it by itself.
    wanted && !answered
      ? {
          functionCall: {
            name: wanted,
            args:
              wanted === 'ask_user'
                ? {
                    questions: [
                      {
                        question: 'fixture-private-question',
                        header: 'Fixture',
                        type: 'choice',
                        options: [
                          { label: 'Yes', description: 'Continue' },
                          { label: 'No', description: 'Stop' },
                        ],
                      },
                    ],
                  }
                : { command: 'printf fixture-private-command', description: 'Fixture' },
          },
        }
      : null;
  // The turn cannot end before this answer, so a close seen now came from the
  // tool's own AfterTool, not from AfterAgent or SessionEnd.
  if (answered) {
    const open = calls().findLast(
      (c) => c.path === '/v1/requests' && ['permission', 'question'].includes(c.body?.reason),
    );
    let closed = false;
    for (const deadline = Date.now() + 5000; !closed && Date.now() < deadline; await pause(100))
      closed = closesOf(open?.body).length > 0;
    closedByTool.push(Boolean(open) && closed);
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify(answer([call ?? { text: 'Fixture complete.' }]))}\r\n\r\n`);
});

/** Drives the interactive terminal UI through a pseudo-terminal. */
const driver = `
import os, pty, select, sys, time, json
record, reason, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
screen = b''
def read(seconds):
    global screen
    end = time.time() + seconds
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if ready:
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                return False
            if not chunk:
                return False
            screen += chunk
    return True
def wait_screen(text, seconds):
    end = time.time() + seconds
    while time.time() < end:
        if text.encode() in screen:
            return True
        if not read(0.2):
            return False
    return False
def wait_record(reason, seconds, count=1):
    return count_records(reason, seconds, count)
def count_records(reason, seconds, count):
    end = time.time() + seconds
    while time.time() < end:
        read(0.2)
        try:
            lines = [json.loads(l) for l in open(record) if l.strip()]
        except FileNotFoundError:
            lines = []
        found = [l for l in lines if l.get('path') == '/v1/requests' and (l.get('body') or {}).get('reason') == reason]
        if len(found) >= count:
            return True
    return False
def fail(message):
    import re
    text = re.sub(r'\\x1b(\\[[0-9;?]*[a-zA-Z]|\\][^\\x07]*\\x07)', '', screen.decode('utf8', 'replace'))
    lines = [line for line in text.split('\\n') if line.strip()]
    sys.stderr.write(message + '\\n' + '\\n'.join(lines[-80:]) + '\\n')
    os.kill(pid, 9)
    sys.exit(1)
# The terminal title says when Gemini waits for a confirmation.
if not wait_screen('Action Required', 60): fail('no confirmation dialog')
read(1)
if not wait_record(reason, 20): fail('no ' + reason + ' alert while the dialog waited')
# Enter takes the first choice: Allow once, or the question's first option
# (and then its submit step).
answered = False
for attempt in range(4):
    os.write(fd, b'\\r')
    if wait_record('finished', 15):
        answered = True
        break
if not answered: fail('no finished alert after the answer')
# Type /quit once the prompt takes input again, after reading the answer for
# longer than a session ending by itself takes (the CLI's 5 s window). Enter
# first picks the command from the suggestions, then runs it; repeat Enter
# until Gemini exits.
read(7)
os.write(fd, b'/quit')
for attempt in range(8):
    read(1)
    os.write(fd, b'\\r')
    end = time.time() + 3
    while time.time() < end:
        done, _ = os.waitpid(pid, os.WNOHANG)
        if done:
            sys.exit(0)
        read(0.2)
fail('Gemini CLI did not exit')
`;

try {
  for (const path of [home, config, bin, project, env.TMPDIR]) mkdirSync(path, { recursive: true });
  const installed = join(temporary, 'gemini-cli');
  const gemini =
    process.env.GREATPING_TEST_GEMINI ||
    (() => {
      mkdirSync(installed);
      writeFileSync(join(installed, 'package.json'), '{"private":true}\n');
      // Packages only from the npm registry, before any guard is in place.
      run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--prefix',
          installed,
          `@google/gemini-cli@${version}`,
        ],
        { env: process.env, timeout: 600000, unconfined: true },
      );
      return join(installed, 'node_modules/.bin/gemini');
    })();
  for (const name of ['node', 'gemini']) {
    const target = name === 'node' ? process.execPath : gemini;
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${JSON.stringify(target)} "$@"\n`, {
      mode: 0o755,
    });
  }
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const geminiVersion = run(gemini, ['--version']).stdout.trim();
  console.log(`Gemini CLI ${geminiVersion}`);

  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  json(settingsPath, {
    security: { auth: { selectedType: 'gemini-api-key' } },
    privacy: { usageStatisticsEnabled: false },
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
    ui: { theme: 'Default', hideTips: true, hideBanner: true },
    ide: { enabled: false },
    // A foreign setting and hook that setup and removal must keep.
    model: { name: 'gemini-2.5-flash' },
    hooks: {
      AfterTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'true' }] }],
    },
  });
  const foreign = JSON.parse(readFileSync(settingsPath, 'utf8'));

  const fetchFixture = join(root, 'apps/cli/test/fixtures/hook-fetch.mjs');
  const transport = join(temporary, 'transport.mjs');
  writeFileSync(
    transport,
    `import { appendFileSync } from 'node:fs';
import net from 'node:net';
const loopback = (host) => ['127.0.0.1', 'localhost', '::1'].includes(String(host ?? 'localhost').replace(/^\\[|\\]$/g, ''));
const refuse = (how, host) => {
  appendFileSync(process.env.GREATPING_TEST_BLOCKED, how + ' ' + host + '\\n');
  throw new Error('This harness allows loopback connections only: ' + host);
};
// Sockets other than loopback (and local IPC paths) are refused outright, at
// the socket every client (net, tls, http, undici) ends up connecting.
const hostOf = ([first, second]) => {
  const options = Array.isArray(first) ? first[0] : first;
  return typeof options === 'object' && options !== null
    ? options.path ? null : (options.host ?? options.hostname ?? 'localhost')
    : typeof options === 'number' ? (typeof second === 'string' ? second : 'localhost')
    : typeof options === 'string' && !/^\\d+$/.test(options) ? null : 'localhost';
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const host = hostOf(args);
  if (host !== null && !loopback(host)) refuse('connect', host);
  return connect.apply(this, args);
};
const original = globalThis.fetch;
await import(${JSON.stringify(pathToFileURL(fetchFixture).href)});
const recorded = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const target = new URL(url instanceof Request ? url.url : String(url));
  // Local resources (file:, data:) and the loopback model.
  if (!/^https?:$/.test(target.protocol) || loopback(target.hostname))
    return original(url, options);
  if (target.origin !== process.env.GREATPING_TEST_SERVICE) refuse('fetch', target.hostname);
  // The machine report of setup and removal: answered here, never sent.
  if (!target.pathname.startsWith('/v1/requests')) {
    appendFileSync(process.env.GREATPING_TEST_RECORD + '.machine', target.pathname + '\\n');
    return new Response('{}', { status: 503 });
  }
  return recorded(url, options);
};`,
  );
  env.NODE_OPTIONS = `--import=${pathToFileURL(transport).href}`;

  console.log('setup gemini (twice)');
  run(process.execPath, [cli, 'setup', 'gemini', '--yes']);
  const second = run(process.execPath, [cli, 'setup', 'gemini', '--yes']);
  assert.match(second.stderr, /No changes needed/);
  const configured = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(configured.model, foreign.model);
  assert.deepEqual(configured.hooks.AfterTool[0], foreign.hooks.AfterTool[0]);
  assert.ok(configured.mcpServers?.greatping, 'MCP server registered');
  const status = JSON.parse(
    run(process.execPath, [cli, 'status', '--json'], { check: false }).stdout,
  );
  assert.equal(status.integrations.find((h) => h.id === 'gemini-cli')?.hooks, 'ok');

  // Pair only to the recording transport; every hook child inherits it, and
  // Gemini itself reaches nothing but the loopback model.
  json(join(config, 'greatping/config.json'), {
    apiUrl: 'https://api.greatping.com',
    machineId: 'test-machine',
    machineToken: 'test-token',
  });
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(join(config, 'greatping/hook-state/report.seen'), '');

  console.log('gemini -p: a finished turn');
  const presentBefore = present();
  let result = await runAsync(gemini, ['-p', 'native-finished'], project);
  assert.equal(result.code, 0, result.output);
  const firstSent = await finishedAlert(0, 'finished alert from gemini -p', presentBefore);
  const first = alerts('finished')[0]?.body;

  console.log('gemini -p: a shell command that needs approval');
  const presentBeforeDenial = present();
  const finishedBeforeDenial = alerts('finished').length;
  result = await runAsync(gemini, ['-p', 'native-permission'], project);
  assert.equal(result.code, 0, result.output);
  const secondSent = await finishedAlert(
    finishedBeforeDenial,
    'finished alert after the denied call',
    presentBeforeDenial,
  );
  await pause(2500);
  assert.equal(alerts('permission').length, 0, 'a -p run denies; nobody is asked');
  // Each run is a session of its own. It ends right after its turn, so its
  // finished alert stays open unless someone is at the computer.
  if (firstSent && secondSent) assert.notEqual(first.thread, alerts('finished').at(-1).body.thread);
  const swept = firstSent && closesOf(first).length > 0;
  if (!presentBefore && !present())
    assert.equal(swept, false, 'an unattended gemini -p keeps its finished alert');
  console.log(
    `  finished alert ${!firstSent ? 'not sent (user at the computer)' : swept ? 'closed (user at the computer)' : 'kept open (nobody at the computer)'}`,
  );

  const interactive = [];
  const python = spawnSync('python3', ['--version']).status === 0;
  for (const [marker, reason] of python
    ? [
        ['native-permission', 'permission'],
        ['native-question', 'question'],
      ]
    : []) {
    console.log(`interactive: a ${reason} answered at the computer`);
    const before = resolves().length;
    const answersBefore = closedByTool.length;
    const finishedBefore = alerts('finished').length;
    const script = join(temporary, 'drive.py');
    writeFileSync(script, driver);
    // Asynchronously: the fixture model answers from this process.
    const driven = spawn(
      ...confine('python3', ['-I', script, record, reason, gemini, '-i', marker]),
      {
        env: { ...env, COLUMNS: '120', LINES: '40' },
        cwd: project,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    children.add(driven);
    let failure = '';
    driven.stderr.on('data', (chunk) => {
      failure += chunk;
    });
    const timer = setTimeout(() => driven.kill('SIGKILL'), 180000);
    const [code] = await once(driven, 'close');
    clearTimeout(timer);
    children.delete(driven);
    assert.equal(code, 0, `interactive ${reason}: ${failure}`);
    const opened = alerts(reason).at(-1).body;
    await until(
      () =>
        resolves()
          .slice(before)
          .some((c) => closing(c, opened)),
      `answering closed the ${reason} alert`,
    );
    assert.equal(alerts('finished').length, finishedBefore + 1);
    assert.equal(alerts('finished').at(-1).body.thread, opened.thread);
    // The answer closed it (AfterTool) before the turn ended, and quitting
    // (SessionEnd) closed the thread after the finished alert.
    const all = calls();
    const closedAt = all.findIndex((c) => closing(c, opened));
    const finishedAt = all.findLastIndex(
      (c) => c.path === '/v1/requests' && c.body.reason === 'finished',
    );
    assert.ok(closedAt >= 0 && closedAt < finishedAt, 'the prompt closed before the turn ended');
    assert.equal(closedByTool.length, answersBefore + 1, 'the model got the tool response');
    assert.equal(closedByTool.at(-1), true, 'AfterTool closed the prompt before the next answer');
    // Quitting after reading the answer (past the 5 s window) closes the
    // turn's own finished alert: its prompt's, or the thread's dated after it.
    const finishedAlert = all[finishedAt].body;
    await until(() => closesOf(finishedAlert).length > 0, 'session end closed the finished alert');
    interactive.push(reason);
  }

  assert.ok(
    calls().every((c) => !c.unexpected),
    'Only expected GreatPing fixture requests',
  );
  assert.ok(
    !existsSync(blocked),
    `Blocked connections: ${existsSync(blocked) ? readFileSync(blocked, 'utf8') : ''}`,
  );
  const sent = JSON.stringify(calls());
  for (const secret of [
    'fixture-private-command',
    'fixture-private-question',
    'native-permission',
    'native-finished',
    'Fixture complete',
  ])
    assert.ok(!sent.includes(secret), 'Prompt content stayed local');

  console.log('setup gemini --remove');
  run(process.execPath, [cli, 'setup', 'gemini', '--remove', '--yes']);
  const removed = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(removed.mcpServers?.greatping, undefined);
  assert.deepEqual(removed.hooks, foreign.hooks);
  assert.deepEqual(removed.model, foreign.model);
  assert.equal(
    JSON.parse(readFileSync(join(config, 'greatping/config.json'), 'utf8')).machineToken,
    'test-token',
  );
  assert.ok(calls().every((c) => !c.unexpected));
  assert.ok(!existsSync(blocked), 'Removal stayed on the recording transport');
  console.log(
    `Verified Gemini CLI ${geminiVersion}: setup (twice) keeping foreign settings and hooks, finished alerts from gemini -p, no permission alert for a call a -p run denies, interactive ${interactive.length ? interactive.join(' and ') : 'not run (python3 missing)'} alerts while the dialog waited, closed by the answer, then finished and session end; no connection beyond loopback and the recording transport${confined ? ' (macOS sandbox: outbound loopback only)' : ''}; removal keeping pairing. Model paths: ${[...new Set(modelPaths)].join(', ')}. No phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
