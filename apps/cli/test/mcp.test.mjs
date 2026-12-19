import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEFAULT_API_URL } from '../src/config.ts';
import { openAsPhone, pairedConfig } from './fixtures/account.mjs';

async function session(mode, run, paired = true, agent = '', readyHeader = agent ? '1' : '') {
  const root = mkdtempSync(join(tmpdir(), 'greatping-mcp-'));
  const cfg = join(root, '.config', 'greatping');
  mkdirSync(cfg, { recursive: true });
  const config = join(cfg, 'config.json');
  if (paired)
    writeFileSync(
      config,
      JSON.stringify(
        {
          ...pairedConfig(DEFAULT_API_URL),
          ...(agent ? { hostReadiness: { headerSeen: true, ready: true } } : {}),
        },
        null,
        2,
      ),
    );
  const before = paired ? readFileSync(config, 'utf8') : null;
  const log = join(root, 'calls.jsonl');
  const child = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      new URL('./ts-resolve.mjs', import.meta.url).pathname,
      '--import',
      // Use the same simulated phone built alongside the archive. Compiling
      // its TypeScript protocol on the first tools/call can consume the entire
      // response deadline before the phone even gets the question.
      process.env.GREATPING_TEST_OPERATIONS_FETCH_FIXTURE
        ? pathToFileURL(process.env.GREATPING_TEST_OPERATIONS_FETCH_FIXTURE).href
        : new URL('./fixtures/operations-fetch.mjs', import.meta.url).href,
      process.env.GREATPING_TEST_CLI ?? new URL('../dist/index.js', import.meta.url).pathname,
      'mcp',
    ],
    {
      env: {
        ...process.env,
        HOME: root,
        XDG_CONFIG_HOME: join(root, '.config'),
        CODEX_HOME: join(root, '.codex'),
        GREATPING_TEST_MODE: mode,
        GREATPING_TEST_LOG: log,
        GREATPING_MCP_HOST: agent,
        GREATPING_TEST_HOSTS_READY: readyHeader,
        NO_COLOR: '1',
      },
      stdio: mode === 'cancel' ? ['pipe', 'pipe', 'pipe', 'ipc'] : 'pipe',
    },
  );
  const closed = once(child, 'close');
  let id = 0,
    stderr = '';
  const pending = new Map();
  child.stderr.on('data', (s) => {
    stderr += s;
  });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    const id =
      message.method === 'notifications/greatping/cancellation'
        ? message.params.requestId
        : message.id;
    const wait = pending.get(id);
    if (wait) {
      pending.delete(id);
      clearTimeout(wait.timer);
      wait.resolve(message);
    }
  });
  const request = (method, params = {}) => {
    const requestId = ++id;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`MCP timeout ${method}: ${stderr}`));
      }, 4000);
      pending.set(requestId, { resolve, reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
    return { id: requestId, promise };
  };
  const notify = (method, params = {}) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  try {
    const init = await request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: agent ? 'mcp' : 'codex-mcp-client', version: '1' },
    }).promise;
    assert.equal(init.error, undefined, JSON.stringify(init));
    notify('notifications/initialized');
    await run({
      request,
      notify,
      child,
      log,
      root,
      calls: () => (existsSync(log) ? completeCalls(readFileSync(log, 'utf8')) : []),
    });
    assert.equal(paired ? readFileSync(config, 'utf8') : null, before);
  } finally {
    child.kill('SIGTERM');
    await closed;
    lines.close();
    for (const value of pending.values()) {
      clearTimeout(value.timer);
      value.reject(new Error('MCP closed'));
    }
    rmSync(root, { recursive: true, force: true });
  }
}
/** A concurrent append may expose an empty file or unfinished last JSONL record. */
function completeCalls(text) {
  const end = text.lastIndexOf('\n');
  return end < 0 ? [] : text.slice(0, end).split('\n').filter(Boolean).map(JSON.parse);
}

/** The request bodies the server received; manifest checks are left out. */
const created = (calls) => calls().filter((c) => c.path === '/v1/requests');

const call = async (request, name, args = {}) => {
  const response = await request('tools/call', { name, arguments: args }).promise;
  assert.equal(response.error, undefined, JSON.stringify(response));
  return response.result;
};

