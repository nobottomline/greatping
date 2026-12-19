#!/usr/bin/env node
// Qualifies GreatPing's Codex hooks against the installed `codex` with
// `codex exec`: disposable homes, a loopback fixture of the Responses API and
// a recording transport. No OpenAI account, GreatPing service or phone.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { platform, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(join(tmpdir(), 'greatping codex qualification '));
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
  CODEX_HOME: join(home, '.codex'),
  FIXTURE_API_KEY: 'fixture',
  NO_COLOR: '1',
  GREATPING_TEST_SERVICE: 'https://api.greatping.com',
  GREATPING_TEST_RECORD: record,
};
const children = new Set();
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const calls = () =>
  existsSync(record)
    ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
const alerts = (reason) =>
  calls().filter(
    (c) => c.path === '/v1/requests' && c.body?.host === 'codex' && c.body.reason === reason,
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
async function exec(prompt, ms = 120000) {
  const child = spawn(
    'codex',
    ['exec', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', prompt],
    { env, cwd: project, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.add(child);
  child.once('close', () => children.delete(child));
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
        timer = setTimeout(() => reject(new Error(`codex exec timed out: ${output}`)), ms);
      }),
    ]);
    assert.equal(code, 0, output);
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
/** Whether someone used this Mac in the last two minutes, as the CLI decides. */
function present() {
  if (platform() !== 'darwin') return false;
  try {
    const out = execFileSync(
      '/usr/sbin/ioreg',
      ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime'],
      {
        encoding: 'utf8',
      },
    );
    const match = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    return Boolean(match) && Number(match[1]) / 1e9 < 120;
  } catch {
    return false;
  }
}

const model = createServer(async (req, res) => {
  for await (const _chunk of req);
  if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('response.created', { response: { id: 'resp_fixture' } });
  event('response.output_item.done', {
    item: {
      type: 'message',
      role: 'assistant',
      id: 'msg_fixture',
      content: [{ type: 'output_text', text: 'Fixture complete.' }],
    },
  });
  event('response.completed', {
    response: { id: 'resp_fixture', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
  });
  res.end();
});

try {
  for (const path of [home, config, bin, project, env.CODEX_HOME])
    mkdirSync(path, { recursive: true });
  const codex = spawnSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(codex, 'Install the Codex CLI before this qualification.');
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(codex, join(bin, 'codex'));
  env.PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
  const version = run('codex', ['--version']).trim();
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  writeFileSync(
    join(env.CODEX_HOME, 'config.toml'),
    `model = "echo"
model_provider = "fixture"

[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${model.address().port}/v1"
env_key = "FIXTURE_API_KEY"
wire_api = "responses"
`,
  );

  run(process.execPath, [cli, 'setup', 'codex', '--yes']);
  run(process.execPath, [cli, 'setup', 'codex', '--yes']);
  const hooks = JSON.parse(readFileSync(join(env.CODEX_HOME, 'hooks.json'), 'utf8')).hooks;
  for (const event of ['PreToolUse', 'PostToolUse', 'Interrupt', 'Stop', 'SessionEnd'])
    assert.ok(hooks[event], `${event} hook installed`);
  assert.match(readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8'), /mcp_servers\.greatping/);
  assert.match(
    readFileSync(join(env.CODEX_HOME, 'config.toml'), 'utf8'),
    /model_provider = "fixture"/,
  );

  // A user's own handler beside GreatPing's: it proves which events the host
  // ran, and removal must keep it.
  const seenLog = join(temporary, 'events.log');
  const logger = join(temporary, 'log-event.mjs');
  writeFileSync(
    logger,
    `import {appendFileSync} from 'node:fs';
let text = ''; for await (const chunk of process.stdin) text += chunk;
appendFileSync(${JSON.stringify(seenLog)}, JSON.parse(text).hook_event_name + '\\n');`,
  );
  {
    const file = join(env.CODEX_HOME, 'hooks.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    for (const event of ['Stop', 'SessionEnd'])
      settings.hooks[event][0].hooks.push({
        type: 'command',
        command: `"${process.execPath}" "${logger}"`,
        timeout: 10,
      });
    writeFileSync(file, JSON.stringify(settings, null, 2));
  }
  const ran = () => (existsSync(seenLog) ? readFileSync(seenLog, 'utf8').trim().split('\n') : []);
  mkdirSync(join(config, 'greatping/hook-state'), { recursive: true });
  writeFileSync(
    join(config, 'greatping/config.json'),
    JSON.stringify({
      apiUrl: 'https://api.greatping.com',
      machineId: 'test-machine',
      machineToken: 'test-token',
    }),
  );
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

  console.log(`${version}: codex exec`);
  const before = present();
  await exec('native-finished');
  await until(() => alerts('finished').length === 1, 'finished alert');
  await pause(3000);
  for (const event of ['Stop', 'SessionEnd'])
    assert.ok(ran().includes(event), `Codex ran ${event}`);
  const finished = alerts('finished')[0].body;
  // Closed by a request for its thread (not only its prompts) dated after it.
  const swept = calls().some(
    (c) =>
      c.path === '/v1/requests/resolve' &&
      c.body?.thread === finished.thread &&
      !c.body.correlation &&
      c.body.prompts !== true &&
      (c.body.before === undefined || finished.at < c.body.before),
  );
  // The exec session ends right after its turn: the alert stays unless the
  // user is at the computer.
  if (!before && !present())
    assert.equal(swept, false, 'an unattended exec keeps its finished alert');
  console.log(
    `  finished alert ${swept ? 'closed (user at the computer)' : 'kept open (nobody at the computer)'}`,
  );

  assert.ok(
    calls().every((c) => !c.unexpected),
    'Only expected GreatPing fixture requests',
  );
  delete env.NODE_OPTIONS;
  run(process.execPath, [cli, 'setup', 'codex', '--remove', '--yes']);
  const left = readFileSync(join(env.CODEX_HOME, 'hooks.json'), 'utf8');
  assert.ok(!left.includes('apps/cli/dist'), 'GreatPing hooks removed');
  assert.ok(left.includes('log-event.mjs'), "the user's own hooks kept");
  console.log(
    `Verified ${version}: setup, codex exec with a finished alert that outlives the session's end while nobody is at the computer, and removal. Fixture model and transport only; no phone delivery.`,
  );
} finally {
  for (const child of children) child.kill('SIGKILL');
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  if (process.env.GREATPING_KEEP_TEMP) console.log(`Kept ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
