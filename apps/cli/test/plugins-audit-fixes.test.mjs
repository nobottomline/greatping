import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { childEnvironment } from '../../../plugins/shared/bridge.mjs';
import { mcp } from '../../../plugins/shared/native.mjs';
import { opencodeV1 } from '../../../plugins/shared/opencode-v1.mjs';
import { setup as openCode2Setup } from '../../../plugins/shared/opencode-v2.mjs';
import { inspectMcp, mcpInvocationOwned } from '../src/integrations/mcp.ts';
import { removeNativeAdapter } from '../src/integrations/native-adapters.ts';
import { fingerprint, recordAsset } from '../src/integrations/ownership.ts';
import { launcherVersion } from '../src/integrations/plugins.ts';
import { skillDir, skillState } from '../src/integrations/skill.ts';
import { offerSkillUpdate } from '../src/integrations/skills-cli.ts';
import './fixtures/isolated-hosts.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const bridgePath = join(repo, 'plugins/shared/bridge.mjs');
const nativePath = join(repo, 'plugins/shared/native.mjs');
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function withTempEnv(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-audit-fixes-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = {
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    CODEX_HOME: join(root, 'codex'),
    ...overrides,
  };
  for (const key of ['HOME', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    if (env[key]) mkdirSync(env[key], { recursive: true });
  }
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { root, env };
}

test('#2 inspectMcp never falls through to claudeMcpConfig for kilo or deepseek-harness', (t) => {
  const { env } = withTempEnv(t);
  writeFileSync(
    join(env.CLAUDE_CONFIG_DIR, '.claude.json'),
    JSON.stringify({
      mcpServers: { greatping: { command: '/usr/local/bin/greatping', args: ['mcp'] } },
    }),
  );
  assert.deepEqual(inspectMcp('claude'), { registered: true, problem: null });
  for (const host of ['kilo', 'deepseek-harness', 'opencode', 'pi']) {
    assert.deepEqual(inspectMcp(host), { registered: false, problem: null }, host);
  }
});

test('#6 uppercase Windows .CMD/.EXE passes mcpInvocationOwned and bridge legacyHandlers', (t) => {
  const { root, env } = withTempEnv(t);
  const fakeConfig = join(root, 'config.toml');
  assert.equal(mcpInvocationOwned(join(root, 'greatping.CMD'), ['mcp'], fakeConfig), true);
  assert.equal(mcpInvocationOwned(join(root, 'greatping.EXE'), ['mcp'], fakeConfig), true);
  assert.equal(mcpInvocationOwned(join(root, 'GREATPING.CMD'), ['mcp'], fakeConfig), true);
  assert.equal(mcpInvocationOwned(join(root, 'other.CMD'), ['mcp'], fakeConfig), false);

  // Verify bridge.mjs legacyHandlers detects uppercase .CMD/.EXE in Claude settings.
  const cliScript = join(root, 'cli.mjs');
  const callLog = join(root, 'calls.log');
  writeFileSync(
    cliScript,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('0.6.0'); process.exit(0); }
if (args[0] === 'runtime-health') { console.log(JSON.stringify({ problem: null })); process.exit(0); }
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + '\\n');
`,
  );
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'claude.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: false,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  for (const bin of ['/tools/greatping.CMD', '/tools/GREATPING.EXE']) {
    writeFileSync(
      join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ command: bin, args: ['hook', 'claude'] }] }],
        },
      }),
    );
    const check = spawnSync(process.execPath, [bridgePath, 'claude', 'check'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    assert.equal(check.status, 1, `expected legacy conflict for ${bin}`);
    assert.match(check.stderr, /CLI hooks/);

    const hook = spawnSync(process.execPath, [bridgePath, 'claude', 'hook'], {
      env: { ...process.env, ...env },
      input: '{"hook_event_name":"Stop","session_id":"s"}\n',
      encoding: 'utf8',
    });
    assert.equal(hook.status, 0);
    assert.equal(existsSync(callLog), false, `hook should stand by for ${bin}`);
  }
});

test('#9 native mcp sanitizes invalid and overflowing timeoutSeconds before setTimeout', async (t) => {
  const { root, env } = withTempEnv(t);
  const cliScript = join(root, 'mcp-cli.mjs');
  writeFileSync(
    cliScript,
    `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {} } }));
  } else if (msg.method === 'tools/call') {
    setTimeout(() => {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
    }, 60);
  }
});
`,
  );
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'pi.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  for (const timeoutSeconds of [
    2_500_000,
    '30m',
    -60,
    '60',
    Number.NaN,
    Number.POSITIVE_INFINITY,
    0,
  ]) {
    const result = await mcp('pi', 'tools/call', {
      name: 'ask_user',
      arguments: { question: 'check', timeoutSeconds },
    });
    assert.equal(result.content[0].text, 'ok', `timeoutSeconds=${String(timeoutSeconds)}`);
  }
});

test('#10 native adapter-capabilities probe unrefs child and stdout so short-lived hosts exit immediately', (t) => {
  const { root, env } = withTempEnv(t);
  const cliScript = join(root, 'hang-probe.mjs');
  writeFileSync(
    cliScript,
    `if (process.argv.includes('adapter-capabilities')) setInterval(() => {}, 10_000);
