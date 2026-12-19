#!/usr/bin/env node
// Qualifies the Antigravity integration against a real Antigravity CLI (`agy`)
// offline: a disposable home, the Gemini API served by a loopback fixture
// (`modelProvider: "gemini"` with GOOGLE_GEMINI_BASE_URL, which needs no
// Google sign-in) and a recording GreatPing transport. Every other connection
// is refused, so no Google endpoint, model account, GreatPing service or
// phone is used. The binary is GREATPING_TEST_AGY, or `agy` on PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const which = (name) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path));
const agy = process.env.GREATPING_TEST_AGY || which('agy');
if (!agy) {
  console.error(
    'Install the Antigravity CLI (https://antigravity.google/docs/install), or set GREATPING_TEST_AGY to its binary.',
  );
  process.exit(1);
}
const temporary = mkdtempSync(join(tmpdir(), 'greatping antigravity qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const record = join(temporary, 'requests.ndjson');
const blocked = join(temporary, 'blocked.log');
const foreignRuns = join(temporary, 'foreign-hook.log');
const project = join(temporary, 'project');
const customizations = join(home, '.gemini', 'config');
const plugin = join(customizations, 'plugins', 'greatping');
const mcpFile = join(customizations, 'mcp_config.json');
const cliData = join(home, '.gemini', 'antigravity-cli');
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
  // A Gemini API key with a loopback base URL: no Google sign-in.
  GEMINI_API_KEY: 'fixture-key',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
  GREATPING_TEST_BLOCKED: blocked,
  // Pinned by the test transport (hook-fetch.mjs): nobody is at the computer.
  GREATPING_TEST_PRESENCE: 'away',
};
// On macOS every process the harness starts (agy, its hooks and MCP server,
// the CLI) runs in a sandbox that allows outbound connections to loopback
// only; the preload below refuses the rest in every Node process too.
const SANDBOX = '/usr/bin/sandbox-exec';
const confined =
  process.platform === 'darwin' && existsSync(SANDBOX) && !process.env.GREATPING_TEST_NO_SANDBOX;
// Elsewhere only Node processes are guarded; agy itself could reach the
// network, so running unconfined is an explicit choice.
if (!confined && !process.env.GREATPING_TEST_NO_SANDBOX) {
  console.error(
    'This harness confines Antigravity with macOS sandbox-exec. Elsewhere, set GREATPING_TEST_NO_SANDBOX=1 to run with the Node preload guard only.',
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
    (c) => c.path === '/v1/requests' && c.body?.host === 'antigravity' && c.body.reason === reason,
  );
/** The service's closes of an alert: its prompt's, or its thread's dated after it. */
const closesOf = (alert) =>
  calls().filter(
    (c) =>
      c.path === '/v1/requests/resolve' &&
      c.body?.thread === alert?.thread &&
      (c.body.correlation === undefined || c.body.correlation === alert.correlation) &&
      (c.body.prompts !== true || ['permission', 'question', 'input'].includes(alert.reason)) &&
      (c.body.before === undefined || alert.at === undefined || alert.at < c.body.before),
  );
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
async function runAsync(args, ms = 120000) {
  const child = spawn(...confine(join(bin, 'agy'), args), { env, cwd: project, stdio: 'pipe' });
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
async function until(predicate, label, ms = 30000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (await predicate()) return;
    await pause(100);
  }
  throw new Error(`Timed out: ${label}`);
}

// The Gemini API as agy uses it: one scripted turn per marker. A tool is
// called once; after its response the model ends the turn.
const modelPaths = [];
/** Every model request's body, to read what agy offered the model. */
const requests = [];
/** Per tool response: what agy answered the model (a denial would show here). */
const toolResponses = [];
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const url = new URL(req.url, 'http://fixture');
  modelPaths.push(url.pathname);
  const body = JSON.parse(text || '{}');
  requests.push(body);
  const answer = (parts) => ({
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    modelVersion: 'fixture',
  });
  if (url.pathname.endsWith(':countTokens')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ totalTokens: 10 }));
    return;
  }
  // The turn's own message (agy wraps it in <USER_REQUEST>) and what came
  // after it: an earlier turn's marker in the history decides nothing.
  const contents = body.contents ?? [];
  const index = contents.findLastIndex((c) =>
    (c.parts ?? []).some((part) => String(part.text ?? '').includes('<USER_REQUEST>')),
  );
  const prompts = JSON.stringify(contents[index] ?? {});
  const responses = contents
    .slice(index + 1)
    .flatMap((c) => c.parts ?? [])
    .filter((part) => part.functionResponse);
  if (url.pathname.endsWith(':streamGenerateContent'))
    toolResponses.push(...responses.map((part) => part.functionResponse));
  // A model error ends the turn with terminationReason ERROR.
  if (prompts.includes('native-error') && url.pathname.endsWith(':streamGenerateContent')) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({ error: { code: 400, message: 'fixture', status: 'INVALID_ARGUMENT' } }),
    );
    return;
  }
  const call =
    prompts.includes('native-question') && responses.length === 0
      ? {
          functionCall: {
            name: 'ask_question',
            args: {
              questions: [{ question: 'fixture-private-question', options: ['Alpha', 'Beta'] }],
            },
          },
        }
      : null;
  const parts = [call ?? { text: 'Fixture complete.' }];
  if (url.pathname.endsWith(':generateContent')) {
    // Auxiliary calls (titles, summaries) get a plain answer.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer([{ text: 'Fixture' }])));
    return;
  }
  if (!url.pathname.endsWith(':streamGenerateContent')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 404, message: 'fixture', status: 'NOT_FOUND' } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify(answer(parts))}\r\n\r\n`);
});

/**
 * Drives agy's terminal UI through a pseudo-terminal, answering the terminal
 * queries it sends at start. A question is answered with Enter (its first
 * option); then the next message is sent in the same conversation.
 */
const driver = String.raw`
import os, pty, re, select, sys, time, json
record, argv = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
screen = b''
answered = 0
def respond():
    global answered
    for m in re.finditer(rb'\x1b\[>0?c|\x1b\[0?c|\x1b\[6n|\x1b\]1[01];\?(\x07|\x1b\\)|\x1b\[\?u|\x1b\[1[468]t|\x1bP\+q[0-9a-fA-F;]*\x1b\\|\x1b\[\?[0-9]+\$p', screen[answered:]):
        q = m.group(0)
        if q.startswith(b'\x1b[>'): os.write(fd, b'\x1b[>1;10;0c')
        elif q in (b'\x1b[c', b'\x1b[0c'): os.write(fd, b'\x1b[?62;22c')
        elif q == b'\x1b[6n': os.write(fd, b'\x1b[1;1R')
        elif q.startswith(b'\x1b]10'): os.write(fd, b'\x1b]10;rgb:ffff/ffff/ffff\x1b\\')
        elif q.startswith(b'\x1b]11'): os.write(fd, b'\x1b]11;rgb:0000/0000/0000\x1b\\')
        elif q == b'\x1b[?u': os.write(fd, b'\x1b[?0u')
        elif q == b'\x1b[14t': os.write(fd, b'\x1b[4;800;1200t')
        elif q == b'\x1b[16t': os.write(fd, b'\x1b[6;20;10t')
        elif q == b'\x1b[18t': os.write(fd, b'\x1b[8;40;120t')
        elif q.startswith(b'\x1b[?') and q.endswith(b'$p'): os.write(fd, b'\x1b[?' + q[3:-2] + b';2$y')
        elif q.startswith(b'\x1bP+q'): os.write(fd, b'\x1bP0+r\x1b\\')
    answered = len(screen)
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
            respond()
    return True
