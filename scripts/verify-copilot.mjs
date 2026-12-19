#!/usr/bin/env node
// Qualifies the Copilot CLI hooks against an installed Copilot CLI, offline:
// a disposable COPILOT_HOME, a loopback OpenAI-compatible fixture model as a
// custom provider (BYOK, which needs no GitHub sign-in) with
// COPILOT_OFFLINE=true, and a recording transport. No GitHub account, model
// service, GreatPing service or phone is used.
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
const temporary = mkdtempSync(join(tmpdir(), 'greatping copilot qualification '));
const cli = process.env.GREATPING_TEST_CLI || join(root, 'apps/cli/dist/index.js');
const home = join(temporary, 'home');
const config = join(temporary, 'config');
const bin = join(temporary, 'bin');
const record = join(temporary, 'requests.ndjson');
const project = join(temporary, 'project');
const copilotHome = join(home, '.copilot');
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(temporary, 'cache'),
  XDG_STATE_HOME: join(temporary, 'state'),
  COPILOT_CACHE_HOME: join(temporary, 'cache', 'copilot'),
  // No GitHub sign-in, telemetry, update or web access: a local provider only.
  COPILOT_OFFLINE: 'true',
  COPILOT_TELEMETRY_DISABLED: 'true',
  COPILOT_PROVIDER_TYPE: 'openai',
  COPILOT_PROVIDER_API_KEY: 'fixture',
  COPILOT_MODEL: 'fixture-model',
  COPILOT_PROVIDER_MAX_PROMPT_TOKENS: '100000',
  COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '4096',
  // Anything else HTTP(S) goes to a closed proxy port.
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost',
  NO_COLOR: '1',
  CI: '1',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
  // Pinned by the test transport (hook-fetch.mjs): nobody is at the computer,
  // so every finished alert must be sent, whoever uses this Mac meanwhile.
  GREATPING_TEST_PRESENCE: 'away',
};
for (const name of [
  'GREATPING_DISABLE',
  'COPILOT_HOME',
  'COPILOT_ALLOW_ALL',
  'COPILOT_PROVIDER_BASE_URL',
  'COPILOT_PROVIDERS_CONFIG',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'COPILOT_GITHUB_TOKEN',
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
    (c) => c.path === '/v1/requests' && c.body?.host === 'copilot' && c.body.reason === reason,
  );
/** The service's closes of an alert: its prompt's, or its thread's dated after it. */
const closes = (alert) =>
  calls().filter(
    (c) =>
      c.path === '/v1/requests/resolve' &&
      c.body?.thread === alert.thread &&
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
async function runAsync(command, args, ms = 120000, cwd = project) {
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
// A user's own hook file beside GreatPing's: its handler records the events
// Copilot ran (its payloads do not name them, so each is passed by name), and
// removal must keep the file.
const seenLog = join(temporary, 'events.log');
const logger = join(temporary, 'log-event.mjs');
writeFileSync(
  logger,
  `import {appendFileSync} from 'node:fs';
for await (const _ of process.stdin);
appendFileSync(${JSON.stringify(seenLog)}, process.argv[2] + '\\n');`,
);
const loggerHook = (event) => ({
  type: 'command',
  bash: `'${process.execPath}' '${logger}' ${event}`,
  timeoutSec: 10,
});
const ranStops = () =>
  existsSync(seenLog)
    ? readFileSync(seenLog, 'utf8')
        .split('\n')
        .filter((event) => event === 'agentStop').length
    : 0;
/**
 * Waits for a finished turn: Copilot ran its turn's end (the user's own
 * handler saw `agentStop`), and GreatPing sent its alert.
 */
async function finishedAlert(before, stopsBefore, label) {
  await until(() => ranStops() > stopsBefore, `${label}: Copilot ran agentStop`);
  await until(() => alerts('finished').length > before, label, 20000);
}
async function until(predicate, label, ms = 30000) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; ) {
    if (await predicate()) return;
    await pause(100);
  }
  throw new Error(`Timed out: ${label}`);
}

// One scripted turn per marker: a shell call that writes once, then the model ends.
let modelCalls = 0;
const toolsSeen = new Set();
let skillSeen = false;
const model = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  modelCalls++;
  if (req.method === 'GET' || !req.url.endsWith('/chat/completions')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture-model', object: 'model' }] }));
    return;
  }
  const body = JSON.parse(text || '{}');
  // Copilot CLI lists the skills it loaded in the system prompt.
  if (text.includes('<name>greatping</name>')) skillSeen = true;
  const messages = body.messages ?? [];
  const prompt = JSON.stringify(messages.filter((m) => m.role === 'user'));
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  for (const tool of tools) toolsSeen.add(tool);
  const shell = ['bash', 'shell', 'powershell'].find((name) => tools.includes(name));
  const wanted = prompt.includes('native-permission') && shell;
  const answered = messages.some((m) => m.role === 'tool');
  const message =
    wanted && !answered
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `fixture-call-${modelCalls}`,
              type: 'function',
              function: {
                name: shell,
                // A write, and whether shell commands see Copilot's hook marker.
                arguments: JSON.stringify({
                  command:
                    "mkdir fixture-private-command && { env | grep -c '^COPILOT_HOOK_DEPTH=' > fixture-private-command/hook-depth || true; }",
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
  const chunk = (choices, extra = {}) =>
    `data: ${JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: body.model,
      choices,
      ...extra,
    })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const { tool_calls, ...rest } = message;
  const delta = tool_calls
    ? { ...rest, tool_calls: tool_calls.map((call, index) => ({ index, ...call })) }
    : rest;
  res.write(chunk([{ index: 0, delta, finish_reason: null }]));
  res.write(chunk([{ index: 0, delta: {}, finish_reason: finish }]));
  res.write(chunk([], { usage }));
  res.end('data: [DONE]\n\n');
});

/**
 * Copilot CLI as an Agent Client Protocol server (`copilot --acp`), the way
 * an editor drives it: the client is asked for each permission, where a
 * terminal would show its prompt.
 */
async function acpTurn(copilot, prompts, decide) {
  const child = start(copilot, ['--acp']);
  let output = '';
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  let next = 0;
  let failure;
  const pending = new Map();
  let asked = 0;
  const send = (value) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
  const request = (method, params) =>
    new Promise((done, fail) => {
      const id = ++next;
      pending.set(id, { done, fail });
      send({ id, method, params });
    });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', async (line) => {
    output += `${line}\n`;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id) && !message.method) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.fail(new Error(`${JSON.stringify(message.error)}: ${output}`));
      else waiter.done(message.result);
      return;
    }
    if (message.method === 'session/request_permission') {
      asked++;
      try {
        const optionId = await decide(message.params);
        send({ id: message.id, result: { outcome: { outcome: 'selected', optionId } } });
      } catch (error) {
        // Reported through the run's own failure, after its cleanup.
        failure = error;
        child.kill('SIGKILL');
      }
    } else if (message.id !== undefined && message.method) {
      send({ id: message.id, error: { code: -32601, message: 'not supported by the fixture' } });
    }
  });
  let timer;
  try {
    return await Promise.race([
      (async () => {
        await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        });
        const session = await request('session/new', { cwd: project, mcpServers: [] });
        const results = [];
        for (const text of prompts) {
          results.push(
            await request('session/prompt', {
              sessionId: session.sessionId,
              prompt: [{ type: 'text', text }],
            }),
          );
        }
        return { results, asked, output };
      })(),
      new Promise((_done, reject) => {
        child.once('close', (code) =>
          reject(failure ?? new Error(`copilot --acp exited ${code}: ${output}`)),
        );
      }),
      new Promise((_done, reject) => {
        timer = setTimeout(() => reject(new Error(`copilot --acp timed out: ${output}`)), 120000);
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
  const copilot =
    process.env.GREATPING_TEST_COPILOT ||
    spawnSync('/usr/bin/which', ['copilot'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(copilot, 'Install Copilot CLI or set GREATPING_TEST_COPILOT.');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(copilot, join(bin, 'copilot'));
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run(copilot, ['--version']).stdout.trim().split('\n')[0];
  assert.match(version, /\d+\.\d+\.\d+/, `copilot --version: ${version}`);

  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  env.COPILOT_PROVIDER_BASE_URL = `http://127.0.0.1:${model.address().port}/v1`;
  // Another tool's hook file and the user's own MCP server, both kept.
  const otherHooks = join(copilotHome, 'hooks', 'audit.json');
  const otherHooksText = `${JSON.stringify({
    version: 1,
    hooks: { agentStop: [loggerHook('agentStop')], sessionEnd: [loggerHook('sessionEnd')] },
  })}\n`;
  mkdirSync(dirname(otherHooks), { recursive: true });
  writeFileSync(otherHooks, otherHooksText);
  const mcpPath = join(copilotHome, 'mcp-config.json');
  const ownMcp = {
    mcpServers: { docs: { type: 'local', command: 'true', args: [], tools: ['*'] } },
  };
  writeFileSync(mcpPath, JSON.stringify(ownMcp));

  run(process.execPath, [cli, 'setup', 'copilot', '--yes']);
  run(process.execPath, [cli, 'setup', 'copilot', '--yes']);
  const status = JSON.parse(
    run(process.execPath, [cli, 'status', '--json'], { check: false }).stdout,
  );
  assert.deepEqual(
    status.integrations.find((host) => host.id === 'copilot'),
    { id: 'copilot', hooks: 'ok', finished: true, mcp: true, skill: true, lastHookAt: null },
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
  // Only the hooks' Node processes load it; Copilot CLI is its own binary.
  env.NODE_OPTIONS = `--import=${pathToFileURL(transport).href}`;

  console.log(`${version}: copilot -p, a finished turn`);
  await runAsync(copilot, ['-p', 'native-finished']);
  await finishedAlert(0, 0, 'finished alert after -p');
  // `-p` ends its session right after the turn (`complete`): that must not
  // close the turn's alert while nobody is at the computer.
  await pause(2500);
  assert.equal(
    closes(alerts('finished')[0].body).length,
    0,
    'an unattended copilot -p keeps its finished alert',
  );

  console.log('copilot -p with someone at the computer');
  env.GREATPING_TEST_PRESENCE = 'present';
  const finishedBeforePresent = alerts('finished').length;
  const stopsBeforePresent = ranStops();
  await runAsync(copilot, ['-p', 'native-finished']);
  await until(() => ranStops() > stopsBeforePresent, 'present: Copilot ran agentStop');
  await pause(3000);
  // The session's end right after the turn closes it: its alert is never
  // sent, or the service is asked to close it.
  const presentAlerts = alerts('finished').slice(finishedBeforePresent);
  assert.ok(
    presentAlerts.every((c) => closes(c.body).length > 0),
    'the user at the computer has read the answer',
  );
  console.log(
    `  finished alert ${presentAlerts.length === 0 ? 'not sent' : 'sent and closed by the session end'}`,
  );
  env.GREATPING_TEST_PRESENCE = 'away';

  console.log('copilot -p with a shell call it denies by itself');
  const finishedBeforeDenial = alerts('finished').length;
  const stopsBeforeDenial = ranStops();
  await runAsync(copilot, ['-p', 'native-permission']);
  await finishedAlert(finishedBeforeDenial, stopsBeforeDenial, 'second finished alert');
  await pause(2500);
  assert.ok(toolsSeen.has('greatping-ask_user'), 'GreatPing MCP tools reach the model');
  assert.ok(skillSeen, 'the GreatPing skill is loaded');
  assert.ok(!existsSync(join(project, 'fixture-private-command')), '-p denied the call');
  assert.equal(alerts('permission').length, 0, '-p never shows a prompt; no alert');

  for (const decision of ['allow', 'reject']) {
    console.log(
      `copilot --acp: a shell call the client ${decision === 'allow' ? 'approves' : 'rejects'}`,
    );
    const before = alerts('permission').length;
    const finishedBeforeTurn = alerts('finished').length;
    const stopsBeforeTurn = ranStops();
    let opened;
    // A rejection aborts the turn without a tool result or agentStop: only the
    // next message (or the session's end) closes its alert.
    const prompts =
      decision === 'allow' ? ['native-permission'] : ['native-permission', 'native-finished'];
    const turn = await acpTurn(copilot, prompts, async (params) => {
      await until(() => alerts('permission').length === before + 1, 'permission alert', 20000);
      opened = alerts('permission').at(-1).body;
      const option = params.options.find((o) =>
        decision === 'allow' ? o.kind === 'allow_once' : o.kind === 'reject_once',
      );
      assert.ok(option, `permission options: ${JSON.stringify(params.options)}`);
      return option.optionId;
    });
    assert.equal(turn.asked, 1, `one permission request: ${turn.output}`);
    await until(() => closes(opened).length > 0, `${decision}: the alert closes`);
    // Its turn (after a rejection, the next message's) ends with a finished alert.
    await finishedAlert(finishedBeforeTurn, stopsBeforeTurn, `${decision}: finished alert`);
    assert.equal(existsSync(join(project, 'fixture-private-command')), decision === 'allow');
    // A `claude` run by Copilot's shell keeps its own alerts (runner.ts).
    if (decision === 'allow')
      assert.equal(
        readFileSync(join(project, 'fixture-private-command', 'hook-depth'), 'utf8').trim(),
        '0',
      );
    rmSync(join(project, 'fixture-private-command'), { recursive: true, force: true });
  }

  // Copilot CLI runs a trusted repository's Claude Code hooks for its own
  // agent; GreatPing's Claude hook there must stay silent.
  console.log("a repository's .claude/settings.json naming GreatPing's Claude hook");
  const repo = join(temporary, 'repo');
  const marker = join(temporary, 'claude-hook-ran');
  const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(
    join(repo, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              { type: 'command', command: `touch ${quote(marker)}` },
              {
                type: 'command',
                command: `${quote(join(bin, 'node'))} ${quote(cli)} hook claude --finished`,
              },
            ],
          },
        ],
      },
    }),
  );
  const state = join(copilotHome, 'config.json');
  // Copilot keeps two comment lines above the JSON of its state file.
  const trusted = existsSync(state)
    ? JSON.parse(readFileSync(state, 'utf8').replace(/^\s*\/\/.*$/gm, ''))
    : {};
  writeFileSync(state, JSON.stringify({ ...trusted, trustedFolders: [repo] }));
  const finishedBefore = alerts('finished').length;
  const stopsInRepo = ranStops();
  await runAsync(copilot, ['-p', 'native-finished'], 120000, repo);
  await finishedAlert(finishedBefore, stopsInRepo, 'finished alert in the repository');
  await until(() => existsSync(marker), 'the repository Claude hooks ran');
  await pause(2500);
  assert.equal(
    calls().filter((c) => c.body?.host === 'claude-code').length,
    0,
    'no Claude Code alert from Copilot',
  );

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
  run(process.execPath, [cli, 'setup', 'copilot', '--remove', '--yes']);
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
  assert.ok(!existsSync(join(copilotHome, 'hooks', 'greatping.json')));
  assert.equal(readFileSync(otherHooks, 'utf8'), otherHooksText);
  assert.deepEqual(JSON.parse(readFileSync(mcpPath, 'utf8')), ownMcp);
  assert.equal(
    JSON.parse(readFileSync(join(config, 'greatping/config.json'), 'utf8')).machineToken,
    'test-token',
  );
  console.log(
    `Verified ${version} offline with a fixture provider: setup twice, MCP tools and skill loaded, every turn's agentStop seen by a user's own hook and its finished alert sent, -p finished turns kept open past the session end while nobody is at the computer (pinned) and closed by it while someone is (pinned), no alert for calls -p denies, approval alerts for ACP permission requests closed after approval and, after a rejection, by the next message, GreatPing's Claude Code hook in a trusted repository's .claude settings silent, removal keeping other hook files, MCP servers and the pairing. Fixture transport only; no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
