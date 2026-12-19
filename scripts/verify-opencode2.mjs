#!/usr/bin/env node
// Qualifies the OpenCode 2 adapter against the installed OpenCode 2 binary:
// disposable homes, a loopback fixture model and a recording transport. No
// model account, GreatPing service, background service or phone is used.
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
const temporary = mkdtempSync(join(tmpdir(), 'greatping opencode2 qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const record = join(temporary, 'requests.ndjson');
const projects = { a: join(temporary, 'project a'), b: join(temporary, 'project b') };
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(temporary, 'cache'),
  XDG_DATA_HOME: join(temporary, 'data'),
  XDG_STATE_HOME: join(temporary, 'state'),
  OPENCODE_CONFIG_DIR: join(config, 'opencode'),
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_SHARE: '1',
  NO_COLOR: '1',
  CI: '1',
  // The shared fixture server and its clients authenticate like the service.
  OPENCODE_PASSWORD: 'fixture-server-password',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
};
// OpenCode 2 rejects an empty inline config and takes its directory from PWD.
for (const name of ['GREATPING_DISABLE', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'PWD'])
  delete env[name];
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
    (c) => c.path === '/v1/requests' && c.body?.host === 'opencode' && c.body.reason === reason,
  );
function run(command, args, options = {}) {
  const cwd = options.cwd ?? temporary;
  const result = spawnSync(command, args, {
    env: { ...env, PWD: cwd },
    cwd,
    // `opencode run` reads a piped stdin into the message until EOF.
    input: '',
    encoding: 'utf8',
    timeout: options.timeout ?? 60000,
  });
  if (options.check !== false)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}
// The fixture model answers from this process: runs must not block it.
async function runAsync(command, args, cwd, ms = 90000) {
  const child = start(command, args, cwd);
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
function start(command, args, cwd = temporary) {
  const child = spawn(command, args, { env: { ...env, PWD: cwd }, cwd, stdio: 'pipe' });
  children.add(child);
  child.once('close', () => children.delete(child));
  return child;
}
async function until(predicate, label, ms = 30000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (await predicate()) return;
    await pause(100);
  }
  throw new Error(`Timed out: ${label}`);
}

// One scripted turn per marker. A tool call is made once, then the model ends.
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  const body = JSON.parse(text || '{}');
  const messages = body.messages ?? [];
  const prompt = JSON.stringify(messages.filter((m) => m.role === 'user'));
  const wanted = prompt.includes('native-question')
    ? 'question'
    : prompt.includes('native-permission')
      ? 'shell'
      : null;
  // Auxiliary requests (the session title) offer no tools.
  const tool = (body.tools ?? []).some((t) => t.function?.name === wanted) ? wanted : null;
  const answered = messages.some((m) => m.role === 'tool');
  const delta =
    tool && !answered
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'fixture-call',
              type: 'function',
              function: {
                name: tool,
                arguments: JSON.stringify(
                  tool === 'question'
                    ? {
                        questions: [
                          {
                            question: 'fixture-private-question',
                            header: 'Fixture',
                            options: [{ label: 'Yes', description: 'Continue' }],
                          },
                        ],
                      }
                    : { command: 'printf fixture-private-command', description: 'Fixture' },
                ),
              },
            },
          ],
        }
      : { content: 'Fixture complete.' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (value, finish_reason) => ({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'echo',
    choices: [{ index: 0, delta: value, finish_reason }],
  });
  res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', ...delta }, null))}\n\n`);
  res.write(`data: ${JSON.stringify(chunk({}, tool && !answered ? 'tool_calls' : 'stop'))}\n\n`);
  res.end('data: [DONE]\n\n');
});

