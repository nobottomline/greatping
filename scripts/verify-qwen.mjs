#!/usr/bin/env node
// Qualifies the Qwen Code hooks against an installed Qwen Code: a disposable
// home, a loopback OpenAI-compatible fixture model and a recording transport.
// Every Node process (Qwen Code and each hook) sends HTTP(S) to anything but
// loopback through a closed proxy port, and the transport records any other
// fetch as unexpected. No model account, GreatPing service or phone is used.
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
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(join(tmpdir(), 'greatping qwen qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const record = join(temporary, 'requests.ndjson');
const project = join(temporary, 'project');
const settingsPath = join(home, '.qwen', 'settings.json');
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(temporary, 'cache'),
  XDG_DATA_HOME: join(temporary, 'data'),
  XDG_STATE_HOME: join(temporary, 'state'),
  // Nothing of Qwen Code's own reaches the network.
  QWEN_TELEMETRY_ENABLED: '0',
  QWEN_USAGE_STATISTICS_ENABLED: '0',
  QWEN_CODE_MODELS_DEV_REFRESH: 'off',
  // Node's HTTP clients and fetch honour these; nothing listens on port 9.
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost',
  NO_COLOR: '1',
  CI: '1',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
};
for (const name of [
  'GREATPING_DISABLE',
  'QWEN_HOME',
  'QWEN_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'NODE_OPTIONS',
  'PWD',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
])
  delete env[name];

const children = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const calls = () =>
  existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
const alerts = (reason) =>
  calls().filter(
    (c) => c.path === '/v1/requests' && c.body?.host === 'qwen-code' && c.body.reason === reason,
  );
/** The service's closes of an alert: its prompt's, or its thread's dated after it. */
const closes = (alert) =>
  calls().filter(
    (c) =>
      c.path === '/v1/requests/resolve' &&
      c.body?.thread === alert?.thread &&
      (c.body.correlation === undefined || c.body.correlation === alert.correlation) &&
      // A closing of the thread's prompts only leaves a turn's finished or error alert.
      (c.body.prompts !== true || ['permission', 'question', 'input'].includes(alert.reason)) &&
      (c.body.before === undefined || alert.at === undefined || alert.at < c.body.before),
  );
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    env,
    cwd: options.cwd ?? temporary,
    input: '',
    encoding: 'utf8',
    timeout: options.timeout ?? 60000,
  });
  if (options.check !== false)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}
function start(command, args, cwd = project) {
  const child = spawn(command, args, { env, cwd, stdio: 'pipe' });
  children.add(child);
  child.once('close', () => children.delete(child));
  return child;
}
// The fixture model answers from this process: runs must not block it.
async function runAsync(command, args, ms = 120000) {
  const child = start(command, args);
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
        timer = setTimeout(() => reject(new Error(`${args.join(' ')} timed out: ${output}`)), ms);
      }),
    ]);
    assert.equal(code, 0, `${args.join(' ')}: ${output}`);
    return output;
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