else process.exit(0);
`,
  );
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'pi.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  const started = Date.now();
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { events } from ${JSON.stringify(pathToFileURL(nativePath).href)}; events('pi');`,
    ],
    { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 5000 },
  );
  const elapsed = Date.now() - started;
  assert.equal(child.status, 0, child.stderr);
  assert.ok(elapsed < 1500, `expected process to exit well under 3s PROBE_MS, took ${elapsed}ms`);
});

test('#11 opencode-v1 cleans up open prompts on dispose, mid-turn idle, and subagent idle', async (t) => {
  const { root, env } = withTempEnv(t);
  const log = join(root, 'events.ndjson');
  const cliScript = join(root, 'cli.mjs');
  writeFileSync(
    cliScript,
    `import { appendFileSync } from 'node:fs';
if (process.argv.includes('adapter-capabilities')) { console.log('opencode,hook-batch'); process.exit(0); }
let text = '';
for await (const c of process.stdin) text += c;
for (const line of text.trim().split('\\n').filter(Boolean)) appendFileSync(${JSON.stringify(log)}, line + '\\n');
`,
  );
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'opencode.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];

  const plugin = opencodeV1(
    {
      directory: '/project',
      client: {
        session: {
          get: async ({ path }) => {
            if (path.id === 'unknown') throw new Error('missing');
            return { data: {} };
          },
        },
      },
    },
    { host: 'opencode', reportErrors: false },
  );
  const emit = (type, properties) => plugin.event({ event: { type, properties } });

  // (a) Mid-turn session.idle without prior busy: pending prompt cancelled, alerted prompt closed.
  await emit('permission.asked', { sessionID: 'mid-pending', id: 'p0' });
  await emit('session.idle', { sessionID: 'mid-pending' });

  await emit('permission.asked', { sessionID: 'mid-alerted', id: 'p1' });
  // (b) Subagent with busy + alerted prompt + idle -> SessionEnd (not Finished).
  await emit('session.created', { info: { id: 'sub', parentID: 'root' } });
  await emit('session.status', { sessionID: 'sub', status: { type: 'busy' } });
  await emit('question.asked', { sessionID: 'sub', id: 'q1' });
  // (c) Unknown parent with busy + alerted prompt + idle -> SessionEnd (not Finished).
  await emit('session.status', { sessionID: 'unknown', status: { type: 'busy' } });
  await emit('permission.asked', { sessionID: 'unknown', id: 'p2' });
  // (d) Session still waiting on prompt when dispose() runs -> SessionEnd.
  await emit('permission.asked', { sessionID: 'on-dispose', id: 'p3' });

  await pause(1700);
  await emit('session.idle', { sessionID: 'mid-alerted' });
  await emit('session.idle', { sessionID: 'sub' });
  await emit('session.idle', { sessionID: 'unknown' });
  await plugin.dispose();

  const bySession = (id) =>
    records()
      .filter((r) => r.session_id === id)
      .map((r) => r.hook_event_name);
  assert.deepEqual(bySession('mid-pending'), []);
  assert.deepEqual(bySession('mid-alerted'), ['PromptOpen', 'SessionEnd']);
  assert.deepEqual(bySession('sub'), ['Started', 'PromptOpen', 'SessionEnd']);
  assert.deepEqual(bySession('unknown'), ['Started', 'PromptOpen', 'SessionEnd']);
  assert.deepEqual(bySession('on-dispose'), ['PromptOpen', 'SessionEnd']);
});