try {
  for (const path of [home, config, bin, env.OPENCODE_CONFIG_DIR, ...Object.values(projects)])
    mkdirSync(path, { recursive: true });
  const opencode =
    process.env.GREATPING_TEST_OPENCODE ||
    spawnSync('/usr/bin/which', ['opencode'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(opencode, 'Install OpenCode 2 or set GREATPING_TEST_OPENCODE.');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(opencode, join(bin, 'opencode'));
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run(opencode, ['--version']).stdout.trim();
  assert.match(version, /^opencode v2\.\d+\.\d+$/, 'This harness qualifies OpenCode 2.');

  run(process.execPath, [cli, 'setup', 'opencode', '--yes']);
  run(process.execPath, [cli, 'setup', 'opencode', '--yes']);
  const status = JSON.parse(
    run(process.execPath, [cli, 'status', '--json'], { check: false }).stdout,
  );
  assert.equal(status.plugins.find((p) => p.id === 'opencode')?.status, 'ready');

  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${model.address().port}/v1`;
  json(join(env.OPENCODE_CONFIG_DIR, 'opencode.json'), {
    model: 'fixture/echo',
    enabled_providers: ['fixture'],
    autoupdate: false,
    permission: { shell: 'ask', bash: 'ask', question: 'allow' },
    provider: {
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Fixture',
        options: { baseURL: endpoint, apiKey: 'fixture' },
        models: {
          echo: { name: 'Echo', tool_call: true, limit: { context: 128000, output: 4096 } },
        },
      },
    },
  });
  // Pair only to the recording transport; every hook child inherits it.
  json(join(config, 'greatping/config.json'), {
    apiUrl: 'https://api.greatping.com',
    machineId: 'test-machine',
    machineToken: 'test-token',
  });
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(join(config, 'greatping/hook-state/report.seen'), '');
  const fetchFixture = join(root, 'apps/cli/test/fixtures/hook-fetch.mjs');
  const transport = join(temporary, 'transport.mjs');
  writeFileSync(
    transport,
    `const original = globalThis.fetch;
await import(${JSON.stringify(pathToFileURL(fetchFixture).href)});
const recorded = globalThis.fetch;
const delay = Number(process.env.GREATPING_TEST_RESOLVE_DELAY_MS || 0);
globalThis.fetch = async (url, options) => {
  if (new URL(url).hostname === '127.0.0.1') return original(url, options);
  // A slow network on closes: later events queue behind them.
  if (delay && new URL(url).pathname.endsWith('/resolve'))
    await new Promise((done) => setTimeout(done, delay));
  return recorded(url, options);
};`,
  );
  env.NODE_OPTIONS = `--import=${pathToFileURL(transport).href}`;

  // Non-interactive first: a private server per run, which exits with it.
  console.log(`${version}: opencode run --standalone`);
  await runAsync(opencode, ['run', '--standalone', 'native-permission'], projects.a);
  await until(() => alerts('finished').length === 1, 'standalone run finished alert', 20000);
  await pause(2500);
  assert.equal(alerts('permission').length, 0, 'run rejects permissions itself; no alert');

  // Continuing clears the previous finished alert first. With that close held
  // up by the network, the private server exits while the turn's finished
  // alert is still queued: it must be handed over, after the close.
  console.log('opencode run --standalone --continue with a slow network');
  env.GREATPING_TEST_RESOLVE_DELAY_MS = '5000';
  await runAsync(opencode, ['run', '--standalone', '--continue', 'native-finished'], projects.a);
  delete env.GREATPING_TEST_RESOLVE_DELAY_MS;
  await until(() => alerts('finished').length === 2, 'continued run finished alert', 30000);
  const ordered = calls().filter((c) => c.path.startsWith('/v1/requests'));
  const close = ordered.findIndex((c) => c.path === '/v1/requests/resolve');
  const finished = ordered.findLastIndex((c) => c.body?.reason === 'finished');
  assert.ok(close >= 0 && close < finished, 'the close went out before the finished alert');

  console.log('Shared server: interactive prompts in two locations');
  const server = start(opencode, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
  let serverOutput = '';
  server.stdout.on('data', (chunk) => {
    serverOutput += chunk;
  });
  server.stderr.on('data', (chunk) => {
    serverOutput += chunk;
  });
  await until(() => /http:\/\/127\.0\.0\.1:\d+/.test(serverOutput), `serve: ${serverOutput}`);
  const url = serverOutput.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const api = async (method, path, directory, body) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${env.OPENCODE_PASSWORD}`).toString('base64')}`,
        'content-type': 'application/json',
        'x-opencode-directory': encodeURIComponent(directory),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const session = async (directory) =>
    (await api('POST', '/api/session', directory, { location: { directory } })).data;
  const prompt = (directory, id, text) =>
    api('POST', `/api/session/${id}/prompt`, directory, { text });

  // Tools and skill reach the effective configuration of each location.
  // Plugins activate in the background once a location opens.
  let mcp = '';
  await until(async () => {
    mcp = await runAsync(opencode, ['mcp', 'list', '--server', url], projects.a);
    return /greatping/.test(mcp);
  }, 'MCP server registered').catch((error) => {
    throw new Error(`${error.message}: ${mcp}`);
  });

  for (const [kind, reason] of [
    ['permission', 'permission'],
    ['question', 'question'],
  ]) {
    const directory = kind === 'permission' ? projects.a : projects.b;
    const before = alerts(reason).length;
    const finished = alerts('finished').length;
    const { id } = await session(directory);
    await prompt(directory, id, `native-${kind}`);
    await until(() => alerts(reason).length === before + 1, `${reason} alert`);
    const opened = alerts(reason).at(-1).body;
    if (kind === 'permission') {
      const pending = await api('GET', `/api/session/${id}/permission`, directory);
      const request = (pending.data ?? pending)[0];
      assert.ok(request?.id, `pending permission: ${JSON.stringify(pending)}`);
      await api('POST', `/api/session/${id}/permission/${request.id}/reply`, directory, {
        decision: 'once',
      });
    } else {
      const pending = await api('GET', `/api/session/${id}/form`, directory);
      const form = (pending.data ?? pending)[0];
      assert.ok(form?.id, `pending form: ${JSON.stringify(pending)}`);
      await api('POST', `/api/session/${id}/form/${form.id}/reply`, directory, {
        answer: { q0: 'Yes' },
      });
    }
    await until(
      () =>
        calls().some(
          (c) => c.path === '/v1/requests/resolve' && c.body?.correlation === opened.correlation,
        ),
      `${reason} close correlates with its open`,
    );
    await until(() => alerts('finished').length === finished + 1, `${reason} turn finished`);
  }

  console.log('Shared server: opencode run against it, plain and archived');
  const permissionsBefore = alerts('permission').length;
  const finishedBefore = alerts('finished').length;
  await runAsync(opencode, ['run', '--server', url, 'native-permission'], projects.b);
  await until(() => alerts('finished').length === finishedBefore + 1, 'run finished alert');
  await runAsync(opencode, ['run', '--server', url, '--archived', 'native-permission'], projects.a);
  await pause(3000);
  assert.equal(alerts('finished').length, finishedBefore + 1, 'archived runs never alert');
  assert.equal(alerts('permission').length, permissionsBefore, 'run answers permissions itself');

  assert.ok(
    calls().every((c) => !c.unexpected),
    'Only expected GreatPing fixture requests',
  );
  const sent = JSON.stringify(calls());
  for (const secret of ['fixture-private-question', 'fixture-private-command'])
    assert.ok(!sent.includes(secret), 'Native prompt content stayed local');
  server.kill('SIGTERM');
  await once(server, 'close');

  delete env.NODE_OPTIONS;
  run(process.execPath, [cli, 'setup', 'opencode', '--remove', '--yes']);
  assert.ok(!existsSync(join(env.OPENCODE_CONFIG_DIR, 'plugins', 'greatping.js')));
  assert.equal(
    JSON.parse(readFileSync(join(config, 'greatping/config.json'), 'utf8')).machineToken,
    'test-token',
  );
  console.log(
    `Verified ${version}: setup, standalone runs (including a continued run whose finished alert is handed over behind a slow close), shared-server runs, permission and question lifecycles in two locations, finished alerts once per root turn, no alerts for prompts a run answers itself or for archived runs, MCP registration and removal preserving pairing. Fixture transport only; no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