// One scripted turn per marker: a shell call once, then the model ends.
let modelCalls = 0;
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  modelCalls++;
  const body = JSON.parse(text || '{}');
  const messages = body.messages ?? [];
  const prompt = JSON.stringify(messages.filter((m) => m.role === 'user'));
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  const shell = prompt.includes('native-permission') && tools.includes('run_shell_command');
  const answered = messages.some((m) => m.role === 'tool');
  const message =
    shell && !answered
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `fixture-call-${modelCalls}`,
              type: 'function',
              function: {
                name: 'run_shell_command',
                // A write: Qwen Code approves read-only commands by itself.
                arguments: JSON.stringify({
                  command: 'mkdir fixture-private-command',
                  description: 'Fixture',
                }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Fixture complete.' };
  const finish = message.tool_calls ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion',
        created: 1,
        model: body.model,
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      }),
    );
    return;
  }
  const chunk = (delta, finish_reason, extra = {}) =>
    `data: ${JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
      ...extra,
    })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const { tool_calls, ...rest } = message;
  res.write(
    chunk(
      tool_calls ? { ...rest, tool_calls: tool_calls.map((c, index) => ({ index, ...c })) } : rest,
      null,
    ),
  );
  res.write(chunk({}, finish));
  res.write(
    `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage })}\n\n`,
  );
  res.end('data: [DONE]\n\n');
});

/**
 * Qwen Code driven like its SDK: stream-json in and out, the client
 * answering each `can_use_tool` request. Qwen shows that request where a
 * terminal would show its dialog, so PermissionRequest hooks fire.
 */
async function sdkTurn(qwen, prompt, decide) {
  const child = start(qwen, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--approval-mode',
    'default',
  ]);
  let output = '';
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const write = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
  let asked = 0;
  const result = new Promise((done, fail) => {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', async (line) => {
      output += `${line}\n`;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.type === 'control_request' && message.request?.subtype === 'can_use_tool') {
        asked++;
        try {
          const response = await decide(message.request);
          write({
            type: 'control_response',
            response: { subtype: 'success', request_id: message.request_id, response },
          });
        } catch (error) {
          fail(error);
        }
      }
      if (message.type === 'result') done({ asked, output });
    });
    child.once('close', (code) => fail(new Error(`stream-json run exited ${code}: ${output}`)));
  });
  write({
    type: 'control_request',
    request_id: 'fixture-initialize',
    request: { subtype: 'initialize', hooks: null },
  });
  write({
    type: 'user',
    session_id: '',
    message: { role: 'user', content: prompt },
    parent_tool_use_id: null,
  });
  let timer;
  try {
    return await Promise.race([
      result,
      new Promise((_done, reject) => {
        timer = setTimeout(() => reject(new Error(`stream-json run timed out: ${output}`)), 120000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    await Promise.race([once(child, 'close'), pause(10000)]);
    if (children.has(child)) child.kill('SIGKILL');
  }
}

try {
  for (const path of [home, config, bin, project]) mkdirSync(path, { recursive: true });
  const qwen =
    process.env.GREATPING_TEST_QWEN ||
    spawnSync('/usr/bin/which', ['qwen'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(qwen, 'Install Qwen Code or set GREATPING_TEST_QWEN.');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(qwen, join(bin, 'qwen'));
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run(qwen, ['--version']).stdout.trim();
  assert.match(version, /^\d+\.\d+\.\d+/, `qwen --version: ${version}`);

  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${model.address().port}/v1`;
  // The user's own settings, which setup and removal must keep.
  const own = {
    // Qwen Code adds its settings version when it starts; written up front.
    $version: 4,
    general: { enableAutoUpdate: false },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
    model: { name: 'fixture-model', catalogRefresh: false },
    security: { auth: { selectedType: 'openai' } },
    tools: { approvalMode: 'default' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] },
  };
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(own, null, 2));
  env.OPENAI_BASE_URL = endpoint;
  env.OPENAI_API_KEY = 'fixture';
  env.OPENAI_MODEL = 'fixture-model';

  run(process.execPath, [cli, 'setup', 'qwen', '--yes']);
  run(process.execPath, [cli, 'setup', 'qwen', '--yes']);
  const status = JSON.parse(
    run(process.execPath, [cli, 'status', '--json'], { check: false }).stdout,
  );
  assert.deepEqual(
    status.integrations.find((host) => host.id === 'qwen-code'),
    {
      id: 'qwen-code',
      hooks: 'ok',
      finished: true,
      mcp: true,
      skill: true,
      lastHookAt: null,
    },
  );
  // Pair only to the recording transport; every hook child inherits it.
  writeFileSync(
    join(config, 'greatping/config.json'),
    JSON.stringify({
      apiUrl: 'https://api.greatping.com',
      machineId: 'test-machine',
      machineToken: 'test-token',
    }),
  );
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(join(config, 'greatping/hook-state/report.seen'), '');
  const fetchFixture = join(root, 'apps/cli/test/fixtures/hook-fetch.mjs');
  const transport = join(temporary, 'transport.mjs');
  writeFileSync(
    transport,
    `const original = globalThis.fetch;
await import(${JSON.stringify(pathToFileURL(fetchFixture).href)});
const recorded = globalThis.fetch;
globalThis.fetch = async (url, options) =>
  new URL(url).hostname === '127.0.0.1' ? original(url, options) : recorded(url, options);`,
  );
  env.NODE_OPTIONS = `--import=${pathToFileURL(transport).href}`;

  console.log(`Qwen Code ${version}: qwen -p, a finished turn`);
  await runAsync(qwen, ['-p', 'native-finished', '--approval-mode', 'default']);
  await until(() => alerts('finished').length === 1, 'finished alert after -p');

  console.log('qwen -p with a shell call it denies by itself');
  await runAsync(qwen, ['-p', 'native-permission', '--approval-mode', 'default']);
  await until(() => alerts('finished').length === 2, 'second finished alert');
  await pause(2500);
  assert.ok(!existsSync(join(project, 'fixture-private-command')), '-p denied the call');
  assert.equal(alerts('permission').length, 0, '-p denies before PermissionRequest; no alert');

  for (const decision of ['allow', 'deny']) {
    console.log(
      `stream-json: a shell call the client ${decision === 'allow' ? 'approves' : 'denies'}`,
    );
    const before = alerts('permission').length;
    let opened;
    const turn = await sdkTurn(qwen, 'native-permission', async (request) => {
      assert.equal(request.tool_name, 'run_shell_command');
      // The dialog is open: its alert goes out after the 1.5 s hold.
      await until(() => alerts('permission').length === before + 1, 'permission alert');
      opened = alerts('permission').at(-1).body;
      return decision === 'allow'
        ? { behavior: 'allow', updatedInput: request.input }
        : { behavior: 'deny', message: 'Denied by the fixture' };
    });
    assert.equal(turn.asked, 1, `one can_use_tool request: ${turn.output}`);
    assert.equal(existsSync(join(project, 'fixture-private-command')), decision === 'allow');
    rmSync(join(project, 'fixture-private-command'), { recursive: true, force: true });
    // GreatPing's MCP tools and skill reach the session.
    const init = turn.output
      .split('\n')
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find((message) => message?.type === 'system' && message.subtype === 'init');
    assert.ok(init?.tools.includes('mcp__greatping__ask_user'), 'MCP tools are offered');
    assert.ok(
      init.mcp_servers.some(
        (server) => server.name === 'greatping' && server.status === 'connected',
      ),
    );
    assert.ok(init.slash_commands.includes('greatping'), 'the skill is loaded');
    await until(() => closes(opened).length > 0, `${decision}: close correlates`);
  }

  // A prompt answered at once (an SDK client that decides itself) never alerts.
  console.log('stream-json: a call the client approves at once');
  const quick = alerts('permission').length;
  await sdkTurn(qwen, 'native-permission', async (request) => ({
    behavior: 'allow',
    updatedInput: request.input,
  }));
  await pause(2500);
  assert.equal(alerts('permission').length, quick, 'an immediate answer sends nothing');

  assert.ok(
    calls().every((c) => !c.unexpected),
    `Only expected GreatPing fixture requests: ${JSON.stringify(calls().filter((c) => c.unexpected))}`,
  );
  const sent = JSON.stringify(calls());
  for (const secret of ['fixture-private-command', project])
    assert.ok(!sent.includes(secret), 'Prompt content and paths stayed local');

  // The transport stays: removal reports to the service, which it refuses
  // locally; that report is the only request outside the alert routes.
  const before = calls().length;
  run(process.execPath, [cli, 'setup', 'qwen', '--remove', '--yes']);
  const removal = calls().slice(before);
  assert.ok(
    removal.every(
      (c) =>
        c.method === 'PATCH' &&
        c.origin === 'https://api.greatping.com' &&
        c.path === '/v1/machine/me',
    ),
    `Only the removal's own report: ${JSON.stringify(removal)}`,
  );
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, 'utf8')), own);
  assert.equal(
    JSON.parse(readFileSync(join(config, 'greatping/config.json'), 'utf8')).machineToken,
    'test-token',
  );
  console.log(
    `Verified Qwen Code ${version}: setup twice, -p finished turns, no alert for calls -p denies, approval alerts from SDK (stream-json) dialogs closed after approval and after denial, none for an immediate answer, removal restoring the user's settings and keeping the pairing. Fixture transport only; no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
