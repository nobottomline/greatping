import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
const bin = fileURLToPath(new URL(`../${pkg.bin.greatping}`, import.meta.url));

function isolatedEnv(t) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-launch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    XDG_CONFIG_HOME: home,
    CODEX_HOME: join(home, '.codex'),
    NO_COLOR: '1',
    NO_UPDATE_NOTIFIER: '1',
  };
}

test('the npm MCP descriptor launches the versioned stdio server and explains pairing', {
  timeout: 10000,
}, async (t) => {
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.ok(pkg.files.includes('server.json'));
  assert.match(server.description, /greatping login/);
  const [entry] = server.packages;
  assert.equal(entry.identifier, pkg.name);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.registryType, 'npm');
  assert.equal(entry.transport.type, 'stdio');

  const env = isolatedEnv(t);
  const child = spawn(process.execPath, [bin, ...entry.packageArguments.map((arg) => arg.value)], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  t.after(() => child.kill());
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const receive = async () => JSON.parse((await output.next()).value);

  send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'fixture', version: '1' },
    },
  });
  assert.equal((await receive()).result.serverInfo.version, server.version);
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'notify', arguments: {} } });
  const { result } = await receive();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not paired.*greatping login/);
  assert.equal(result.structuredContent.message, result.content[0].text);
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
});

test('unsupported Node versions are rejected before importing CLI dependencies', (t) => {
  const preload = `
    import { registerHooks } from 'node:module';
    Object.defineProperty(process.versions, 'node', { value: '20.10.0' });
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === '@clack/prompts') throw new Error('CLI dependencies loaded too early');
      return nextResolve(specifier, context);
    } });
  `;
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, bin, '--version'],
    { env: isolatedEnv(t), encoding: 'utf8', timeout: 10000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.includes(`requires Node.js ${pkg.engines.node.slice(2)}`));
  assert.match(result.stderr, /20\.10\.0.*nodejs\.org/);
});

test('a command inherited from Object.prototype is still unknown', (t) => {
  const result = spawnSync(process.execPath, [bin, 'constructor'], {
    env: isolatedEnv(t),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Unknown command "constructor"/);
});

test('a diagnostics report distinguishes a rejected pairing from a network failure', (t) => {
  const env = isolatedEnv(t);
  const directory = join(env.XDG_CONFIG_HOME, 'greatping');
  mkdirSync(directory);
  const file = join(directory, 'config.json');
  const config = JSON.stringify({
    apiUrl: 'https://api.greatping.com',
    machineId: 'fixture-machine',
    machineToken: 'fixture-credential',
    hostReadiness: { headerSeen: true, ready: true },
  });
  writeFileSync(file, config, { mode: 0o600 });
  const preload = `globalThis.fetch = async () => new Response(null, { status: 401 });`;
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, bin, 'doctor', '--report'],
    { env, encoding: 'utf8', timeout: 10000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /The service rejected this computer’s pairing/);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-credential/);
  assert.equal(readFileSync(file, 'utf8'), config);
});