def text():
    return re.sub(r'\x1b(\[[0-9;?<>=]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()][0-9A-Za-z]|[=>78DEMc])', '', screen.decode('utf8', 'replace'))
def wait_screen(needle, seconds, start=0):
    end = time.time() + seconds
    while time.time() < end:
        if needle in text()[start:]:
            return True
        if not read(0.2):
            return False
    return False
def count(reason):
    try:
        lines = [json.loads(l) for l in open(record) if l.strip()]
    except FileNotFoundError:
        lines = []
    return len([l for l in lines if l.get('path') == '/v1/requests' and (l.get('body') or {}).get('reason') == reason])
def wait_record(reason, total, seconds):
    end = time.time() + seconds
    while time.time() < end:
        read(0.2)
        if count(reason) >= total:
            return True
    return False
def fail(message):
    lines = [line for line in text().split('\n') if line.strip()]
    sys.stderr.write(message + '\n' + '\n'.join(lines[-60:]) + '\n')
    os.kill(pid, 9)
    sys.exit(1)
def send(line):
    os.write(fd, line.encode())
    read(0.5)
    os.write(fd, b'\r')
if not wait_screen('for shortcuts', 60): fail('no prompt')
questions, finished = count('question'), count('finished')
mark = len(text())
send('native-question')
if not wait_screen('Question 1/1', 60, mark): fail('no question')
if not wait_record('question', questions + 1, 20): fail('no question alert while it waited')
# Enter takes the first option.
os.write(fd, b'\r')
if not wait_record('finished', finished + 1, 20): fail('no finished alert after the answer')
# The next message, in the same conversation, after reading the answer.
read(3)
send('native-finished')
if not wait_record('finished', finished + 2, 30): fail('no finished alert for the next turn')
read(2)
os.kill(pid, 9)
os.waitpid(pid, 0)
`;

try {
  for (const path of [home, config, bin, project, env.TMPDIR, cliData])
    mkdirSync(path, { recursive: true });
  for (const [name, target] of [
    ['node', process.execPath],
    ['agy', agy],
  ])
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${JSON.stringify(target)} "$@"\n`, {
      mode: 0o755,
    });
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run(join(bin, 'agy'), ['--version']).stdout.trim();
  console.log(`Antigravity CLI ${version}`);

  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  // The Gemini API key provider, a trusted project and onboarding done, as
  // the CLI records them after its first start.
  json(join(cliData, 'settings.json'), {
    modelProvider: 'gemini',
    // As agy records it: the real path (macOS's temporary folder is a link).
    trustedWorkspaces: [...new Set([project, realpathSync(project)])],
  });
  json(join(cliData, 'cache', 'onboarding.json'), {
    consumerOnboardingComplete: true,
    enterpriseOnboardingComplete: false,
    onboardingComplete: true,
  });
  // The user's own customizations, which setup and removal must keep: a hook
  // (that must keep running next to GreatPing's), a disabled server in the
  // file agy creates, another plugin and the skill copy other agents share.
  // The user's Stop hook asks the agent to continue once ("run the tests
  // first") in turns that say native-continue.
  const continueOnce = join(temporary, 'continue-once.mjs');
  writeFileSync(
    continueOnce,
    `let text = '';
for await (const chunk of process.stdin) text += chunk;
const event = JSON.parse(text);
const again = String(event.lastUserInput).includes('native-continue') && !event.executionNum;
process.stdout.write(JSON.stringify(again ? { decision: 'continue', reason: 'Run the tests first.' } : {}));
`,
  );
  const foreignHooks = {
    'user-audit': {
      PreToolUse: [
        {
          matcher: 'ask_question',
          hooks: [{ type: 'command', command: `printf x >> ${JSON.stringify(foreignRuns)}` }],
        },
      ],
    },
    'user-tests': {
      Stop: [{ type: 'command', command: `node ${JSON.stringify(continueOnce)}` }],
    },
  };
  json(join(customizations, 'hooks.json'), foreignHooks);
  const foreignServers = { mcpServers: { docs: { command: 'docs-server', disabled: true } } };
  json(mcpFile, foreignServers);
  json(join(customizations, 'plugins', 'audit', 'plugin.json'), { name: 'audit' });
  const shared = join(home, '.agents', 'skills', 'greatping');
  mkdirSync(shared, { recursive: true });
  writeFileSync(
    join(shared, 'SKILL.md'),
    '---\nname: greatping\ndescription: fixture-shared-copy\n---\nShared copy.\n',
  );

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

  console.log('setup antigravity (twice)');
  run(process.execPath, [cli, 'setup', 'antigravity', '--yes']);
  const second = run(process.execPath, [cli, 'setup', 'antigravity', '--yes']);
  assert.match(second.stderr, /No changes needed/);
  assert.deepEqual(
    JSON.parse(readFileSync(join(customizations, 'hooks.json'), 'utf8')),
    foreignHooks,
  );
  const servers = JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers;
  assert.deepEqual(servers.docs, foreignServers.mcpServers.docs);
  assert.ok(servers.greatping, 'MCP server registered');
  const status = JSON.parse(
    run(process.execPath, [cli, 'status', '--json'], { check: false }).stdout,
  );
  // (Codex and Gemini CLI show up as well: the shared copy is their skill.)
  const reported = status.integrations.find((h) => h.id === 'antigravity');
  assert.deepEqual(
    [reported?.hooks, reported?.finished, reported?.mcp, reported?.skill],
    ['ok', true, true, true],
  );

  console.log('agy discovers the plugin, its hooks and the MCP server offline');
  const listed = JSON.parse(run(join(bin, 'agy'), ['plugin', 'list', '--json']).stdout);
  const own = listed.find((p) => p.name === 'greatping');
  assert.equal(own?.enabled, true, JSON.stringify(listed));
  assert.deepEqual(own.hooks, ['greatping']);
  assert.ok(listed.some((p) => p.name === 'audit'));
  const validation = JSON.parse(
    run(join(bin, 'agy'), ['plugin', 'validate', '--strict', '--json', plugin]).stdout,
  );
  assert.deepEqual(
    validation.findings.filter((f) => f.severity !== 'note'),
    [],
    'the plugin validates strictly',
  );
  assert.match(run(join(bin, 'agy'), ['mcp', 'list']).stdout, /greatping\s+stdio\s+enabled/);

  // Pair only to the recording transport; every hook child inherits it, and
  // agy itself reaches nothing but the loopback model.
  json(join(config, 'greatping/config.json'), {
    apiUrl: 'https://api.greatping.com',
    machineId: 'test-machine',
    machineToken: 'test-token',
  });
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(join(config, 'greatping/hook-state/report.seen'), '');
  const doctor = run(process.execPath, [cli, 'doctor'], { check: false });
  assert.match(doctor.stderr, /Antigravity\n(?:.*\n)*?\s+Alerts\s+✔ on/, doctor.stderr);

  console.log('agy -p: a finished turn');
  let result = await runAsync(['-p', 'native-finished']);
  assert.equal(result.code, 0, result.output);
  await until(() => alerts('finished').length === 1, 'finished alert from agy -p');
  // The model was offered GreatPing's MCP server and the skill, once, from
  // Antigravity's own folder (it takes precedence over the ~/.agents copy).
  const prompt = JSON.stringify(requests.find((r) => r.systemInstruction)?.systemInstruction);
  assert.match(prompt, /# greatping\\n/, 'the MCP server is listed');
  assert.match(prompt, /notify/);
  const skills = prompt.match(/- greatping \([^)]*\)/g) ?? [];
  assert.equal(skills.length, 1, `the skill is listed once: ${skills}`);
  assert.ok(skills[0].includes(join('.gemini', 'config', 'skills', 'greatping')));
  assert.ok(!prompt.includes('fixture-shared-copy'));

  console.log('agy -p: a question it skips at once');
  const finishedBefore = alerts('finished').length;
  const responsesBefore = toolResponses.length;
  result = await runAsync(['-p', 'native-question']);
  assert.equal(result.code, 0, result.output);
  await until(
    () => alerts('finished').length > finishedBefore,
    'finished alert after the question',
  );
  // GreatPing's PreToolUse hook made no decision: agy asked as it would
  // without it (and a -p run skips the question), never "denied by hook".
  const skipped = toolResponses.slice(responsesBefore).find((r) => r.name === 'ask_question');
  assert.match(JSON.stringify(skipped?.response), /User Skipped/, JSON.stringify(skipped));
  assert.ok(existsSync(foreignRuns), 'the user’s own hook still ran');
  await pause(2500);
  assert.equal(alerts('question').length, 0, 'a question skipped within the hold never alerts');

  console.log('agy -p: a turn that fails on the model');
  result = await runAsync(['-p', 'native-error']);
  assert.notEqual(result.code, 0);
  await until(() => alerts('error').length === 1, 'error alert');

  console.log('agy -p: a turn the user’s Stop hook continues once');
  const beforeContinue = alerts('finished').length;
  result = await runAsync(['-p', 'native-continue']);
  assert.equal(result.code, 0, result.output);
  await until(() => alerts('finished').length > beforeContinue, 'the real end alerts');
  // The first stop's alert waited; the continuation's model call closed it
  // before it was sent. Only the real end's alert exists, and stays.
  await pause(4000);
  const continued = alerts('finished').slice(beforeContinue);
  assert.equal(continued.length, 1, JSON.stringify(continued));
  assert.equal(closesOf(continued[0].body).length, 0, 'the real end stays open');

  let interactive = 'not run (python3 missing)';
  if (spawnSync('python3', ['--version']).status === 0) {
    console.log('interactive: a question answered at the computer, then the next message');
    const before = calls().length;
    const script = join(temporary, 'drive.py');
    writeFileSync(script, driver);
    const driven = spawn(...confine('python3', ['-I', script, record, join(bin, 'agy')]), {
      env: { ...env, COLUMNS: '120', LINES: '40' },
      cwd: project,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.add(driven);
    let failure = '';
    driven.stderr.on('data', (chunk) => {
      failure += chunk;
    });
    const timer = setTimeout(() => driven.kill('SIGKILL'), 240000);
    const [code] = await once(driven, 'close');
    clearTimeout(timer);
    children.delete(driven);
    assert.equal(code, 0, `interactive: ${failure}`);
    const fresh = calls().slice(before);
    const opened = fresh.find((c) => c.body?.reason === 'question')?.body;
    assert.ok(opened, 'question alert');
    const finished = fresh.filter((c) => c.path === '/v1/requests' && c.body.reason === 'finished');
    assert.equal(finished.length, 2);
    assert.equal(finished[0].body.thread, opened.thread);
    // The answer (PostToolUse) closed the question before the turn ended.
    const closedAt = fresh.findIndex(
      (c) => c.path === '/v1/requests/resolve' && c.body.correlation === opened.correlation,
    );
    assert.ok(closedAt >= 0 && closedAt < fresh.indexOf(finished[0]), 'answer closed the question');
    // The next message (the first model call of its execution) closed the
    // first turn's finished alert.
    await until(() => closesOf(finished[0].body).length > 0, 'next message closed the turn');
    assert.equal(finished[1].body.thread, opened.thread, 'one conversation, one thread');
    interactive =
      'question alerted while it waited, closed by the answer; finished alert closed by the next message';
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
    'fixture-private-question',
    'native-question',
    'native-finished',
    'native-error',
    'native-continue',
    'Run the tests first',
    'Fixture complete',
    project,
  ])
    assert.ok(!sent.includes(secret), 'Prompt content stayed local');

  console.log('setup antigravity --remove');
  run(process.execPath, [cli, 'setup', 'antigravity', '--remove', '--yes']);
  assert.equal(existsSync(plugin), false);
  assert.equal(existsSync(join(customizations, 'skills', 'greatping')), false);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, 'utf8')), foreignServers);
  assert.deepEqual(
    JSON.parse(readFileSync(join(customizations, 'hooks.json'), 'utf8')),
    foreignHooks,
  );
  assert.ok(existsSync(join(shared, 'SKILL.md')), 'the shared copy was not GreatPing’s to remove');
  const after = JSON.parse(run(join(bin, 'agy'), ['plugin', 'list', '--json']).stdout);
  assert.deepEqual(
    after.map((p) => p.name),
    ['audit'],
  );
  assert.equal(
    JSON.parse(readFileSync(join(config, 'greatping/config.json'), 'utf8')).machineToken,
    'test-token',
  );
  assert.ok(calls().every((c) => !c.unexpected));
  assert.ok(!existsSync(blocked), 'Removal stayed on the recording transport');
  console.log(
    `Verified Antigravity CLI ${version}: setup (twice) keeping the user's hooks, servers, plugin and shared skill; agy lists the plugin enabled with its hooks, validates it strictly and lists the MCP server; the model sees GreatPing's MCP tools and the skill once; agy -p finished and error alerts; a turn the user's Stop hook continues alerts once, at its real end; a question agy -p skips never alerts and is not denied by GreatPing's hook; interactive: ${interactive}; no connection beyond loopback and the recording transport${confined ? ' (macOS sandbox: outbound loopback only)' : ''}; removal keeping pairing. Model paths: ${[...new Set(modelPaths)].join(', ')}. No Google sign-in, no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
