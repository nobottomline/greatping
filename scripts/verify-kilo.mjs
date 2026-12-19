#!/usr/bin/env node
// Kilo CLI 7.8.40, installed in a separate npm prefix. A local model and a
// recording fetch shim exercise the built GreatPing CLI without accounts.
// KILO_TUI=1 additionally drives an isolated terminal using Python's pty.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import manifest from '../plugins/kilo/greatping/package.json' with { type: 'json' };
import { cli, recordingLauncher } from './native-host-fixture.mjs';

assert(
  process.env.KILO_BIN,
  'Set KILO_BIN to the pinned Kilo CLI binary in an isolated npm prefix.',
);
const kilo = resolve(process.env.KILO_BIN);
const root = mkdtempSync(join(tmpdir(), 'greatping kilo '));
const home = join(root, 'home');
const config = join(home, '.config');
const kiloHome = join(config, 'kilo');
const workspace = join(root, 'project');
const marker = 'fixture-private-kilo-text';
const env = {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: config,
  XDG_CACHE_HOME: join(root, 'cache'),
  XDG_DATA_HOME: join(root, 'data'),
  TMPDIR: root,
  NO_COLOR: '1',
  KILO_DISABLE_AUTOUPDATE: '1',
  KILO_DISABLE_SHARE: '1',
  KILO_TELEMETRY_DISABLED: '1',
  KILO_SESSION_RETRY_LIMIT: '0',
  KILO_DISABLE_MODELS_FETCH: '1',
  KILO_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost',
  npm_config_fetch_retries: '0',
};
const children = new Set();
const seen = new Set();
let toolsSeen = [];
let skillSeen = false;
const model = createServer(async (req, res) => {
  try {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer fixture');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const turns = body.messages;
    const last = turns.findLastIndex(
      ({ role, content }) => role === 'user' && JSON.stringify(content).includes('greatping-case-'),
    );
    const mode = /greatping-case-([a-z]+)/.exec(JSON.stringify(turns[last]?.content))?.[1];
    assert(mode, 'only the fixture is used as a model');
    seen.add(mode);
    toolsSeen = body.tools?.map((tool) => tool.function?.name) ?? toolsSeen;
    skillSeen ||= JSON.stringify(turns).includes('<name>greatping</name>');
    if (mode === 'error') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: marker, type: 'invalid_request_error' } }));
      return;
    }
    const ask = !turns.slice(last + 1).some(({ role }) => role === 'tool');
    const name =
      ask && (mode === 'permission' || mode === 'auto' || mode === 'deny')
        ? 'bash'
        : ask && (mode === 'question' || mode === 'dismiss')
          ? 'question'
          : null;
    if (name) assert(toolsSeen.includes(name));
    const args =
      name === 'bash'
        ? { command: "printf '%s' fixture", description: marker }
        : {
            questions: [
              {
                question: marker,
                header: 'Fixture',
                options: [{ label: 'Yes', description: 'Continue' }],
              },
            ],
          };
    const delta = name
      ? {
          tool_calls: [
            {
              index: 0,
              id: `fixture-${mode}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        }
      : { content: 'Fixture complete.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (delta, finish_reason) =>
      `data: ${JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        model: 'fixture-model',
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`;
    res.write(frame({ role: 'assistant', ...delta }, null));
    if (mode === 'interrupt') return; // Esc stops a still-streaming turn.
    res.end(`${frame({}, name ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
  } catch (error) {
    console.error('Kilo fixture rejected a model request:', error.message);
    res.writeHead(400).end();
  }
});
async function until(test, label, timeout = 30000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    if (test()) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function start(command, args) {
  const child = spawn(command, args, { cwd: workspace, env, stdio: 'pipe' });
  const done = once(child, 'close');
  const output = [];
  for (const source of [child.stdout, child.stderr])
    source.on('data', (chunk) => {
      output.push(chunk.toString());
      while (output.length > 500) output.shift();
    });
  children.add(child);
  child.on('close', () => children.delete(child));
  return { child, done, text: () => output.join('') };
}

try {
  for (const path of [kiloHome, workspace]) mkdirSync(path, { recursive: true });
  const launcher = recordingLauncher(root, config, env, { kilo });
  const run = (command, args, expected = 0) => {
    const result = spawnSync(command, args, {
      cwd: workspace,
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  assert.equal(run(kilo, ['--version']), manifest.engines.kilo);
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  // Kilo's optional dependency check sees a local registry with no packages.
  env.npm_config_registry = `http://127.0.0.1:${model.address().port}/`;
  env.NPM_CONFIG_REGISTRY = env.npm_config_registry;
  const settings = join(kiloHome, 'kilo.json');
  const original = JSON.stringify({
    model: 'fixture/fixture-model',
    enabled_providers: ['fixture'],
    autoupdate: false,
    permission: { bash: 'ask', question: 'allow' },
    provider: {
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Fixture',
        options: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'fixture' },
        models: {
          'fixture-model': {
            name: 'Fixture',
            tool_call: true,
            limit: { context: 128000, output: 4096 },
          },
        },
      },
    },
  });
  writeFileSync(settings, original);
  const invoke = (args, expected) => run(launcher.command, [cli, ...args], expected);
  invoke(['setup', 'kilo', '--yes']);
  invoke(['setup', 'kilo', '--yes']);
  assert.equal(readFileSync(settings, 'utf8'), original);
  const status = JSON.parse(invoke(['status', '--json'], 1));
  const row = status.integrations.find(({ id }) => id === 'kilo');
  assert.deepEqual(row.coverage, {
    permission: 'on',
    question: 'on',
    input: 'unsupported',
    finished: 'on',
    error: 'on',
  });
  assert.equal(row.mcp, true);
  assert.equal(row.skill, true);
  launcher.pair();
  const writes = () => launcher.calls().filter(({ path }) => path === '/v1/requests');
  async function headless(mode, extra, reason) {
    const before = writes().length;
    const turn = start(kilo, [
      ...(process.env.KILO_DEBUG_FIXTURE === '1' ? ['--print-logs', '--log-level', 'DEBUG'] : []),
      'run',
      '-m',
      'fixture/fixture-model',
      ...extra,
      `greatping-case-${mode}`,
    ]);
    try {
      await until(
        () => turn.child.exitCode !== null || turn.child.signalCode !== null,
        `kilo run ${mode} to exit`,
        120000,
      );
      await turn.done;
      assert(seen.has(mode), 'loopback fixture received the prompt');
      await until(() => writes().length > before, `Kilo ${reason}`);
      assert.deepEqual(
        writes()
          .slice(before)
          .map(({ body }) => body.reason),
        [reason],
      );
    } catch (error) {
      throw new Error(
        `${error.message}\n${turn.text()}\nHooks: ${JSON.stringify(launcher.hooks())}`,
      );
    }
  }
  await headless('finish', [], 'finished');
  assert(
    toolsSeen.some((name) => name.startsWith('greatping_')),
    'MCP tools loaded in Kilo',
  );
  assert(skillSeen, 'canonical skill loaded in Kilo');
  await headless('permission', [], 'finished');
  await headless('auto', ['--auto'], 'finished');
  await headless('error', [], 'error');
  invoke(['setup', 'kilo', '--no-finished', '--yes']);
  await headless('error', [], 'error');
  invoke(['setup', 'kilo', '--finished', '--yes']);

  if (process.env.KILO_TUI === '1') {
    const pty = join(root, 'terminal.py');
    writeFileSync(
      pty,
      `import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 140, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
try:
    while True:
        ready, _, _ = select.select([fd, 0], [], [], 1)
        if fd in ready:
            try: data = os.read(fd, 65536)
            except OSError: break
            if not data: break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data: break
            os.write(fd, data)
finally:
    os.close(fd)
    try: os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError: pass
    deadline = time.monotonic() + 5
    while not os.waitpid(pid, os.WNOHANG)[0]:
        if time.monotonic() >= deadline:
            try: os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError: pass
            break
        time.sleep(.05)
`,
    );
    env.TERM = 'xterm-256color';
    const python = process.env.KILO_PYTHON || '/usr/bin/python3';
    const tui = start(python, [pty, kilo, '-m', 'fixture/fixture-model']);
    try {
      await until(() => /Ask anything|ctrl\+p|ctrl\+x/i.test(tui.text()), 'TUI startup', 60000);
      const send = (text) => tui.child.stdin.write(text);
      for (const [mode, reason, key] of [
        ['permission', 'permission', '\r'],
        ['deny', 'permission', '\u001b'],
        ['question', 'question', '\r'],
        ['dismiss', 'question', '\u001b'],
      ]) {
        const before = writes().length;
        send(`greatping-case-${mode} ${marker}\r`);
        await until(
          () =>
            writes()
              .slice(before)
              .some(({ body }) => body.reason === reason),
          mode,
        );
        const opened = writes()
          .slice(before)
          .find(({ body }) => body.reason === reason).body;
        send(key);
        if (mode === 'deny') {
          await sleep(300); // Esc enters reject feedback; Enter commits it.
          send('\r');
        }
        await until(
          () =>
            launcher
              .calls()
              .some(
                ({ path, body }) =>
                  path.endsWith('/resolve') &&
                  body.thread === opened.thread &&
                  body.correlation === opened.correlation &&
                  body.before > opened.at,
              ),
          `close ${mode}`,
        );
        await until(
          () =>
            writes()
              .slice(before)
              .some(({ body }) => body.reason === 'finished'),
          `idle after ${mode}`,
        );
      }
      const beforeInterrupt = writes().length;
      const beforeHooks = launcher.hooks().length;
      send('greatping-case-interrupt\r');
      await until(() => seen.has('interrupt'), 'streaming turn');
      send('\u001b');
      await sleep(150);
      send('\u001b');
      await until(
        () =>
          launcher
            .hooks()
            .slice(beforeHooks)
            .some(({ event }) => event?.hook_event_name === 'SessionEnd'),
        'interrupt closing',
      );
      assert.equal(writes().length, beforeInterrupt);
      send('/exit\r');
    } catch (error) {
      throw new Error(
        `${error.message}\n${tui
          .text()
          .split(String.fromCharCode(27))
          .map((part) => part.replace(/^\[[0-9;?]*[ -/]*[@-~]/, ''))
          .join('')
          .slice(-3000)}`,
      );
    } finally {
      tui.child.stdin.end();
      await tui.done;
    }
  }

  assert(
    launcher
      .calls()
      .every(
        ({ path, body, unexpected }) =>
          !unexpected && (path === '/v1/machine/me' || body?.host === 'kilo'),
      ),
  );
  assert(!JSON.stringify(launcher.calls()).includes(marker));
  assert(!JSON.stringify(launcher.hooks()).includes(marker));
  // Kilo itself can migrate the config on first launch. Only compare the
  // bytes on either side of GreatPing's setup/remove operations.
  const beforeRemoval = readFileSync(settings, 'utf8');
  invoke(['setup', 'kilo', '--remove', '--yes']);
  assert.equal(readFileSync(settings, 'utf8'), beforeRemoval);
  assert.throws(() => readFileSync(join(kiloHome, 'plugins', 'greatping.js')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(home, '.kilo', 'skills', 'greatping', 'SKILL.md')), {
    code: 'ENOENT',
  });
  console.log(
    `Qualified Kilo CLI ${manifest.engines.kilo}: run finished/error, auto-approval/rejection silence, MCP/skill and ownership${process.env.KILO_TUI === '1' ? ', TUI permission/question allow/deny/dismiss and interrupt' : ''}.`,
  );
} finally {
  for (const child of children) {
    child.stdin.end();
    child.kill('SIGTERM');
  }
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  rmSync(root, { recursive: true, force: true });
}