test('MCP advertises five tools with output schemas and correct annotations', async () => {
  await session('answered', async ({ request }) => {
    const response = await request('tools/list').promise;
    assert.equal(response.error, undefined, JSON.stringify(response));
    const tools = response.result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'ask_user',
      'get_status',
      'notify',
      'pause_alerts',
      'resume_alerts',
    ]);
    for (const tool of tools) {
      assert.ok(tool.outputSchema);
      assert.equal(tool.outputSchema.type, 'object');
    }
    assert.equal(tools.find((t) => t.name === 'get_status').annotations.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === 'notify').annotations.idempotentHint, false);
  });
});
test('MCP status is read only and does not expose credentials or device names', async () => {
  await session('answered', async ({ request, calls, root }) => {
    const result = await call(request, 'get_status');
    assert.equal(result.structuredContent.connection, 'connected');
    assert.equal(result.structuredContent.deviceCount, 1);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private-account/);
    assert.deepEqual(
      calls().map((c) => [c.method, c.path]),
      [['GET', '/v1/machine/me']],
    );
    assert.equal(existsSync(join(root, '.config', 'greatping', 'installation.json')), false);
  });
});
test('MCP status distinguishes unpaired, revoked and unreachable', async () => {
  for (const [mode, paired, expected] of [
    ['answered', false, 'unpaired'],
    ['revoked', true, 'revoked'],
    ['network', true, 'unreachable'],
  ]) {
    await session(
      mode,
      async ({ request, calls }) => {
        const result = await call(request, 'get_status');
        assert.equal(result.structuredContent.connection, expected);
        assert.equal(result.structuredContent.deviceCount, null);
        if (!paired) assert.equal(calls().length, 0);
      },
      paired,
    );
  }
});
test('MCP notify returns accepted/paused and supports titles without claiming delivery', async () => {
  for (const mode of ['answered', 'paused'])
    await session(mode, async ({ request, calls }) => {
      const result = await call(request, 'notify', { message: 'Build complete', title: 'CI' });
      assert.deepEqual(result.structuredContent, {
        requestId: 'test-request',
        status: mode === 'paused' ? 'paused' : 'accepted',
      });
      const [sent] = created(calls);
      assert.equal(sent.body.kind, 'notify');
      assert.equal(sent.body.host, 'codex');
      // Only the account's devices can read what was sent.
      assert.doesNotMatch(JSON.stringify(sent.body), /Build complete|"CI"/);
      assert.deepEqual(openAsPhone(sent.body.envelope), { body: 'Build complete', title: 'CI' });
      assert.doesNotMatch(result.content[0].text, /delivered|Notification sent/);
    });
});
test('a registered Vibe stdio server identifies an otherwise generic MCP client', async () => {
  await session(
    'answered',
    async ({ request, calls }) => {
      const result = await call(request, 'notify', { message: 'A fixture message' });
      assert.equal(result.structuredContent.status, 'accepted');
      assert.equal(created(calls)[0].body.host, 'vibe');
    },
    true,
    'vibe',
  );
});