test('#12 and #20 PROBE strips --input-type from NODE_OPTIONS and omits empty existingPath', (t) => {
  const { root } = withTempEnv(t);
  const cliScript = join(root, 'version-cli.mjs');
  writeFileSync(
    cliScript,
    `import { delimiter } from 'node:path';
if (process.env.PATH.split(delimiter).some((part) => part === '')) {
  process.stderr.write('empty PATH segment: ' + JSON.stringify(process.env.PATH));
  process.exit(2);
}
console.log('0.5.4-main.g1234567');
`,
  );

  // Verify bridge.mjs childEnvironment omits empty existingPath.
  const emptyPathEnv = childEnvironment({ command: '/opt/bin/greatping', args: [] }, { PATH: '' });
  assert.equal(emptyPathEnv.PATH.split(delimiter).includes(''), false);
  assert.equal(emptyPathEnv.PATH.endsWith(delimiter), false);
  const missingPathEnv = childEnvironment({ command: '/opt/bin/greatping', args: [] }, {});
  assert.equal(missingPathEnv.PATH.split(delimiter).includes(''), false);

  // Verify plugins.ts launcherVersion strips --input-type and omits empty PATH.
  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevPath = process.env.PATH;
  t.after(() => {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  });
  process.env.PATH = '';
  for (const opts of [
    '--input-type=module',
    '--input-type module',
    '"--input-type=module"',
    '--no-warnings --input-type=module',
  ]) {
    process.env.NODE_OPTIONS = opts;
    const version = launcherVersion(
      { command: process.execPath, args: [cliScript] },
      process.execPath,
    );
    assert.equal(version, '0.5.4-main.g1234567', `NODE_OPTIONS=${opts}`);
  }
});

test('#22 outdatedSkills ignores native hosts such as deepseek-harness and kilo', async (t) => {
  withTempEnv(t, { CI: '1' });
  const sharedSkillDir = skillDir('deepseek-harness');
  mkdirSync(sharedSkillDir, { recursive: true });
  writeFileSync(
    join(sharedSkillDir, 'SKILL.md'),
    '---\nname: greatping\ndescription: outdated\n---\n# GreatPing\n',
  );
  const print = fingerprint(sharedSkillDir);

  // Record the skill as user-owned for native hosts only (matching fingerprint so state === 'outdated').
  recordAsset({
    kind: 'skill',
    path: sharedSkillDir,
    host: 'deepseek-harness',
    hosts: ['deepseek-harness', 'kilo'],
    fingerprint: print,
  });
  assert.equal(skillState('deepseek-harness'), 'outdated');

  let captured = '';
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    captured += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    return true;
  };
  try {
    const code = await offerSkillUpdate();
    assert.equal(code, 0);
    assert.equal(captured, '', 'native hosts must not be reported as outdated skills');

    // Now also record for a non-native host sharing ~/.agents/skills/greatping.
    recordAsset({
      kind: 'skill',
      path: sharedSkillDir,
      host: 'codex',
      hosts: ['deepseek-harness', 'kilo', 'codex'],
      fingerprint: print,
    });
    assert.equal(skillState('codex'), 'outdated');
    const code2 = await offerSkillUpdate();
    assert.equal(code2, 0);
    assert.match(captured, /Codex/);
    assert.doesNotMatch(captured, /DeepSeek|Kilo/);
  } finally {
    process.stderr.write = origWrite;
  }
});

