#!/usr/bin/env node
// Qualifies GreatPing's Claude Code hooks against the installed `claude`:
// disposable homes, a loopback fixture of the Messages API and a recording
// transport. No Anthropic account, GreatPing service or phone is used.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(join(tmpdir(), 'greatping claude qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const project = join(temporary, 'project');
const record = join(temporary, 'requests.ndjson');
const env = {
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(temporary, 'cache'),
  XDG_DATA_HOME: join(temporary, 'data'),
  XDG_STATE_HOME: join(temporary, 'state'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  // The fixture is the only model; nothing else leaves the computer.
  ANTHROPIC_API_KEY: 'fixture',
  DISABLE_TELEMETRY: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  NO_COLOR: '1',
  CI: '1',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
};
const children = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const json = (file, value) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
};
const calls = () =>
  existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
const alerts = (reason) =>
  calls().filter(
    (c) => c.path === '/v1/requests' && c.body?.host === 'claude-code' && c.body.reason === reason,
  );
function run(command, args) {
  const result = spawnSync(command, args, {
    env,
    cwd: project,
    input: '',
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.stdout;
}
// The fixture model answers from this process: runs must not block it.
async function claudeRun(prompt, ms = 120000) {
  const child = spawn('claude', ['-p', prompt, '--output-format', 'text'], {
    env,
    cwd: project,
    stdio: 'pipe',
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  child.stdin.end();
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  let timer;
  try {
    const [code] = await Promise.race([
      once(child, 'close'),
      new Promise((_done, reject) => {
        timer = setTimeout(() => reject(new Error(`claude -p timed out: ${output}`)), ms);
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

// A Messages API stream: one tool call while the turn has none, then text.
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [type, data] of events)
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
};
// Whether the model was told that a tool call was denied for permission.
let deniedSeen = false;
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  if (!req.url.startsWith('/v1/messages') || req.method !== 'POST') {
    res.writeHead(404).end();
    return;
  }
  const body = JSON.parse(text || '{}');
  if (req.url.startsWith('/v1/messages/count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ input_tokens: 10 }));
    return;
  }
  const conversation = JSON.stringify(body.messages ?? []);
  if (conversation.includes('native-api-error')) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'fixture' },
      }),
    );
    return;
  }
  const offersBash = (body.tools ?? []).some((tool) => tool.name === 'Bash');
  const answered = conversation.includes('tool_result');
  if (answered && /permission/i.test(conversation)) {
    deniedSeen = true;
    // The turn goes on past the 1.5 s hold: only the batch hook's close, not
    // the turn's end, can then keep the approval alert from being sent.
    await new Promise((done) => setTimeout(done, 3000));
  }
  const wantsTool =
    (conversation.includes('native-permission') || conversation.includes('native-write')) &&
    offersBash &&
    !answered;
  const writes = conversation.includes('native-write');
  const start = {
    message: {
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      model: body.model ?? 'fixture',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  };
  if (wantsTool)
    sse(res, [
      ['message_start', start],
      [
        'content_block_start',
        {
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_fixture',
            name: writes ? 'Write' : 'Bash',
            input: {},
          },
        },
      ],
      [
        'content_block_delta',
        {
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify(
              writes
                ? { file_path: join(project, 'fixture-private.txt'), content: 'fixture-private' }
                : { command: 'touch fixture-private-file', description: 'Fixture' },
            ),
          },
        },
      ],
      ['content_block_stop', { index: 0 }],
      [
        'message_delta',
        { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
      ],
      ['message_stop', {}],
    ]);
  else
    sse(res, [
      ['message_start', start],
      ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
      [
        'content_block_delta',
        { index: 0, delta: { type: 'text_delta', text: 'Fixture complete.' } },
      ],
      ['content_block_stop', { index: 0 }],
      [
        'message_delta',
        { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
      ],
      ['message_stop', {}],
    ]);
});

try {
  for (const path of [home, config, bin, project, env.CLAUDE_CONFIG_DIR])
    mkdirSync(path, { recursive: true });
  const claude = spawnSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(claude, 'Install Claude Code before this qualification.');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(claude, join(bin, 'claude'));
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run('claude', ['--version']).trim();

  run(process.execPath, [cli, 'setup', 'claude', '--finished', '--yes']);
  run(process.execPath, [cli, 'setup', 'claude', '--finished', '--yes']);
  const hooks = JSON.parse(
    readFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'),
  ).hooks;
  for (const event of ['PermissionRequest', 'PostToolBatch', 'StopFailure', 'Stop'])
    assert.ok(hooks[event], `${event} hook installed`);

  // A user's own handler beside GreatPing's: it proves which events the host
  // ran, and removal must keep it.
  const seenLog = join(temporary, 'events.log');
  const logger = join(temporary, 'log-event.mjs');
  writeFileSync(
    logger,
    `import {appendFileSync} from 'node:fs';
let text = ''; for await (const chunk of process.stdin) text += chunk;
const event = JSON.parse(text);
appendFileSync(${JSON.stringify(seenLog)}, event.hook_event_name + ' ' + event.session_id + '\\n');`,
  );
  {
    const file = join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    for (const event of ['PermissionRequest', 'PostToolBatch', 'Stop', 'SessionEnd'])
      settings.hooks[event][0].hooks.push({
        type: 'command',
        command: process.execPath,
        args: [logger],
      });
    writeFileSync(file, JSON.stringify(settings, null, 2));
  }
  const ran = () =>
    existsSync(seenLog)
      ? readFileSync(seenLog, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split(' ')[0])
      : [];
  const sessionOf = (event) =>
    readFileSync(seenLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.split(' '))
      .filter(([name]) => name === event)
      .at(-1)?.[1];
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  json(join(config, 'greatping/config.json'), {
    apiUrl: 'https://api.greatping.com',
    machineId: 'test-machine',
    machineToken: 'test-token',
  });
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(join(config, 'greatping/hook-state/report.seen'), '');
  const transport = join(temporary, 'transport.mjs');
  writeFileSync(
    transport,
    `const original = globalThis.fetch;
await import(${JSON.stringify(pathToFileURL(join(root, 'apps/cli/test/fixtures/hook-fetch.mjs')).href)});
const recorded = globalThis.fetch;
globalThis.fetch = (url, options) => new URL(url).hostname === '127.0.0.1'
  ? original(url, options) : recorded(url, options);`,
  );
  env.NODE_OPTIONS = `--import=${pathToFileURL(transport).href}`;

  console.log(`${version}: claude -p with a call the run denies`);
  const permission = await claudeRun('native-permission');
  assert.equal(permission.code, 0, permission.output);
  await until(() => alerts('finished').length === 1, 'finished alert');
  await pause(3000);
  assert.ok(deniedSeen, 'the run asked for permission and denied the call');
  for (const event of ['PermissionRequest', 'PostToolBatch', 'Stop', 'SessionEnd'])
    assert.ok(ran().includes(event), `Claude Code ran ${event}`);
  assert.equal(alerts('permission').length, 0, 'a call claude -p denies never alerts');

  // Claude Code 2.1.331 ends a `-p` run on an API error with SessionEnd only:
  // neither Stop nor StopFailure fires, so no turn-end alert is sent.
  // Another tool, whose input the permission check and the batch report
  // may spell differently: the close must still find the opening.
  console.log('claude -p with a Write the run denies');
  const write = await claudeRun('native-write');
  assert.equal(write.code, 0, write.output);
  await until(() => alerts('finished').length === 2, 'Write turn finished');
  await pause(3000);
  assert.equal(alerts('permission').length, 0, 'a Write claude -p denies never alerts');
  assert.ok(!existsSync(join(project, 'fixture-private.txt')), 'the run denied the write');
  // The CLI's own identity code names the Write's permission opening: a close
  // recorded under that name is the batch hook's match, not the turn's end.
  const writeSession = sessionOf('PostToolBatch');
  const input = { file_path: join(project, 'fixture-private.txt'), content: 'fixture-private' };
  const raw = JSON.stringify([
    'tool',
    'Write',
    JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => (a < b ? -1 : 1)))),
  ]);
  const names = spawnSync(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      join(root, 'apps/cli/test/ts-resolve.mjs'),
      '--input-type=module',
      '-e',
      `import { correlationId, threadId, loadSettings } from ${JSON.stringify(pathToFileURL(join(root, 'apps/cli/src/identity.ts')).href)};
const { secret } = loadSettings();
console.log(JSON.stringify([threadId('claude-code', ${JSON.stringify(writeSession)}, secret), correlationId('claude-code', ${JSON.stringify(writeSession)}, ${JSON.stringify(raw)}, secret)]));`,
    ],
    { env: { ...env, NODE_OPTIONS: '' }, encoding: 'utf8' },
  );
  assert.equal(names.status, 0, names.stderr);
  const [thread, correlation] = JSON.parse(names.stdout);
  assert.ok(
    existsSync(join(config, 'greatping/hook-state/claude', `${thread}.closed`, correlation)),
    "the batch hook closed the Write's permission opening",
  );

  console.log('claude -p ending on an API error');
  const finished = alerts('finished').length;
  const failed = await claudeRun('native-api-error');
  assert.match(failed.output, /API Error/);
  await pause(3000);
  assert.equal(alerts('finished').length, finished, 'a failed run is not a finished one');

  assert.ok(
    calls().every((c) => !c.unexpected),
    'Only expected GreatPing fixture requests',
  );
  assert.ok(!JSON.stringify(calls()).includes('fixture-private'), 'Prompt content stayed local');
  delete env.NODE_OPTIONS;
  run(process.execPath, [cli, 'setup', 'claude', '--remove', '--yes']);
  const left = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  assert.ok(!JSON.stringify(left).includes('apps/cli/dist'), 'GreatPing hooks removed');
  assert.ok(JSON.stringify(left).includes('log-event.mjs'), "the user's own hooks kept");
  console.log(
    `Verified ${version}: setup, a claude -p approval the run denies without an alert (PermissionRequest closed by PostToolBatch), its finished turn, no finished alert for an API error, and removal. Fixture model and transport only; no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
