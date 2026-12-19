import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PROJECT_LABELS_HEADER, SERVICE_ORIGIN } from '@greatping/protocol';
import { ApiError, api } from '../src/api.ts';
import { ask } from '../src/commands/ask.ts';
import { describeDevice } from '../src/commands/test.ts';
import {
  configDir,
  configPath,
  DEFAULT_API_URL,
  loadConfig,
  requireServer,
  saveConfig,
} from '../src/config.ts';
import { ago, clock, parseDuration, spokenDuration } from '../src/duration.ts';
import { chooseQrMode, qrDimensions, renderQr } from '../src/qr.ts';
import { backgroundFromEnv } from '../src/terminal-background.ts';
import { plain } from '../src/ui.ts';
import { MIN_NODE_VERSION, supportsNodeVersion, VERSION } from '../src/version.ts';

test('names from the service or other devices print without escape or control sequences', () => {
  const hostile = '\x1b]52;c;cGF5bG9hZA==\x07Phone\x1b[2K\r‮enohp‬\x9b31m\n';
  assert.equal(plain(hostile), 'Phoneenohp');
  assert.equal(plain('Pixel 9 · Привет'), 'Pixel 9 · Привет');
  const { line } = describeDevice({
    name: hostile,
    platform: 'android',
    mode: 'first',
    status: 'failed',
    reason: 'other',
    detail: '\x1b]8;;https://example.invalid\x07link',
  });
  // Colors are off outside a terminal, so the whole line is plain text.
  assert.equal(line, plain(line));
  assert.match(line, /Phoneenohp .*link/);
});

test('the runtime contract rejects old Node and accepts supported LTS versions', () => {
  assert.equal(MIN_NODE_VERSION, '22.20.0');
  for (const version of ['20.20.0', '22.19.9', '22', '', 'not-a-version']) {
    assert.equal(supportsNodeVersion(version), false, version);
  }
  for (const version of ['22.20.0', '22.20.1', '22.21.0', '24.11.0', '24.21.0']) {
    assert.equal(supportsNodeVersion(version), true, version);
  }
});