test('#23 opencode-v2 resolves unknown parent on location-less session.created and clears resubscribe timer on abort', async (t) => {
  const { root, env } = withTempEnv(t);
  const log = join(root, 'events.ndjson');
  const cliScript = join(root, 'cli.mjs');
  writeFileSync(
    cliScript,
    `import { appendFileSync } from 'node:fs';
if (process.argv.includes('adapter-capabilities')) { console.log('opencode,hook-batch'); process.exit(0); }
let text = '';
for await (const c of process.stdin) text += c;
for (const line of text.trim().split('\\n').filter(Boolean)) appendFileSync(${JSON.stringify(log)}, line + '\\n');
`,
  );
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'opencode.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];

  const location = { directory: '/project' };
  const sessions = {
    ses_root: { id: 'ses_root', location, time: {} },
    // ses_transient_parent starts missing, then ses_child2 can be looked up directly later.
    ses_child2: { id: 'ses_child2', parentID: 'ses_missing_parent', location, time: {} },
  };
  const queued = [];
  let wake = null;
  let breakNext = false;
  const ctx = {
    location,
    session: {
      hook: async () => {},
      get: async ({ sessionID }) => {
        const info = sessions[sessionID];
        if (!info) throw new Error('not found');
        return info;
      },
    },
    mcp: { transform: async () => {} },
    skill: { transform: async () => {} },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (breakNext) {
              breakNext = false;
              return;
            }
            if (queued.length) {
              yield queued.shift();
              continue;
            }
            await new Promise((done) => {
              wake = done;
              signal.addEventListener('abort', done, { once: true });
            });
          }
        },
      }),
    },
  };
  const emit = async (type, data) => {
    queued.push({ id: `e_${queued.length}`, type, created: Date.now(), data });
    wake?.();
    await pause(30);
  };

  const dispose = await openCode2Setup(ctx);
  // (a) Parent not in `known` yet, no `data.location` on child's session.created.
  await emit('session.created', { sessionID: 'ses_child1', parentID: 'ses_root' });
  await emit('permission.asked', { id: 'per_1', sessionID: 'ses_child1' });
  // (b) Parent lookup fails on session.created; must NOT permanently cache own: false.
  await emit('session.created', { sessionID: 'ses_child2', parentID: 'ses_missing_parent' });
  await emit('permission.asked', { id: 'per_2', sessionID: 'ses_child2' });
  await pause(1700);

  // (c) Break stream so resubscribe timer starts, then immediately dispose.
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  breakNext = true;
  wake?.();
  await pause(30);
  // Unref'd timer should not increase active ref'd Timeout count.
  const timeoutsDuring = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  assert.equal(timeoutsDuring, timeoutsBefore);
  await dispose();

  assert.deepEqual(
    records()
      .filter((r) => r.hook_event_name === 'PromptOpen')
      .map((r) => r.session_id)
      .sort(),
    ['ses_child1', 'ses_child2'],
  );
});

