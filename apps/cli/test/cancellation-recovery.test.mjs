import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  configPath,
  DEFAULT_API_URL,
  loadConfig,
  removeConfig,
  saveConfig,
  updateConfig,
} from '../src/config.ts';
import { sealRequest, UnverifiedAnswerError } from '../src/content.ts';
import { askQuestion, sendNotice, waitForAnswer } from '../src/operations.ts';
import {
  reconcileQuestionCancellations,
  withdrawQuestion,
  withdrawQuestionByKey,
} from '../src/question-cancellation.ts';
import { answerFor, openAsPhone, pairedConfig } from './fixtures/account.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const intent = () => ({ requestId: 'req_cancelled', expiresAt: Date.now() + 60000 });
const request = (value) => ({ id: value.requestId, expiresAt: value.expiresAt });
async function home(run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping cancellation recovery '));
  const before = process.env.XDG_CONFIG_HOME;
  const originalFetch = globalThis.fetch;
  const originalRename = fs.renameSync;
  process.env.XDG_CONFIG_HOME = root;
  const config = pairedConfig(DEFAULT_API_URL);
  saveConfig(config);
  try {
    await run({ root, config });
  } finally {
    globalThis.fetch = originalFetch;
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
    rmSync(root, { recursive: true, force: true });
  }
}

test('failed withdrawal is durably recorded before HTTP and a later mutation reconciles exactly that ID', async () =>
  home(async ({ config }) => {
    const pending = intent();
    let attempts = 0;
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/cancel')) {
        assert.deepEqual(loadConfig().pendingQuestionCancellations, [pending]);
        if (++attempts === 1)
          return Response.json({ error: { code: 'temporary' } }, { status: 503 });
        return Response.json({ id: pending.requestId, status: 'cancelled' });
      }
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST')
        return Response.json({ id: 'req_notice', status: 'pending' });
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      withdrawQuestion(config, request(pending)),
      /withdrawal could not be confirmed/,
    );
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [pending]);
    assert.deepEqual(await sendNotice('Synthetic recovery notice'), {
      requestId: 'req_notice',
      status: 'accepted',
    });
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
    assert.deepEqual(calls.slice(0, 2), [
      '/v1/requests/req_cancelled/cancel',
      '/v1/requests/req_cancelled/cancel',
    ]);
  }));

test('local persistence failure still attempts HTTP withdrawal and remains visible', async () =>
  home(async ({ config }) => {
    const originalRename = fs.renameSync;
    let attempted = false;
    fs.renameSync = (from, to) => {
      if (to === configPath()) throw Error('Synthetic config write failure');
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    globalThis.fetch = async () => {
      attempted = true;
      return new Response(null, { status: 204 });
    };
    await assert.rejects(
      withdrawQuestion(config, request(intent())),
      /withdrawal was accepted, but local cancellation recovery/,
    );
    assert.equal(attempted, true);
  }));

test('a failed local acknowledgement keeps recovery even after the server accepted withdrawal', async () =>
  home(async ({ config }) => {
    const pending = intent();
    const originalRename = fs.renameSync;
    globalThis.fetch = async () => {
      fs.renameSync = (from, to) => {
        if (to === configPath()) throw Error('Synthetic cleanup write failure');
        return originalRename(from, to);
      };
      syncBuiltinESMExports();
      return Response.json({ id: pending.requestId, status: 'cancelled' });
    };
    await assert.rejects(
      withdrawQuestion(config, request(pending)),
      /local cancellation recovery could not be saved/,
    );
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [pending]);
    fs.renameSync = originalRename;
    syncBuiltinESMExports();
    globalThis.fetch = async () => Response.json({ id: pending.requestId, status: 'cancelled' });
    await reconcileQuestionCancellations(config);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
  }));

for (const lifecycle of ['logout', 'uninstall', 're-pair'])
  test(`withdrawal completion cannot restore or overwrite configuration after ${lifecycle}`, async () =>
    home(async ({ config }) => {
      const pending = intent();
      let resolve;
      globalThis.fetch = async () =>
        new Promise((done) => {
          resolve = done;
        });
      const withdrawal = withdrawQuestion(config, request(pending));
      const rejected = assert.rejects(withdrawal, /local cancellation recovery/);
      assert.deepEqual(loadConfig().pendingQuestionCancellations, [pending]);
      if (lifecycle === 'logout') saveConfig({ apiUrl: DEFAULT_API_URL });
      if (lifecycle === 'uninstall') removeConfig(config);
      const replacement = {
        ...config,
        machineToken: 'replacement-token',
        pendingQuestionCancellations: [
          { requestId: 'req_new_pairing', expiresAt: pending.expiresAt },
        ],
      };
      if (lifecycle === 're-pair') saveConfig(replacement);
      resolve(Response.json({ id: pending.requestId, status: 'cancelled' }));
      await rejected;
      if (lifecycle === 're-pair') {
        assert.equal(loadConfig().machineToken, replacement.machineToken);
        assert.deepEqual(
          loadConfig().pendingQuestionCancellations,
          replacement.pendingQuestionCancellations,
        );
      } else {
        assert.equal(loadConfig().machineToken, undefined);
        assert.equal(loadConfig().pendingQuestionCancellations, undefined);
      }
      if (lifecycle === 'uninstall') assert.equal(existsSync(configPath()), false);
    }));

