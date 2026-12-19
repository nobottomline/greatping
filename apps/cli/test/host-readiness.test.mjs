import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HOSTS_READY_HEADER } from '@greatping/protocol';
import { WebSocketServer } from 'ws';
import {
  ApiError,
  api,
  HostNotReadyError,
  hostsReady,
  watchRequest,
  wideReports,
} from '../src/api.ts';
import {
  configDir,
  configPath,
  DEFAULT_API_URL,
  loadConfig,
  saveConfig,
  updateConfig,
} from '../src/config.ts';
import { describeMachine } from '../src/describe.ts';
import { VERSION } from '../src/version.ts';

function pairing(t, apiUrl = DEFAULT_API_URL) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-host-readiness-'));
  const prior = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    if (prior === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prior;
    rmSync(root, { recursive: true, force: true });
  });
  const config = { apiUrl, machineId: 'mc_test', machineToken: 'synthetic' };
  saveConfig(config);
  return config;
}

test('readiness persists for the pairing, including on errors, and absent headers fail closed', async (t) => {
  const config = pairing(t);
  let response;
  const fetch = t.mock.method(globalThis, 'fetch', async () => response);
  const reply = (status, header, error) => {
    const headers = header === null ? {} : { [HOSTS_READY_HEADER]: header };
    response = error
      ? Response.json({ error }, { status, headers })
      : new Response(null, { status, headers });
  };
  const request = () => api(config, 'POST', '/requests');

  assert.equal(hostsReady(), false);
  assert.equal(wideReports(), false);
  reply(412, '0', 'host_not_ready');
  await assert.rejects(
    request,
    (error) =>
      error instanceof HostNotReadyError && error.status === 412 && error.code === 'host_not_ready',
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(loadConfig().hostReadiness, { headerSeen: true, ready: false });
  assert.equal(wideReports(), true);

  reply(409, '1', { code: 'conflict' });
  await assert.rejects(
    request,
    (error) =>
      error instanceof ApiError &&
      !(error instanceof HostNotReadyError) &&
      error.code === 'conflict',
  );
  assert.equal(hostsReady(), true);

  reply(426, null, { code: 'client_outdated' });
  await assert.rejects(
    request,
    (error) =>
      error instanceof ApiError && !(error instanceof HostNotReadyError) && error.status === 426,
  );
  assert.equal(hostsReady(), false);
  assert.equal(wideReports(), true);

  reply(204, '1');
  await request();
  assert.equal(hostsReady({ ...config, apiUrl: 'https://other.invalid' }), false);
  assert.equal(hostsReady({ ...config, machineId: 'mc_other' }), false);
  assert.equal(hostsReady(), true);
  updateConfig(config, () => ({ apiUrl: DEFAULT_API_URL }));
  assert.equal(wideReports(), false);
  assert.equal(hostsReady(), false);
});

test('an anonymous response or in-flight request cannot seed a new pairing', async (t) => {
  const config = pairing(t);
  const positive = () =>
    new Response(null, { status: 204, headers: { [HOSTS_READY_HEADER]: '1' } });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init.headers.authorization) saveConfig({ ...config, machineId: 'mc_new' });
    return positive();
  });
  await api(config, 'POST', '/pair/start', { token: null });
  assert.equal(wideReports(), false);
  await api(config, 'GET', '/manifests');
  assert.equal(wideReports(), false);
  assert.equal(hostsReady(), false);
  assert.equal(loadConfig().machineId, 'mc_new');
});