test('#32 Pi skips events() when nested and caches tools/list in memory and on disk', async (t) => {
  const { root, env } = withTempEnv(t);
  const TOOLS_SYM = Symbol.for('greatping.pi.tools');
  const NESTED_SYM = Symbol.for('greatping.pi.nested');
  const USED_SYM = Symbol.for('greatping.pi.used');
  const prevParent = process.env.GREATPING_PI_PARENT;
  t.after(() => {
    delete globalThis[TOOLS_SYM];
    delete globalThis[NESTED_SYM];
    delete globalThis[USED_SYM];
    if (prevParent === undefined) delete process.env.GREATPING_PI_PARENT;
    else process.env.GREATPING_PI_PARENT = prevParent;
  });

  // Prepare built Pi package with pi-ai stub in temp dir.
  const pkgDir = join(root, 'pi-pkg');
  cpSync(join(repo, 'plugins/pi/greatping'), pkgDir, { recursive: true });
  const stub = join(pkgDir, 'node_modules/@earendil-works/pi-ai');
  mkdirSync(stub, { recursive: true });
  writeFileSync(
    join(stub, 'package.json'),
    '{"name":"@earendil-works/pi-ai","type":"module","main":"index.js"}',
  );
  writeFileSync(join(stub, 'index.js'), 'export const Type = { Unsafe: (schema) => schema };\n');

  const log = join(root, 'pi-cli.log');
  const cliScript = join(root, 'pi-cli.mjs');
  const writeCli = (toolName) =>
    writeFileSync(
      cliScript,
      `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('adapter-capabilities')) {
  appendFileSync(${JSON.stringify(log)}, 'probe\\n');
  console.log('pi,hook-batch');
  process.exit(0);
}
if (process.argv.includes('mcp')) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {} } }));
    } else if (msg.method === 'tools/list') {
      appendFileSync(${JSON.stringify(log)}, 'tools/list\\n');
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: ${JSON.stringify(toolName)}, description: 'desc', inputSchema: { type: 'object', properties: {} } }] } }));
    } else if (msg.method === 'tools/call') {
      appendFileSync(${JSON.stringify(log)}, 'tools/call:' + msg.params.name + '\\n');
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ran' }], structuredContent: { ok: true } } }));
    }
  });
}
`,
    );
  writeCli('notify');

  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping/plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'pi.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  const logLines = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const loadPi = async () => {
    const mod = await import(`${pathToFileURL(join(pkgDir, 'index.js')).href}?${Math.random()}`);
    const registered = [];
    const handlers = new Map();
    await mod.default({
      on: (name, fn) => handlers.set(name, fn),
      registerTool: (tool) => registered.push(tool),
    });
    return { registered, handlers };
  };

  // (a) Nested Pi must NOT spawn adapter-capabilities (no-op queue), but DOES load tools.
  delete globalThis[TOOLS_SYM];
  delete globalThis[NESTED_SYM];
  process.env.GREATPING_PI_PARENT = String(process.ppid);
  const first = await loadPi();
  await pause(100);
  assert.equal(first.registered.length, 1);
  assert.equal(first.registered[0].name, 'greatping_notify');
  assert.deepEqual(logLines(), ['tools/list'], 'nested Pi must not spawn adapter-capabilities');

  const cacheFile = join(pluginDir, 'pi.tools.json');
  assert.equal(existsSync(cacheFile), true, 'disk cache written');
  if (process.platform !== 'win32') assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(pluginDir).filter((f) => f.endsWith('.tmp')),
    [],
  );

  // (b) Second load hits globalThis memory cache -> no extra tools/list spawn.
  const second = await loadPi();
  assert.equal(second.registered[0].name, 'greatping_notify');
  assert.deepEqual(logLines(), ['tools/list']);

  // Verify cached tool execute() still works.
  const execResult = await second.registered[0].execute('id', {}, undefined, undefined, {
    cwd: root,
  });
  assert.equal(execResult.content[0].text, 'ran');
  assert.deepEqual(execResult.details, { ok: true });

  // (c) Clear memory cache -> third load hits disk cache -> no extra tools/list spawn.
  delete globalThis[TOOLS_SYM];
  const third = await loadPi();
  assert.equal(third.registered[0].name, 'greatping_notify');
  assert.equal(logLines().filter((l) => l === 'tools/list').length, 1);

  // (d) Corrupt disk cache (both bad JSON and bad tool shape) fails open and re-queries.
  delete globalThis[TOOLS_SYM];
  writeFileSync(cacheFile, '{corrupt json');
  const fourth = await loadPi();
  assert.equal(fourth.registered[0].name, 'greatping_notify');
  assert.equal(logLines().filter((l) => l === 'tools/list').length, 2);

  delete globalThis[TOOLS_SYM];
  const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
  writeFileSync(cacheFile, JSON.stringify({ ...parsed, tools: [{ bad: true }] }));
  const fifth = await loadPi();
  assert.equal(fifth.registered[0].name, 'greatping_notify');
  assert.equal(logLines().filter((l) => l === 'tools/list').length, 3);

  // (e) Updating the launcher invalidates memory & disk cache (mtime/size change).
  writeCli('notify_v2_renamed');
  const sixth = await loadPi();
  assert.equal(sixth.registered[0].name, 'greatping_notify_v2_renamed');
  assert.equal(logLines().filter((l) => l === 'tools/list').length, 4);

  // (f) Read-only plugins dir fails open cleanly without blocking tool registration.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    delete globalThis[TOOLS_SYM];
    rmSync(cacheFile, { force: true });
    chmodSync(pluginDir, 0o500);
    try {
      const seventh = await loadPi();
      assert.equal(seventh.registered[0].name, 'greatping_notify_v2_renamed');
      assert.equal(logLines().filter((l) => l === 'tools/list').length, 5);
    } finally {
      chmodSync(pluginDir, 0o700);
    }
  }

  // (g) Opaque binary/shim launcher (like Volta) whose path/mtime/size stay identical
  // still invalidates the disk cache when `--version` changes behind the shim.
  if (process.platform !== 'win32') {
    const versionFile = join(root, 'shim-version.txt');
    const toolFile = join(root, 'shim-tool.txt');
    const shim = join(root, 'greatping-shim');
    writeFileSync(versionFile, '0.6.0');
    writeFileSync(toolFile, 'notify_v06');
    writeFileSync(
      shim,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv.includes('--version')) {
  console.log(readFileSync(${JSON.stringify(versionFile)}, 'utf8').trim());
  process.exit(0);
}
if (process.argv.includes('mcp')) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: {} } }));
    } else if (msg.method === 'tools/list') {
      appendFileSync(${JSON.stringify(log)}, 'shim-tools/list\\n');
      const name = readFileSync(${JSON.stringify(toolFile)}, 'utf8').trim();
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name, description: 'desc', inputSchema: { type: 'object', properties: {} } }] } }));
    }
  });
}
`,
    );
    chmodSync(shim, 0o755);
    writeFileSync(
      join(pluginDir, 'pi.json'),
      JSON.stringify({
        version: 1,
        launcher: { command: shim, args: [] },
        finished: true,
        alerts: ['questions', 'permissions', 'tool-input'],
      }),
    );

    delete globalThis[TOOLS_SYM];
    const shimFirst = await loadPi();
    assert.equal(shimFirst.registered[0].name, 'greatping_notify_v06');
    assert.equal(logLines().filter((l) => l === 'shim-tools/list').length, 1);

    // Same version, cleared memory cache -> hits disk cache.
    delete globalThis[TOOLS_SYM];
    const shimCached = await loadPi();
    assert.equal(shimCached.registered[0].name, 'greatping_notify_v06');
    assert.equal(logLines().filter((l) => l === 'shim-tools/list').length, 1);

    // Upgrade behind unchanged shim file -> version changes -> disk cache invalidated.
    writeFileSync(versionFile, '0.7.0');
    writeFileSync(toolFile, 'notify_v07');
    delete globalThis[TOOLS_SYM];
    const shimUpgraded = await loadPi();
    assert.equal(shimUpgraded.registered[0].name, 'greatping_notify_v07');
    assert.equal(logLines().filter((l) => l === 'shim-tools/list').length, 2);
  }
});

test('removeNativeAdapter("pi") removes pi.tools.json cache without leaving orphan files', (t) => {
  const { env } = withTempEnv(t);
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping', 'plugins');
  mkdirSync(pluginDir, { recursive: true });
  const toolsCache = join(pluginDir, 'pi.tools.json');
  const capsCache = join(pluginDir, 'pi.capabilities.json');
  writeFileSync(toolsCache, JSON.stringify({ key: 'k', tools: [] }));
  writeFileSync(capsCache, JSON.stringify({ capabilities: [] }));

  removeNativeAdapter('pi');
  assert.equal(existsSync(toolsCache), false, 'pi.tools.json must be removed');
  assert.equal(existsSync(capsCache), false, 'pi.capabilities.json must be removed');
  assert.equal(existsSync(pluginDir), false, 'empty plugins dir must be cleaned up');
});

test('pi adapter ui_prompt_start treats prototype keys as generic input reason', async (t) => {
  const { root, env } = withTempEnv(t);
  const pluginDir = join(env.XDG_CONFIG_HOME, 'greatping', 'plugins');
  mkdirSync(pluginDir, { recursive: true });
  const eventsLog = join(root, 'pi-events.ndjson');
  const cliScript = join(root, 'pi-hook-cli.mjs');
  writeFileSync(
    cliScript,
    `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'adapter-capabilities') { console.log(JSON.stringify({ capabilities: [] })); process.exit(0); }