test('recovery never uses a replacement pairing to cancel an older question', async () =>
  home(async ({ config }) => {
    saveConfig({
      ...config,
      machineToken: 'replacement-token',
      pendingQuestionCancellations: [intent()],
    });
    let requests = 0;
    globalThis.fetch = async () => {
      requests++;
      throw Error('Unexpected request');
    };
    await assert.rejects(reconcileQuestionCancellations(config), /Local pairing changed/);
    assert.equal(requests, 0);
  }));

test('expired and authoritatively absent requests leave the queue; provider failures retain it and rotate', async () =>
  home(async ({ config }) => {
    const first = intent(),
      second = { ...intent(), requestId: 'req_other' };
    saveConfig({
      ...config,
      pendingQuestionCancellations: [
        { requestId: 'req_expired', expiresAt: Date.now() - 1 },
        first,
        second,
      ],
    });
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(new URL(url).pathname);
      return calls.length === 1
        ? Response.json({ error: { code: 'temporary' } }, { status: 503 })
        : Response.json({ error: { code: 'not_found' } }, { status: 404 });
    };
    await reconcileQuestionCancellations(config);
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [second, first]);
    await reconcileQuestionCancellations(config);
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [first]);
    assert.deepEqual(calls, ['/v1/requests/req_cancelled/cancel', '/v1/requests/req_other/cancel']);
  }));

test('recovery retry has a bounded network budget and preserves a timed-out intent', async () =>
  home(async ({ config }) => {
    const pending = intent();
    saveConfig({ ...config, pendingQuestionCancellations: [pending] });
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    const started = Date.now();
    await reconcileQuestionCancellations(config);
    assert.ok(Date.now() - started < 2500);
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [pending]);
  }));

test('a concurrent live ask is not withdrawn by another mutating operation', async () =>
  home(async () => {
    const controller = new AbortController();
    let created;
    const began = new Promise((resolve) => {
      created = resolve;
    });
    const cancellations = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const kind = JSON.parse(init.body).kind;
        return Response.json({
          id: kind === 'ask' ? 'req_live' : 'req_notice',
          status: 'pending',
          expiresAt: Date.now() + 60000,
        });
      }
      if (path === '/v1/requests/req_live' && init.method === 'GET')
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      if (path.endsWith('/cancel')) {
        cancellations.push(path);
        return Response.json({ id: 'req_live', status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const live = askQuestion('Synthetic live question', [], 10, {
      signal: controller.signal,
      onCreated: created,
    });
    await began;
    await sendNotice('Synthetic concurrent notice');
    assert.deepEqual(cancellations, []);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
    controller.abort();
    assert.equal((await live).status, 'cancelled');
    assert.deepEqual(cancellations, ['/v1/requests/req_live/cancel']);
  }));

test('an interrupted question the phone already answered is reported as answered, not withdrawn', async () =>
  home(async () => {
    const controller = new AbortController();
    let created;
    const began = new Promise((resolve) => {
      created = resolve;
    });
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST')
        return Response.json({ id: 'req_live', status: 'pending', expiresAt: Date.now() + 60000 });
      if (path === '/v1/requests/req_live' && init.method === 'GET')
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
        });
      // The answer landed before the withdrawal reached the service.
      if (path.endsWith('/cancel')) return Response.json({ id: 'req_live', status: 'answered' });
      throw Error(`Unexpected fixture route ${path}`);
    };
    const live = askQuestion('Synthetic live question', [], 10, {
      signal: controller.signal,
      onCreated: created,
    });
    await began;
    controller.abort();
    const result = await live;
    assert.equal(result.status, 'answered');
    assert.equal(result.answer, undefined, 'nothing unverified is returned');
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
  }));