test('reads readiness on a successful or rejected request WebSocket upgrade', async (t) => {
  const server = createServer();
  const ws = new WebSocketServer({ noServer: true });
  t.after(() => {
    ws.close();
    server.close();
  });
  let accepts = true;
  ws.on('headers', (headers) => headers.push(`${HOSTS_READY_HEADER}: 1`));
  server.on('upgrade', (req, socket, head) => {
    if (!accepts) {
      socket.end(
        `HTTP/1.1 403 Forbidden\r\n${HOSTS_READY_HEADER}: 0\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    ws.handleUpgrade(req, socket, head, (client) =>
      client.send(JSON.stringify({ request: { id: 'req_test', status: 'resolved' } })),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = pairing(t, `http://127.0.0.1:${server.address().port}`);
  const request = () => watchRequest(config, 'req_test', Date.now() + 1_000);
  assert.equal((await request()).status, 'resolved');
  assert.equal(hostsReady(config), true);
  assert.equal(wideReports(config), true);
  accepts = false;
  await assert.rejects(request, /Unexpected server response: 403/);
  assert.equal(hostsReady(config), false);
  assert.equal(wideReports(config), true);
});

test('description reserves the legacy or negotiated host budget for configured agents first', () => {
  const configured = Array.from({ length: 70 }, (_, index) => ({
    id: `host-${index}`,
    hooks: 'ok',
    finished: true,
    mcp: true,
    skill: false,
    lastHookAt: null,
  }));
  const availableHosts = Array.from({ length: 70 }, (_, index) => `new-${index}`);
  for (const [wide, limit] of [
    [undefined, 10],
    [true, 64],
  ]) {
    const state = { cliVersion: 'test', hosts: configured, availableHosts };
    const full = describeMachine(state, wide);
    assert.deepEqual(full.hosts, configured.slice(0, limit));
    assert.deepEqual(
      full.integrations,
      full.hosts.map((host) => host.id),
    );
    assert.deepEqual(full.availableHosts, []);
    const partial = describeMachine({ ...state, hosts: configured.slice(0, 4) }, wide);
    assert.deepEqual(partial.availableHosts, availableHosts.slice(0, limit - 4));
  }
});

test('a rate limit, a server failure or a preview leaves the stored readiness alone', async (t) => {
  const config = pairing(t);
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  const reply = (status, header) => {
    response = new Response(status === 204 ? null : '{}', {
      status,
      headers: header === null ? {} : { [HOSTS_READY_HEADER]: header },
    });
  };
  reply(204, '1');
  await api(config, 'GET', '/machine/me').catch(() => {});
  assert.equal(hostsReady(), true);
  for (const status of [429, 503]) {
    reply(status, '0');
    await api(config, 'GET', '/machine/me').catch(() => {});
    assert.equal(hostsReady(), true, String(status));
  }
  reply(204, '0');
  await api(config, 'GET', '/machine/me', { updateLocalSettings: false }).catch(() => {});
  assert.equal(hostsReady(), true, 'a preview');
  await api(config, 'GET', '/machine/me').catch(() => {});
  assert.equal(hostsReady(), false);
});

test('a response that repeats the stored readiness takes no config lock and writes nothing', async (t) => {
  const config = pairing(t);
  let header = '1';
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 204, headers: { [HOSTS_READY_HEADER]: header } }),
  );
  await api(config, 'POST', '/requests');
  assert.deepEqual(loadConfig().hostReadiness, { headerSeen: true, ready: true });
  const before = statSync(configPath());
  const files = readdirSync(configDir()).sort();
  // A hook sends several requests, each answered with the same header; the
  // caller's copy of the pairing is as old as the hook.
  for (let n = 0; n < 5; n++) await api(config, 'POST', '/requests');
  const after = statSync(configPath());
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ino, before.ino, 'the file was not replaced');
  assert.deepEqual(readdirSync(configDir()).sort(), files);
  // A different answer still changes it, whatever the caller's copy says.
  header = '0';
  await api(config, 'POST', '/requests');
  assert.deepEqual(loadConfig().hostReadiness, { headerSeen: true, ready: false });
});

test('the request watch names the CLI and its version, as every request does', async (t) => {
  const server = createServer();
  const ws = new WebSocketServer({ noServer: true });
  t.after(() => {
    ws.close();
    server.close();
  });
  const seen = [];
  server.on('upgrade', (req, socket, head) => {
    seen.push(req.headers['x-greatping-client']);
    ws.handleUpgrade(req, socket, head, (client) =>
      client.send(JSON.stringify({ request: { id: 'req_test', status: 'resolved' } })),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const config = pairing(t, `http://127.0.0.1:${server.address().port}`);
  assert.equal((await watchRequest(config, 'req_test', Date.now() + 1_000)).status, 'resolved');
  assert.deepEqual(seen, [`cli/${VERSION}`]);
});