if (args[0] === 'mcp') { process.exit(0); }
if (args[0] === 'hook') {
  const payload = readFileSync(0, 'utf8').trim();
  if (payload) appendFileSync(${JSON.stringify(eventsLog)}, payload + '\\n');
}
`,
  );
  writeFileSync(
    join(pluginDir, 'pi.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: [cliScript] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );

  // Provide a minimal stub for `@earendil-works/pi-ai` so `plugins/shared/pi.js` can load directly.
  const stubDir = join(root, 'node_modules', '@earendil-works', 'pi-ai');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, 'package.json'),
    '{"name":"@earendil-works/pi-ai","type":"module","main":"index.js"}',
  );
  writeFileSync(join(stubDir, 'index.js'), 'export const Type = { Unsafe: (s) => s };\n');
  const piDir = join(root, 'pi-adapter');
  cpSync(join(repo, 'plugins/pi/greatping'), piDir, { recursive: true });
  const runner = join(root, 'run-pi-proto.mjs');
  writeFileSync(
    runner,
    `import GreatPing from ${JSON.stringify(pathToFileURL(join(piDir, 'index.js')).href)};
const handlers = new Map();
const pi = {
  on(name, fn) { handlers.set(name, fn); },
  registerTool() {},
};
await GreatPing(pi);
const ctx = { cwd: ${JSON.stringify(root)}, sessionManager: { getSessionId: () => 'sess-pi-proto' } };
handlers.get('ui_prompt_start')({ kind: 'toString' }, ctx);
await new Promise((r) => setTimeout(r, 1500));
await handlers.get('session_shutdown')({ reason: 'quit' }, ctx);
`,
  );
  const res = spawnSync(process.execPath, [runner], {
    cwd: root,
    env: { ...process.env, ...env, GREATPING_PI_PARENT: '' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(eventsLog), true, 'prompt open event must be emitted');
  const lines = readFileSync(eventsLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const open = lines.find((e) => e.hook_event_name === 'PromptOpen');
  assert.ok(open, `expected PromptOpen in ${JSON.stringify(lines)}`);
  assert.equal(open.reason, 'input', 'prototype key event.kind must map to "input"');
});