const cli = process.env.GREATPING_TEST_CLI ?? new URL('../dist/index.js', import.meta.url).pathname;
test('a failed cancelled CLI process is recovered by the next fresh CLI process before its mutation', async () =>
  home(async ({ root }) => {
    const log = join(root, 'calls.jsonl');
    const mode = join(root, 'mode');
    writeFileSync(mode, 'fail');
    const preload = join(root, 'fetch.mjs');
    writeFileSync(
      preload,
      `import {appendFileSync,readFileSync} from 'node:fs';
const log=value=>appendFileSync(${JSON.stringify(log)},JSON.stringify(value)+'\\n');
globalThis.fetch=async(url,init)=>{
 const path=new URL(url).pathname;
 if(path==='/v1/manifests')return Response.json({manifests:[]});
 if(path==='/v1/requests'&&init.method==='POST'){
  const kind=JSON.parse(init.body).kind;log({event:'create',kind});
  if(kind==='ask')await new Promise(r=>setTimeout(r,250));
  return Response.json({id:kind==='ask'?'req_subprocess':'req_notice',status:'pending',expiresAt:Date.now()+60000});
 }
 if(path==='/v1/requests/req_subprocess/cancel'){
  const config=JSON.parse(readFileSync(${JSON.stringify(configPath())},'utf8'));
  log({event:'cancel',persisted:config.pendingQuestionCancellations?.some(v=>v.requestId==='req_subprocess')===true});
  if(readFileSync(${JSON.stringify(mode)},'utf8')==='fail')return Response.json({error:{code:'offline'}},{status:503});
  return Response.json({id:'req_subprocess',status:'cancelled'});
 }
 throw Error('Unexpected offline fixture route');
};`,
    );
    const env = { ...process.env, NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1' };
    const child = spawn(
      process.execPath,
      [
        '--import',
        preload,
        cli,
        'ask',
        'Synthetic subprocess question',
        '--json',
        '--timeout',
        '10s',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    const records = () =>
      existsSync(log)
        ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [];
    try {
      for (let i = 0; i < 300 && !records().length; i++) await delay(10);
      assert.equal(records()[0]?.kind, 'ask');
      child.kill('SIGTERM');
      assert.equal(await Promise.race([closed, delay(5000).then(() => 'hung')]), 1, stderr);
      assert.equal(
        loadConfig().pendingQuestionCancellations?.[0]?.requestId,
        'req_subprocess',
        'failed cancellation must survive this CLI process',
      );
      assert.match(stderr, /withdrawal could not be confirmed/);
      assert.equal(records()[1]?.persisted, true);
      writeFileSync(mode, 'success');
      const next = spawnSync(
        process.execPath,
        ['--import', preload, cli, 'notify', 'Synthetic next mutation', '--json'],
        { env, encoding: 'utf8', timeout: 5000 },
      );
      assert.equal(next.status, 0, next.stderr);
      assert.equal(loadConfig().pendingQuestionCancellations, undefined);
      assert.deepEqual(
        records().map(({ event, kind }) => [event, kind]),
        [
          ['create', 'ask'],
          ['cancel', undefined],
          ['cancel', undefined],
          ['create', 'notify'],
        ],
      );
    } finally {
      child.kill('SIGKILL');
    }
  }));

test('an answer that lands while the socket connects is read over HTTP, not refused', async () =>
  home(async ({ config }) => {
    let reads = 0;
    let erased = null;
    const sealed = { id: 'synthetic-envelope' };
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/req_race' && init.method === 'GET')
        return Response.json(
          ++reads === 1
            ? { id: 'req_race', status: 'pending', answerEnvelope: null }
            : { id: 'req_race', status: 'answered', answerEnvelope: sealed },
        );
      throw Error(`Unexpected fixture route ${path}`);
    };
    const request = { id: 'req_race', status: 'pending', expiresAt: Date.now() + 60000 };
    // The Durable Object already erased its copy of the sealed answer.
    const watch = async () => ({ id: 'req_race', status: 'answered', answerEnvelope: erased });
    const state = await waitForAnswer(config, request, undefined, watch);
    assert.equal(reads, 2);
    assert.equal(state.status, 'answered');
    assert.deepEqual(state.answerEnvelope, sealed);
    // A socket state that carries its answer, or another final state, is final.
    erased = sealed;
    reads = 0;
    assert.equal((await waitForAnswer(config, request, undefined, watch)).status, 'answered');
    assert.equal(reads, 1);
    const expired = async () => ({ id: 'req_race', status: 'expired', answerEnvelope: null });
    reads = 0;
    assert.equal((await waitForAnswer(config, request, undefined, expired)).status, 'expired');
    assert.equal(reads, 1);
  }));

test('explicit content is not sealed when the current devices cannot be checked', async () =>
  home(async ({ config }) => {
    const calls = [];
    let manifests = 'offline';
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method} ${path}`);
      if (path === '/v1/manifests') {
        if (manifests === 'offline') throw new Error('offline');
        return Response.json({ manifests: [] });
      }
      if (path === '/v1/requests' && init.method === 'POST')
        return Response.json({ id: 'req_notice', status: 'pending' });
      throw Error(`Unexpected fixture route ${path}`);
    };
    // A removed device may still be in the pinned manifest: send nothing.
    await assert.rejects(sendNotice('Synthetic notice'), /current devices/);
    assert.deepEqual(calls, ['GET /v1/manifests']);
    await assert.rejects(askQuestion('Synthetic question', [], 10), /current devices/);
    assert.ok(!calls.includes('POST /v1/requests'));
    manifests = 'online';
    assert.equal((await sendNotice('Synthetic notice')).status, 'accepted');
    // Hooks carry at most a project label and keep the pinned manifest.
    manifests = 'offline';
    const envelope = await sealRequest(
      config,
      { kind: 'attention', host: 'claude-code', reason: 'finished' },
      { projectLabel: 'Synthetic' },
      { fresh: false },
    );
    assert.equal(envelope.manifest, config.manifest.version);
  }));

test('askQuestion retries a lost POST response with the same idempotencyKey and envelope without duplicating', async () =>
  home(async () => {
    const posts = [];
    const byKey = new Map();
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        // Server accepted the first POST, stored by idempotencyKey, then response was lost.
        const existing = byKey.get(body.idempotencyKey);
        const created = existing ?? {
          id: 'req_idempotent_1',
          status: 'pending',
          expiresAt: Date.now() + 60_000,
        };
        byKey.set(body.idempotencyKey, created);
        if (posts.length === 1) throw new DOMException('Timed out', 'TimeoutError');
        if (posts.length === 2)
          return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        return Response.json(created);
      }
      if (path === '/v1/requests/req_idempotent_1' && init.method === 'GET') {
        return Response.json({ id: 'req_idempotent_1', status: 'expired' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };

    const result = await askQuestion('Deploy now?', ['Yes', 'No'], 10, {
      createRetryDelaysMs: [5, 5],
    });
    assert.equal(result.requestId, 'req_idempotent_1');
    assert.equal(result.status, 'expired');
    assert.equal(posts.length, 3);
    assert.match(posts[0].idempotencyKey, /^[0-9a-f]{32}$/);
    assert.equal(posts[1].idempotencyKey, posts[0].idempotencyKey);
    assert.equal(posts[2].idempotencyKey, posts[0].idempotencyKey);
    assert.deepEqual(posts[1].envelope, posts[0].envelope);
    assert.deepEqual(posts[2].envelope, posts[0].envelope);
    assert.equal(byKey.size, 1);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
  }));

test('aborted ambiguous ask POST cancels via /requests/cancel-by-key or queues key cancellation for next CLI run', async () =>
  home(async ({ config }) => {
    // 1) Aborted during ambiguous POST; cancel-by-key answers 404 (never created) -> confirmed clean.
    const controller1 = new AbortController();
    const cancelKeys1 = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        controller1.abort();
        throw new Error('Network reset');
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        cancelKeys1.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ error: { code: 'not_found' } }, { status: 404 });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const res1 = await askQuestion('Aborted ask 1', [], 10, {
      signal: controller1.signal,
      createRetryDelaysMs: [5, 5],
    });
    assert.equal(res1.status, 'cancelled');
    assert.equal(cancelKeys1.length, 1);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 2) Exhausted ambiguous retries (not aborted); cancel-by-key fails transiently (503) ->
    //    persisted alongside an existing requestId entry and reconciled on next command.
    const existingById = { requestId: 'req_old', expiresAt: Date.now() + 60_000 };
    saveConfig({ ...config, pendingQuestionCancellations: [existingById] });
    let capturedKey;
    let cancelKeyAttempts = 0;
    let cancelIdAttempts = 0;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests/req_old/cancel') {
        cancelIdAttempts++;
        // Keep req_old in queue during askQuestion's initial reconcile to test coexistence.
        if (cancelIdAttempts === 1)
          return Response.json({ error: { code: 'temporary' } }, { status: 503 });
        return Response.json({ id: 'req_old', status: 'cancelled' });
      }
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.kind === 'ask') {
          capturedKey = body.idempotencyKey;
          return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        }
        return Response.json({ id: 'req_notice_after', status: 'pending' });
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        assert.equal(JSON.parse(init.body).idempotencyKey, capturedKey);
        if (++cancelKeyAttempts === 1)
          return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
        return Response.json({ id: 'req_orphan', status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };

    await assert.rejects(
      askQuestion('Exhausted ask', [], 10, { createRetryDelaysMs: [5, 5] }),
      /having trouble/,
    );
    assert.ok(capturedKey);
    const saved = loadConfig().pendingQuestionCancellations;
    assert.equal(saved?.length, 2);
    assert.deepEqual(saved?.[0], existingById);
    assert.equal(saved?.[1]?.idempotencyKey, capturedKey);
    assert.equal(typeof saved?.[1]?.createdAt, 'number');

    // Reconcile drains both the existing requestId entry and the idempotencyKey entry.
    await reconcileQuestionCancellations(config);
    await reconcileQuestionCancellations(config);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
    assert.equal(cancelIdAttempts, 2);
    assert.equal(cancelKeyAttempts, 2);
  }));

test('older Worker returning 400 invalid_request for idempotencyKey falls back cleanly without it', async () =>
  home(async () => {
    const bodies = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if ('idempotencyKey' in body) {
          return Response.json(
            { error: { code: 'invalid_request', message: 'Unrecognized key: idempotencyKey' } },
            { status: 400 },
          );
        }
        return Response.json({
          id: 'req_legacy_worker',
          status: 'pending',
          expiresAt: Date.now() + 60_000,
        });
      }
      if (path === '/v1/requests/req_legacy_worker' && init.method === 'GET') {
        return Response.json({ id: 'req_legacy_worker', status: 'expired' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };

    const result = await askQuestion('Legacy worker ask?', [], 10);
    assert.equal(result.requestId, 'req_legacy_worker');
    assert.equal(result.status, 'expired');
    assert.equal(bodies.length, 2);
    assert.ok('idempotencyKey' in bodies[0]);
    assert.ok(!('idempotencyKey' in bodies[1]));
    assert.deepEqual(bodies[1].envelope, bodies[0].envelope);
  }));

test('askQuestion retry falling back to other after 412 verifies answer against the original envelope', async () =>
  home(async ({ config }) => {
    updateConfig(config, (saved) => ({
      ...saved,
      hostReadiness: { headerSeen: true, ready: true },
    }));
    const posts = [];
    let stored = null;
    let ready = '1';
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests')
        return Response.json({ manifests: [] }, { headers: { 'x-greatping-hosts-ready': ready } });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        posts.push(body);
        if (posts.length === 1) {
          // Server accepted the non-baseline host request and stored its envelope, then response was lost.
          stored = {
            id: 'req_host_fallback',
            host: body.host,
            envelope: body.envelope,
            status: 'pending',
            expiresAt: Date.now() + 60_000,
          };
          throw new DOMException('Timed out', 'TimeoutError');
        }
        if (posts.length === 2) {
          // Account readiness dropped before the retry arrived.
          ready = '0';
          return Response.json(
            { error: { code: 'host_not_ready' } },
            { status: 412, headers: { 'x-greatping-hosts-ready': '0' } },
          );
        }
        // Fallback retry under 'other' with the same idempotencyKey returns the original request.
        assert.equal(body.host, 'other');
        assert.equal(body.idempotencyKey, posts[0].idempotencyKey);
        return Response.json(stored, { headers: { 'x-greatping-hosts-ready': '0' } });
      }
      if (path === '/v1/requests/req_host_fallback' && init.method === 'GET') {
        assert.equal(openAsPhone(stored.envelope).body, 'Approve migration?');
        return Response.json({
          ...stored,
          status: 'answered',
          answerEnvelope: answerFor(stored.envelope, { choice: 'Yes' }),
        });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };

    const result = await askQuestion('Approve migration?', ['Yes', 'No'], 10, {
      origin: { host: 'antigravity' },
      createRetryDelaysMs: [5, 5],
    });
    assert.equal(posts.length, 3);
    assert.equal(posts[0].host, 'antigravity');
    assert.equal(posts[1].host, 'antigravity');
    assert.equal(posts[2].host, 'other');
    assert.notEqual(posts[2].envelope.id, posts[0].envelope.id);
    assert.equal(result.requestId, 'req_host_fallback');
    assert.equal(result.status, 'answered');
    assert.deepEqual(result.answer, { choice: 'Yes' });

    // Fail closed if the server returns an envelope not sealed by this askQuestion call.
    const cancelled = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return Response.json({
          id: 'req_mismatched_env',
          status: 'pending',
          expiresAt: Date.now() + 60_000,
          envelope: { ...body.envelope, id: 'unexpected-envelope-id' },
        });
      }
      if (path === '/v1/requests/req_mismatched_env/cancel' && init.method === 'POST') {
        cancelled.push(path);
        return Response.json({ id: 'req_mismatched_env', status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('Check mismatch?', ['Yes', 'No'], 10),
      (error) => error instanceof UnverifiedAnswerError && error.reason === 'envelope_mismatch',
    );
    assert.deepEqual(cancelled, ['/v1/requests/req_mismatched_env/cancel']);
  }));

test('non-transient error (429) after an ambiguous POST timeout still triggers withdrawQuestionByKey', async () =>
  home(async ({ config }) => {
    // 1) Timeout on attempt 1 -> 429 on attempt 2 -> cancel-by-key is still called.
    let attempts = 0;
    let postedKey;
    const cancelKeys = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        postedKey = JSON.parse(init.body).idempotencyKey;
        if (++attempts === 1) throw new DOMException('Timed out', 'TimeoutError');
        return Response.json({ error: { code: 'rate_limited' } }, { status: 429 });
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        cancelKeys.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ id: null, status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('Rate limited after timeout?', [], 10, { createRetryDelaysMs: [5, 5] }),
      /Too many requests/,
    );
    assert.equal(attempts, 2);
    assert.deepEqual(cancelKeys, [postedKey]);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 2) Ambiguous state persists across withOpenHost 412 fallback to 'other'.
    updateConfig(config, (saved) => ({
      ...saved,
      hostReadiness: { headerSeen: true, ready: true },
    }));
    let fallbackAttempts = 0;
    let fallbackKey;
    let fallbackReady = '1';
    const fallbackCancelKeys = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests')
        return Response.json(
          { manifests: [] },
          { headers: { 'x-greatping-hosts-ready': fallbackReady } },
        );
      if (path === '/v1/requests' && init.method === 'POST') {
        fallbackKey = JSON.parse(init.body).idempotencyKey;
        fallbackAttempts++;
        if (fallbackAttempts === 1) throw new DOMException('Timed out', 'TimeoutError');
        if (fallbackAttempts === 2) {
          fallbackReady = '0';
          return Response.json(
            { error: { code: 'host_not_ready' } },
            { status: 412, headers: { 'x-greatping-hosts-ready': '0' } },
          );
        }
        return Response.json({ error: { code: 'rate_limited' } }, { status: 429 });
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        fallbackCancelKeys.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ id: null, status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('412 then 429 after timeout?', [], 10, {
        origin: { host: 'antigravity' },
        createRetryDelaysMs: [5, 5],
      }),
      /Too many requests/,
    );
    assert.equal(fallbackAttempts, 3);
    assert.deepEqual(fallbackCancelKeys, [fallbackKey]);
  }));

test('201 response whose body read fails or is truncated triggers retry and key recovery', async () =>
  home(async () => {
    // 1) Stream drop then truncated JSON on 201 both retry with the same idempotencyKey and succeed.
    const keys = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        keys.push(body.idempotencyKey);
        if (keys.length === 1) {
          const stream = new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          });
          return new Response(stream, { status: 201 });
        }
        if (keys.length === 2) return new Response('{"id":"req_trunc', { status: 201 });
        return Response.json({
          id: 'req_body_recovered',
          status: 'pending',
          expiresAt: Date.now() + 60_000,
          envelope: body.envelope,
        });
      }
      if (path === '/v1/requests/req_body_recovered' && init.method === 'GET') {
        return Response.json({ id: 'req_body_recovered', status: 'expired' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const recovered = await askQuestion('Body drop recovery?', [], 10, {
      createRetryDelaysMs: [5, 5],
    });
    assert.equal(recovered.requestId, 'req_body_recovered');
    assert.equal(recovered.status, 'expired');
    assert.equal(keys.length, 3);
    assert.equal(keys[1], keys[0]);
    assert.equal(keys[2], keys[0]);

    // 2) Exhausted truncated 201 responses still trigger withdrawQuestionByKey.
    let droppedKey;
    const cancelCalls = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        droppedKey = JSON.parse(init.body).idempotencyKey;
        return new Response('{"id":"req_lost', { status: 201 });
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        cancelCalls.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ id: 'req_lost', status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('Always truncated 201?', [], 10, { createRetryDelaysMs: [5] }),
      /Could not read GreatPing response/,
    );
    assert.deepEqual(cancelCalls, [droppedKey]);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
  }));

test('cancel-by-key tombstone response clears pending cancellation and 409 conflict on create is handled cleanly', async () =>
  home(async ({ config }) => {
    // 1) withdrawQuestionByKey clears cleanly on 200 { id: null, status: 'cancelled' }.
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        return Response.json({ id: null, status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const outcome = await withdrawQuestionByKey(config, 'abcdef0123456789abcdef0123456789');
    assert.deepEqual(outcome, { status: 'cancelled', paused: false });
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 2) reconcileQuestionCancellations clears a persisted key entry on 200 { id: null, status: 'cancelled' }.
    saveConfig({
      ...config,
      pendingQuestionCancellations: [
        {
          idempotencyKey: 'ask-key-reconcile-test',
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        },
      ],
    });
    await reconcileQuestionCancellations(config);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 3) 409 conflict on late POST /requests after abort returns cancelled cleanly without cancel-by-key.
    const controller = new AbortController();
    let cancelCalls = 0;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        controller.abort();
        return Response.json(
          { error: { code: 'conflict', message: 'this question was already cancelled' } },
          { status: 409 },
        );
      }
      if (path === '/v1/requests/cancel-by-key') {
        cancelCalls++;
        return Response.json({ id: null, status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const res = await askQuestion('Blocked by tombstone?', [], 10, {
      signal: controller.signal,
      createRetryDelaysMs: [5],
    });
    assert.deepEqual(res, { requestId: '', status: 'cancelled', paused: false });
    assert.equal(cancelCalls, 0);
  }));

test('unknown-ID key cancellation uses conservative 24h TTL so short-timeout questions are not prematurely pruned', async () =>
  home(async () => {
    const realDateNow = Date.now;
    let offsetMs = 0;
    Date.now = () => realDateNow() + offsetMs;
    try {
      const t0 = Date.now();
      let postedKey;
      let cancelAttempts = 0;
      const cancelKeys = [];
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        if (path === '/v1/manifests') return Response.json({ manifests: [] });
        if (path === '/v1/requests' && init.method === 'POST') {
          const body = JSON.parse(init.body);
          if (body.kind === 'ask') {
            postedKey = body.idempotencyKey;
            // Simulate a 9s timeout on attempt 1 and a late retry pushing past t0 + 10s.
            offsetMs += 9_000;
            throw new DOMException('Timed out', 'TimeoutError');
          }
          return Response.json({ id: 'req_notice_after_short_ask', status: 'pending' });
        }
        if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
          cancelKeys.push(JSON.parse(init.body).idempotencyKey);
          if (++cancelAttempts === 1) {
            return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
          }
          return Response.json({ id: 'req_late_short_timeout', status: 'cancelled' });
        }
        throw Error(`Unexpected fixture route ${path}`);
      };

      await assert.rejects(
        askQuestion('Short 10s ask?', [], 10, { createRetryDelaysMs: [5] }),
        /did not respond in time|TimeoutError|Timed out/i,
      );
      assert.ok(postedKey);
      // Clock is now at t0 + 18s (well past initial t0 + 10s timeout!).
      assert.ok(Date.now() > t0 + 10_000);
      const pending = loadConfig().pendingQuestionCancellations;
      assert.equal(pending?.length, 1);
      assert.equal(pending?.[0]?.idempotencyKey, postedKey);
      assert.ok(
        (pending?.[0]?.expiresAt ?? 0) >= Date.now() + 23 * 60 * 60 * 1000,
        'unknown-ID cancellation must keep a conservative 24h TTL',
      );

      // Advance further past t0 + 30s; next CLI command must still send cancel-by-key.
      offsetMs += 15_000;
      const notice = await sendNotice('Follow-up notice');
      assert.equal(notice.status, 'accepted');
      assert.deepEqual(cancelKeys, [postedKey, postedKey]);
      assert.equal(loadConfig().pendingQuestionCancellations, undefined);
    } finally {
      Date.now = realDateNow;
    }
  }));

test('malformed 2xx responses on POST /requests and POST /requests/cancel-by-key fail closed', async () =>
  home(async ({ config }) => {
    // 1) 200 {} (no id) on POST /requests retries with same idempotencyKey and succeeds when a valid id arrives.
    const retryKeys = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        retryKeys.push(body.idempotencyKey);
        if (retryKeys.length === 1) return Response.json({});
        return Response.json({
          id: 'req_recovered_shape',
          status: 'pending',
          expiresAt: Date.now() + 60_000,
          envelope: body.envelope,
        });
      }
      if (path === '/v1/requests/req_recovered_shape' && init.method === 'GET') {
        return Response.json({ id: 'req_recovered_shape', status: 'expired' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    const recovered = await askQuestion('Malformed then valid?', [], 10, {
      createRetryDelaysMs: [5],
    });
    assert.equal(recovered.requestId, 'req_recovered_shape');
    assert.equal(recovered.status, 'expired');
    assert.equal(retryKeys.length, 2);
    assert.equal(retryKeys[1], retryKeys[0]);

    // 2) Persistent 200 {} (no id) on POST /requests exhausts retries and triggers withdrawQuestionByKey recovery.
    let malformedKey;
    const cancelCalls = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        malformedKey = JSON.parse(init.body).idempotencyKey;
        return Response.json({});
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        cancelCalls.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ id: null, status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('Always malformed 200?', [], 10, { createRetryDelaysMs: [5] }),
      /Malformed response/,
    );
    assert.ok(malformedKey);
    assert.deepEqual(cancelCalls, [malformedKey]);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 2b) Partial 2xx response with valid id but missing expiresAt is rejected inside
    //     the create loop so recovery falls back to withdrawQuestionByKey instead of losing cancellation.
    let partialKey;
    const partialCancels = [];
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        partialKey = JSON.parse(init.body).idempotencyKey;
        return Response.json({ id: 'req_partial_no_expiry', status: 'pending' });
      }
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        partialCancels.push(JSON.parse(init.body).idempotencyKey);
        return Response.json({ id: 'req_partial_no_expiry', status: 'cancelled' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await assert.rejects(
      askQuestion('Partial 2xx ask?', [], 10, { createRetryDelaysMs: [5] }),
      /Malformed response/,
    );
    assert.ok(partialKey);
    assert.deepEqual(partialCancels, [partialKey]);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);

    // 3) Malformed 200 responses on POST /requests/cancel-by-key retain the recovery
    //    entry during background reconciliation WITHOUT blocking new commands, while
    //    explicit withdrawal still reports that cancellation is unconfirmed.
    const key = 'ask-key-malformed-test';
    for (const badPayload of [
      { status: 'answered' },
      { id: null, status: 'answered' },
      { id: '', status: 'cancelled' },
      { id: 'req_pending', status: 'pending' },
      {},
    ]) {
      saveConfig({
        ...config,
        pendingQuestionCancellations: [
          { idempotencyKey: key, createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
        ],
      });
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
          return Response.json(badPayload);
        }
        throw Error(`Unexpected fixture route ${path}`);
      };
      // Background reconcile retains the entry and does not block subsequent commands.
      await reconcileQuestionCancellations(config);
      assert.equal(
        loadConfig().pendingQuestionCancellations?.length,
        1,
        `entry must be retained for malformed payload ${JSON.stringify(badPayload)}`,
      );
      // Explicit withdrawal still surfaces an unconfirmed error.
      await assert.rejects(
        withdrawQuestionByKey(config, key),
        /Question withdrawal could not be confirmed/,
      );
      assert.equal(loadConfig().pendingQuestionCancellations?.length, 1);
    }

    // Empty 204 on POST /requests/cancel-by-key is unconfirmed and retains recovery.
    saveConfig({
      ...config,
      pendingQuestionCancellations: [
        { idempotencyKey: key, createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
      ],
    });
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await reconcileQuestionCancellations(config);
    assert.equal(loadConfig().pendingQuestionCancellations?.length, 1);
    await assert.rejects(
      withdrawQuestionByKey(config, key),
      /Question withdrawal could not be confirmed/,
    );
    assert.equal(loadConfig().pendingQuestionCancellations?.length, 1);

    // Valid terminal response with non-empty id clears the entry.
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/requests/cancel-by-key' && init.method === 'POST') {
        return Response.json({ id: 'req_confirmed_answered', status: 'answered' });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };
    await reconcileQuestionCancellations(config);
    assert.equal(loadConfig().pendingQuestionCancellations, undefined);
  }));

test('askQuestion still throws UnverifiedAnswerError when withdrawal fails transiently', async () =>
  home(async () => {
    const expiresAt = Date.now() + 60_000;
    let cancelCalls = 0;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/v1/manifests') return Response.json({ manifests: [] });
      if (path === '/v1/requests' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return Response.json({
          id: 'req_unverified_fail_withdraw',
          status: 'pending',
          expiresAt,
          envelope: body.envelope,
        });
      }
      if (path === '/v1/requests/req_unverified_fail_withdraw' && init.method === 'GET') {
        return Response.json({
          id: 'req_unverified_fail_withdraw',
          status: 'answered',
          expiresAt,
          // Missing/tampered answerEnvelope triggers UnverifiedAnswerError.
          answerEnvelope: null,
        });
      }
      if (path === '/v1/requests/req_unverified_fail_withdraw/cancel' && init.method === 'POST') {
        cancelCalls++;
        return Response.json({ error: { code: 'unavailable' } }, { status: 503 });
      }
      throw Error(`Unexpected fixture route ${path}`);
    };

    await assert.rejects(
      askQuestion('Deploy?', ['Yes', 'No'], 10),
      (error) => error instanceof UnverifiedAnswerError,
      'withdrawal failure must never mask UnverifiedAnswerError (exit code 3)',
    );
    assert.ok(cancelCalls >= 1, 'withdrawal was attempted');
    // Durable recovery entry was persisted before HTTP withdrawal failed.
    assert.deepEqual(loadConfig().pendingQuestionCancellations, [
      { requestId: 'req_unverified_fail_withdraw', expiresAt },
    ]);
  }));