function withHome(run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping-cli-'));
  const previous = {
    HOME: process.env.HOME,
    XDG: process.env.XDG_CONFIG_HOME,
    API: process.env.GREATPING_API_URL,
  };
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  delete process.env.GREATPING_API_URL;
  try {
    run(root);
  } finally {
    for (const [key, value] of [
      ['HOME', previous.HOME],
      ['XDG_CONFIG_HOME', previous.XDG],
      ['GREATPING_API_URL', previous.API],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('the service is built in; old overrides and unpaired config cannot select a host', () => {
  withHome(() => {
    assert.equal(DEFAULT_API_URL, SERVICE_ORIGIN);
    assert.equal(loadConfig().apiUrl, DEFAULT_API_URL);
    saveConfig({ apiUrl: 'https://other.example/' });
    process.env.GREATPING_API_URL = 'https://override.example';
    assert.equal(loadConfig().apiUrl, DEFAULT_API_URL);
    requireServer(loadConfig());
  });
});

test('existing pairings keep their issuer; unrelated or missing origins cannot redirect credentials', () => {
  withHome(() => {
    const credential = { machineId: 'mac_1', machineToken: 'test-token' };
    saveConfig({ ...credential, apiUrl: `${DEFAULT_API_URL}/` });
    assert.deepEqual(loadConfig(), { ...credential, apiUrl: DEFAULT_API_URL });
    requireServer(loadConfig());
    for (const apiUrl of ['https://other.example', '', undefined]) {
      saveConfig({ ...credential, apiUrl });
      assert.equal(loadConfig().machineToken, credential.machineToken);
      assert.throws(() => requireServer(loadConfig()), /different or unknown/);
    }
    saveConfig({ apiUrl: DEFAULT_API_URL });
    assert.equal(loadConfig().machineToken, undefined);
    for (const value of ['null', '[]', '42', '{bad']) {
      writeFileSync(configPath(), value);
      assert.equal(loadConfig().apiUrl, DEFAULT_API_URL);
      assert.equal(loadConfig().machineToken, undefined);
    }
  });
});

test('development pairings are refused with logout/login guidance before network access', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error('Unexpected network call');
  };
  try {
    let config;
    withHome(() => {
      // Keep the retired issuer out of published source as a literal address.
      const apiUrl = `https://greatping-api-dev.ueldo343.${['workers', 'dev'].join('.')}`;
      const credential = { machineId: 'dev-machine', machineToken: 'dev-token' };
      saveConfig({ ...credential, apiUrl });
      config = loadConfig();
      assert.deepEqual(config, { ...credential, apiUrl });
      assert.throws(
        () => requireServer(config),
        (error) => {
          assert.match(error.message, /different or unknown GreatPing environment/);
          assert.equal(
            error.hint,
            'Run greatping logout, then greatping login to pair with this version of GreatPing.',
          );
          return true;
        },
      );
    });
    await assert.rejects(api(config, 'GET', '/machine/me'), /different or unknown/);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('durations accept seconds, minutes and hours', () => {
  assert.equal(parseDuration('90'), 90);
  assert.equal(parseDuration('30s'), 30);
  assert.equal(parseDuration('5m'), 300);
  assert.equal(parseDuration('1H'), 3600);
  assert.equal(parseDuration('2d'), 172800);
  assert.equal(ago(Date.now() - 5 * 60_000), '5m ago');
  assert.equal(parseDuration('5y'), null);
  assert.equal(parseDuration(''), null);
});

const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

const LINK = 'https://greatping.com/p#ABCDEFGH';

test('QR renders square with a quiet zone in every style', () => {
  const colored = renderQr(LINK, { style: 'color', mode: 'full' });
  const side = colored.length;
  assert.ok(side >= 25);
  assert.deepEqual(qrDimensions(LINK, 'full'), { rows: side, columns: side * 2 });
  // Two background-colored spaces per module; every line resets its color.
  for (const line of colored) {
    assert.equal(line.replace(ANSI, '').length, side * 2);
    assert.ok(line.endsWith(`${ESC}[0m`));
  }
  // Quiet zone: first and last rows are fully light.
  assert.ok(!colored[0].includes(`${ESC}[40m`));
  // Compact: half blocks with explicit black and white, two modules per row.
  const compact = renderQr(LINK, { style: 'color', mode: 'compact' });
  assert.equal(compact.length, Math.ceil(side / 2));
  assert.deepEqual(qrDimensions(LINK, 'compact'), { rows: compact.length, columns: side });
  for (const line of compact) {
    assert.equal(line.replace(ANSI, ''), '▀'.repeat(side));
    assert.ok(line.endsWith(`${ESC}[0m`));
  }
  // Without color, reverse video inks whole cells in the terminal's foreground.
  const reverse = renderQr(LINK, { style: 'reverse', mode: 'compact', background: 'light' });
  assert.equal(reverse.length, compact.length);
  assert.doesNotMatch(reverse.join(''), new RegExp(`${ESC}\\[(?:3|4|9|10)\\dm`));
  assert.match(reverse.join(''), new RegExp(`${ESC}\\[7m`));
  // A pipe or a log gets no escape sequences at all, compact only.
  const plain = renderQr(LINK, { style: 'plain', mode: 'full' });
  assert.equal(plain.length, Math.ceil(side / 2));
  assert.ok(!plain.join('').includes(ESC));
});

test('a colorless QR keeps dark modules on light for the terminal background', () => {
  // On a light background the foreground is dark: it inks the dark modules,
  // so the light quiet zone is left blank. On a dark background it inks the
  // light modules and the quiet zone instead.
  const light = renderQr(LINK, { style: 'plain', background: 'light' });
  const dark = renderQr(LINK, { style: 'plain', background: 'dark' });
  assert.equal(light[0], ' '.repeat(light[0].length));
  assert.equal(dark[0], '█'.repeat(dark[0].length));
  // Each cell is the exact inverse.
  const flip = { ' ': '█', '█': ' ', '▀': '▄', '▄': '▀' };
  for (let row = 0; row < light.length - 1; row++)
    assert.equal(dark[row], [...light[row]].map((cell) => flip[cell]).join(''));
  // Unknown is treated as light.
  assert.deepEqual(renderQr(LINK, { style: 'plain', background: null }), light);
});

test('the QR size follows the terminal and always leaves room for the typed code', () => {
  const full = qrDimensions(LINK, 'full');
  const compact = qrDimensions(LINK, 'compact');
  const reserved = { full: 9, compact: 9 };
  // 100x40: the full-size code and its surrounding lines fit.
  assert.equal(chooseQrMode(LINK, { rows: 40, columns: 100 }, reserved), 'full');
  // A standard 80x24 terminal gets the compact code.
  assert.equal(chooseQrMode(LINK, { rows: 24, columns: 80 }, reserved), 'compact');
  assert.equal(chooseQrMode(LINK, { rows: full.rows + 9, columns: 80 }, reserved), 'full');
  assert.equal(chooseQrMode(LINK, { rows: full.rows + 8, columns: 80 }, reserved), 'compact');
  // Narrow: the full code's columns plus indent must fit with one column to spare.
  assert.equal(chooseQrMode(LINK, { rows: 60, columns: full.columns + 2 }, reserved), 'compact');
  assert.equal(chooseQrMode(LINK, { rows: 60, columns: full.columns + 3 }, reserved), 'full');
  // Too small for either: the typed code alone.
  assert.equal(chooseQrMode(LINK, { rows: compact.rows + 8, columns: 80 }, reserved), 'none');
  assert.equal(chooseQrMode(LINK, { rows: 40, columns: compact.columns + 2 }, reserved), 'none');
  // Unknown size (a pipe or a log): compact.
  assert.equal(chooseQrMode(LINK, {}, reserved), 'compact');
  // A style without full size never chooses it.
  assert.equal(
    chooseQrMode(LINK, { rows: 60, columns: 120 }, reserved, { full: false }),
    'compact',
  );
});

test('a terminal background comes only from COLORFGBG; the terminal is never queried', async () => {
  assert.equal(backgroundFromEnv('15;0'), 'dark');
  assert.equal(backgroundFromEnv('0;15'), 'light');
  assert.equal(backgroundFromEnv('12;8'), 'dark');
  assert.equal(backgroundFromEnv('0;default'), null);
  assert.equal(backgroundFromEnv(undefined), null);
  // No OSC 11 query: nothing in the module writes to the terminal or reads stdin.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../src/terminal-background.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /process\.stdin|setRawMode|\]11;\?/);
});

test('durations and moments read unambiguously', () => {
  assert.equal(spokenDuration(3600), '1 hour');
  assert.equal(spokenDuration(5400), '1 hour 30 minutes');
  assert.equal(spokenDuration(7 * 86_400), '7 days');
  assert.equal(spokenDuration(90), '1 minute 30 seconds');
  assert.equal(spokenDuration(600), '10 minutes');
  const now = new Date(2026, 10, 7, 9, 0).getTime();
  const today = clock(new Date(2026, 10, 7, 15, 5).getTime(), now);
  assert.match(today, /^(3:05\s?PM|15:05)$/);
  // A week ahead carries the date, not just the weekday.
  const later = clock(new Date(2026, 10, 14, 15, 5).getTime(), now);
  assert.match(later, /14/);
  assert.match(later, /Nov/);
});

test('describes the computer without secrets', async () => {
  const { describeMachine } = await import('../src/describe.ts');
  const hosts = [
    { id: 'claude-code', hooks: 'ok', finished: false, mcp: false, skill: true, lastHookAt: null },
    { id: 'codex', hooks: 'off', finished: false, mcp: true, skill: false, lastHookAt: null },
  ];
  const description = describeMachine({ cliVersion: '1.2.3', hosts });
  assert.deepEqual(description.integrations, ['claude-code', 'codex']);
  assert.deepEqual(description.hosts, hosts);
  assert.equal(typeof description.arch, 'string');
  assert.equal(description.cliVersion, '1.2.3');
  assert.deepEqual(
    Object.keys(description).filter(
      (key) => !['osVersion', 'arch', 'cliVersion', 'integrations', 'hosts'].includes(key),
    ),
    [],
  );
});

test('non-service destinations are refused before fetch', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error('Unexpected network call');
  };
  try {
    for (const apiUrl of [
      '',
      'not-a-url',
      'file:///tmp/server',
      'https://other.example',
      `${DEFAULT_API_URL}/other`,
      `${DEFAULT_API_URL}@other.example`,
    ]) {
      await assert.rejects(
        api({ apiUrl, machineId: 'test', machineToken: 'test' }, 'POST', '/pair/start'),
      );
    }
    assert.equal(requests, 0);
    requireServer({ apiUrl: DEFAULT_API_URL });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('API requests use the service credential and refuse redirects', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await api({ apiUrl: DEFAULT_API_URL, machineToken: 'test-token' }, 'GET', '/machine/me');
    assert.equal(calls[0].url, `${DEFAULT_API_URL}/v1/machine/me`);
    assert.equal(calls[0].options.headers.authorization, 'Bearer test-token');
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(calls[0].options.headers['x-greatping-client'], `cli/${VERSION}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ask accepts own words only next to choices', async () => {
  await assert.rejects(
    ask('Which region?', { allowText: true }),
    /--allow-text together with --choices/,
  );
});

test('API failures retain other error behavior and do not infer upgrades from English text', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, code, message, expected] of [
      [401, 'unauthorized', 'revoked', 'This computer is no longer paired with GreatPing.'],
      [429, 'rate_limited', 'wait', 'Too many requests. Try again in a minute.'],
      [
        503,
        'http_error',
        'unavailable',
        'GreatPing is having trouble right now. Try again shortly.',
      ],
      [
        400,
        'invalid_request',
        'this version of GreatPing is out of date',
        'This version of GreatPing is out of date',
      ],
      [426, 'http_error', 'update the app', 'Update the app'],
    ]) {
      globalThis.fetch = async () => Response.json({ error: { code, message } }, { status });
      await assert.rejects(api({ apiUrl: DEFAULT_API_URL }, 'GET', '/machine/me'), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, status);
        assert.equal(error.code, code);
        assert.equal(error.message, expected);
        return true;
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an error code from the service is kept only as a bounded identifier', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [code, message] of [
      ['\x1b]52;c;cGF5bG9hZA==\x07', undefined],
      ['bad\x1b[2Kcode', '\x1b[2K'],
      ['x'.repeat(65), undefined],
      [{ nested: true }, undefined],
    ]) {
      globalThis.fetch = async () => Response.json({ error: { code, message } }, { status: 400 });
      await assert.rejects(api({ apiUrl: DEFAULT_API_URL }, 'GET', '/machine/me'), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, 'http_error');
        assert.equal(error.message, 'Request failed (400 http_error).');
        return true;
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a successful request is not failed by a busy local settings cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'greatping-cli-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  try {
    // A live process holds the settings lock, and the writer's wait runs out.
    const dir = configDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `.config-lock-${process.pid}-held`), '1');
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    let skew = 0;
    globalThis.fetch = async () => {
      Date.now = () => {
        skew += 10_000;
        return originalNow() + skew;
      };
      return Response.json(
        { id: 'req_1', status: 'pending' },
        { status: 201, headers: { [PROJECT_LABELS_HEADER]: 'folder' } },
      );
    };
    try {
      const config = { apiUrl: DEFAULT_API_URL, machineToken: 't' };
      const result = await api(config, 'POST', '/requests', { body: {} });
      assert.deepEqual(result, { id: 'req_1', status: 'pending' });
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
    }
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a real redirect response cannot forward a credential or trigger a second request', async () => {
  const calls = [];
  const relay = createServer((request, response) => {
    calls.push(request.url);
    response.writeHead(302, { location: '/credential-target' });
    response.end();
  });
  await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) =>
    originalFetch(
      url.replace(DEFAULT_API_URL, `http://127.0.0.1:${relay.address().port}`),
      options,
    );
  try {
    await assert.rejects(
      api({ apiUrl: DEFAULT_API_URL, machineToken: 'test-token' }, 'GET', '/machine/me'),
      (error) => error.code === 'network',
    );
    assert.deepEqual(calls, ['/v1/machine/me']);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => relay.close(resolve));
  }
});

test('MCP client names map to alert hosts', async () => {
  const { hostFromClientName } = await import('../src/operations.ts');
  for (const [name, host] of [
    ['claude-code', 'claude-code'],
    ['codex-mcp-client', 'codex'],
    ['cursor-vscode', 'cursor'],
    ['opencode', 'opencode'],
    ['gemini-cli-mcp-client', 'gemini-cli'],
    ['qwen-cli-mcp-client-greatping', 'qwen-code'],
    ['github-copilot-cli', 'copilot'],
    // What the Antigravity CLI 1.5.17 sends (scripts/verify-antigravity.mjs).
    ['antigravity-client', 'antigravity'],
    ['pi', 'pi'],
    ['pi-coding-agent', 'pi'],
    ['pipeline-runner', 'other'],
    [undefined, 'other'],
  ]) {
    assert.equal(hostFromClientName(name), host, String(name));
  }
});

test('greatping project names, hides and resets the current project locally', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  const cli = new URL('../dist/index.js', import.meta.url).pathname;
  const root = mkdtempSync(join(tmpdir(), 'greatping-project-'));
  try {
    const repo = join(root, 'acme-acquisition-2026');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'web'));
    const run = (...args) =>
      spawnSync(process.execPath, [cli, 'project', ...args], {
        cwd: join(repo, 'web'),
        env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, '.config') },
        encoding: 'utf8',
      });
    assert.equal(run('name', 'Client', 'A').status, 0);
    const named = JSON.parse(run('show', '--json').stdout);
    assert.equal(named.root.endsWith('acme-acquisition-2026'), true);
    assert.deepEqual(named.override, { name: 'Client A' });
    assert.equal(named.mode, 'hidden');
    assert.equal(run('hide').status, 0);
    assert.deepEqual(JSON.parse(run('list', '--json').stdout).projects[named.root], {
      hidden: true,
    });
    assert.equal(run('reset').status, 0);
    assert.deepEqual(JSON.parse(run('list', '--json').stdout).projects, {});
    // Changing the computer's mode needs a pairing.
    assert.notEqual(run('labels', 'folder').status, 0);
    assert.notEqual(run('labels', 'sometimes').status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