test('MCP pause/resume uses bounded durations and changes only this computer', async () => {
  await session('answered', async ({ request, calls }) => {
    const before = Date.now();
    const paused = await call(request, 'pause_alerts', { durationSeconds: 120 });
    assert.ok(paused.structuredContent.alertsPausedUntil >= before + 120000);
    const resumed = await call(request, 'resume_alerts');
    assert.equal(resumed.structuredContent.alertsPausedUntil, null);
    const invalid = await call(request, 'pause_alerts', { durationSeconds: 0 });
    assert.equal(invalid.isError, true);
    assert.equal(calls().length, 2);
  });
});
test('MCP questions distinguish answers and expiry and accept comma-bearing choices', async () => {
  for (const mode of ['answered', 'expired'])
    await session(mode, async ({ request, calls }) => {
      const result = await call(request, 'ask_user', {
        question: 'Continue?',
        choices: ['Yes, continue', 'No'],
        timeoutSeconds: 10,
      });
      assert.equal(result.structuredContent.status, mode);
      assert.equal(result.structuredContent.requestId, 'test-request');
      const [sent] = created(calls);
      const content = openAsPhone(sent.body.envelope);
      assert.deepEqual(content.choices, ['Yes, continue', 'No']);
      // Choices are suggestions for an agent: own words are allowed unless it says otherwise.
      assert.equal(content.allowText, true);
      assert.equal(sent.body.hint, 'choices_text');
      assert.equal(sent.body.host, 'codex');
      assert.equal(Boolean(result.isError), mode === 'expired');
    });
});
test('MCP strict questions and free-text questions send no own-words flag', async () => {
  await session('answered', async ({ request, calls }) => {
    await call(request, 'ask_user', {
      question: 'Deploy?',
      choices: ['Yes', 'No'],
      allowText: false,
      timeoutSeconds: 10,
    });
    await call(request, 'ask_user', { question: 'Which region?', timeoutSeconds: 10 });
    const sent = created(calls);
    assert.equal(sent.length, 2);
    for (const { body } of sent) assert.equal(openAsPhone(body.envelope).allowText, undefined);
    assert.deepEqual(
      sent.map(({ body }) => body.hint),
      ['yes_no', 'text'],
    );
  });
});
test('MCP cancellation during creation withdraws the question once its ID arrives', async () => {
  await session('cancel', async ({ request, notify, calls, child }) => {
    const creating = once(child, 'message').then(([event]) => event);
    const pending = request('tools/call', {
      name: 'ask_user',
      arguments: { question: 'Continue?' },
      _meta: { 'greatping/cancellation': 1 },
    });
    assert.equal(await Promise.race([creating, pending.promise]), 'creating');
    notify('notifications/cancelled', { requestId: pending.id, reason: 'User cancelled' });
    // The pong proves the server read the preceding cancellation before the
    // fixture releases the create response. The SDK suppresses the normal reply.
    const pong = await request('ping').promise;
    assert.equal(pong.error, undefined);
    child.send('release');
    const ack = await pending.promise;
    assert.equal(ack.method, 'notifications/greatping/cancellation');
    assert.deepEqual(ack.params, { requestId: pending.id, confirmed: true });
    assert.deepEqual(
      calls()
        .map((c) => c.path)
        .filter((path) => path !== '/v1/manifests'),
      ['/v1/requests', '/v1/requests/test-request/cancel'],
    );
  });
});
test('MCP refuses an answer the account did not sign and withdraws the question', async () => {
  await session('forged', async ({ request, calls }) => {
    const result = await call(request, 'ask_user', { question: 'Deploy?', timeoutSeconds: 10 });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /could not be verified/);
    assert.doesNotMatch(JSON.stringify(result.structuredContent), /"answer"/);
    assert.ok(calls().some((c) => c.path === '/v1/requests/test-request/cancel'));
  });
});
test('MCP failures have a structured error without leaking the credential', async () => {
  await session('revoked', async ({ request }) => {
    const result = await call(request, 'notify');
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, 'error');
    assert.equal(result.structuredContent.code, 'unauthorized');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE TOKEN/);
  });
});

test('MCP status leaves the saved pairing as it is when the service reports readiness', async () => {
  // The session checks that config.json is byte for byte the same afterwards.
  await session(
    'answered',
    async ({ request }) => {
      const result = await call(request, 'get_status');
      assert.equal(result.structuredContent.connection, 'connected');
    },
    true,
    '',
    '1',
  );
});

test('MCP status preserves cancellation recovery and the next mutating tool reconciles it', async () => {
  await session('answered', async ({ request, calls, root }) => {
    const path = join(root, '.config', 'greatping', 'config.json');
    const pending = { requestId: 'test-request', expiresAt: Date.now() + 60000 };
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...saved, pendingQuestionCancellations: [pending] }));
    await call(request, 'get_status');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).pendingQuestionCancellations, [
      pending,
    ]);
    assert.equal(
      calls().some((item) => item.path.endsWith('/cancel')),
      false,
    );
    const result = await call(request, 'notify', {
      message: 'Synthetic recovered MCP notification',
    });
    assert.equal(result.structuredContent.status, 'accepted');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).pendingQuestionCancellations, undefined);
    assert.deepEqual(
      calls()
        .filter((item) => item.path.endsWith('/cancel'))
        .map((item) => item.path),
      ['/v1/requests/test-request/cancel'],
    );
  });
});
