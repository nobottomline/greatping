import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeSteps } from '../src/integrations/events.ts';

const cli =
  process.env.GREATPING_TEST_CLI ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const node = process.env.GREATPING_TEST_NODE ?? process.execPath;

test('native lifecycle correlates prompts, resolves cancellation and requires finished opt-in', () => {
  const input = { session_id: 'session', correlation: 'permission:1', reason: 'permission' };
  assert.deepEqual(nativeSteps({ ...input, hook_event_name: 'PromptOpen' }, { finished: false }), [
    { op: 'notify', correlation: 'permission:1', reason: 'permission' },
  ]);
  assert.deepEqual(nativeSteps({ ...input, hook_event_name: 'PromptClose' }, { finished: false }), [
    { op: 'resolve', correlation: 'permission:1' },
  ]);
  assert.deepEqual(nativeSteps({ ...input, hook_event_name: 'Started' }, { finished: false }), [
    { op: 'resolve-session' },
  ]);
  for (const hook_event_name of ['SessionEnd', 'Finished'])
    assert.deepEqual(nativeSteps({ ...input, hook_event_name }, { finished: false }), [
      { op: 'resolve-session' },
    ]);
  assert.equal(
    nativeSteps({ ...input, hook_event_name: 'Finished' }, { finished: true })[1].reason,
    'finished',
  );
  assert.deepEqual(
    nativeSteps(
      { ...input, reason: 'private command', hook_event_name: 'PromptOpen' },
      { finished: true },
    ),
    [],
  );
});

test('OpenCode setup is offline, repeatable, preserves config and refuses modified ownership', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping native ownership '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    OPENCODE_CONFIG_DIR: join(root, 'opencode'),
    PI_CODING_AGENT_DIR: join(root, 'pi'),
    PATH: join(root, 'bin'),
    NODE_OPTIONS: `--import=${new URL('./fixtures/isolated-hosts.mjs', import.meta.url).href}`,
    CI: '1',
    NO_COLOR: '1',
  };
  mkdirSync(env.PATH);
  if (process.platform === 'win32') copyFileSync(node, join(env.PATH, 'node.exe'));
  else symlinkSync(node, join(env.PATH, 'node'));
  mkdirSync(env.OPENCODE_CONFIG_DIR);
  const config = join(env.OPENCODE_CONFIG_DIR, 'opencode.jsonc');
  const original = '{ // preserve my comment\n "foreign": true\n}\n';
  writeFileSync(config, original);
  const invoke = (args) =>
    spawnSync(node, [cli, ...args], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(invoke(['setup', 'opencode']).status, 1);
  if (process.platform !== 'win32') {
    const host = join(root, 'host.mjs');
    symlinkSync(host, join(env.PATH, 'opencode'));
    // OpenCode 1.x prints a bare version, OpenCode 2 `opencode vX.Y.Z`.
    for (const printed of ['1.18.33', 'opencode v2.3.2', 'opencode v3.0.0', 'v1.2.3-beta']) {
      writeFileSync(host, `console.log(${JSON.stringify(printed)});\n`, { mode: 0o755 });
      const incompatible = invoke(['setup', 'opencode', '--yes']);
      assert.equal(incompatible.status, 1, printed);
      assert.match(
        incompatible.stderr + incompatible.stdout,
        /requires OpenCode >=1\.18\.34 and <2\.0\.0 or >=2\.4\.0 and <3\.0\.0/,
      );
      assert.equal(readFileSync(config, 'utf8'), original);
      assert.equal(existsSync(join(env.OPENCODE_CONFIG_DIR, 'plugins', 'greatping.js')), false);
    }
    const command = join(env.PATH, 'opencode');
    const binary = join(root, 'opencode-binary');
    copyFileSync(node, binary);
    rmSync(command);
    symlinkSync(binary, command);
    env.GREATPING_TEST_OPENCODE_COMMAND = command;
    for (const [printed, input] of [
      ['opencode v2.4.1', 'on'],
      ['1.19.6', 'unsupported'],
    ]) {
      env.GREATPING_TEST_OPENCODE_VERSION = printed;
      const mtime = new Date(printed.startsWith('opencode') ? 1_000_000 : 2_000_000);
      utimesSync(binary, mtime, mtime);
      const before = JSON.parse(invoke(['status', '--json']).stdout).integrations.find(
        ({ id }) => id === 'opencode',
      );
      assert.equal(before?.coverage.input, undefined);
      const accepted = invoke(['setup', 'opencode', '--yes', '--no-finished']);
      assert.equal(accepted.status, 0, `${printed}: ${accepted.stderr}`);
      const report = JSON.parse(invoke(['status', '--json']).stdout).integrations.find(
        ({ id }) => id === 'opencode',
      );
      assert.equal(report.coverage.input, input);
      // OpenCode 2 loads plugins in its background service.
      if (printed.startsWith('opencode')) assert.match(accepted.stderr, /opencode service restart/);
      assert.equal(readFileSync(config, 'utf8'), original);
    }
    delete env.GREATPING_TEST_OPENCODE_COMMAND;
    rmSync(command);
    symlinkSync(host, command);
    const versionFile = join(root, 'version.txt');
    writeFileSync(
      host,
      `import { readFileSync } from 'node:fs'; console.log(readFileSync(${JSON.stringify(versionFile)}, 'utf8'));`,
      { mode: 0o755 },
    );
    // The wrapper itself does not change, but it can switch releases at any time.
    for (const printed of ['opencode v2.4.1', '1.19.6']) {
      writeFileSync(versionFile, printed);
      assert.equal(invoke(['setup', 'opencode', '--yes']).status, 0);
      const report = JSON.parse(invoke(['status', '--json']).stdout).integrations.find(
        ({ id }) => id === 'opencode',
      );
      assert.equal(report.coverage.input, undefined);
    }
    rmSync(join(env.PATH, 'opencode'));
  }
  for (let i = 0; i < 2; i++) {
    const result = invoke(['setup', 'opencode', '--yes', '--no-finished']);
    assert.equal(result.status, 0, result.stderr);
  }
  const status = JSON.parse(invoke(['status', '--json']).stdout);
  assert.equal(status.plugins.find((p) => p.id === 'opencode').status, 'ready');
  assert.equal(status.plugins.find((p) => p.id === 'opencode').finished, false);
  const report = status.integrations.find(({ id }) => id === 'opencode');
  assert.equal(report.integration, 'adapter');
  assert.equal(report.mcpState, 'ok');
  assert.deepEqual(report.coverage, {
    question: 'on',
    permission: 'on',
    finished: 'off',
    error: 'unsupported',
  });
  assert.equal(readFileSync(config, 'utf8'), original);
  // Global migration still targets legacy integrations even with native hosts.
  const migration = invoke(['setup', '--migrate', '--yes']);
  assert.match(migration.stderr + migration.stdout, /requires an installed GreatPing plugin/);
  assert.doesNotMatch(migration.stderr + migration.stdout, /for Claude\/Codex direct/);
  const prefs = join(env.XDG_CONFIG_HOME, 'greatping/plugins/opencode.json');
  const preferences = JSON.parse(readFileSync(prefs, 'utf8'));
  writeFileSync(prefs, JSON.stringify({ ...preferences, launcher: { command: node, args: [42] } }));
  assert.equal(
    JSON.parse(invoke(['status', '--json']).stdout).plugins.find((p) => p.id === 'opencode').status,
    'broken',
  );
  invoke(['doctor', '--fix']);
  assert.equal(
    JSON.parse(invoke(['status', '--json']).stdout).plugins.find((p) => p.id === 'opencode').status,
    'ready',
  );
  const entry = join(env.OPENCODE_CONFIG_DIR, 'plugins', 'greatping.js');
  writeFileSync(entry, '// user edited this adapter\n');
  assert.equal(invoke(['setup', 'opencode', '--yes']).status, 1);
  assert.equal(invoke(['setup', 'opencode', '--remove', '--yes']).status, 1);
  assert.equal(readFileSync(entry, 'utf8'), '// user edited this adapter\n');
  assert.equal(readFileSync(config, 'utf8'), original);
  if (process.platform !== 'win32') {
    rmSync(entry);
    const foreign = join(root, 'foreign-target.js');
    symlinkSync(foreign, entry);
    assert.equal(invoke(['setup', 'opencode', '--yes']).status, 1);
    assert.equal(invoke(['setup', 'opencode', '--remove', '--yes']).status, 1);
    assert.equal(existsSync(foreign), false, 'A broken foreign link was not followed');
  }
});

test('removing a managed OpenCode skill preserves other hosts and the canonical skill', {
  skip: process.platform === 'win32',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping native skill scope '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const opencode = join(root, 'opencode');
  const claude = join(root, '.claude');
  const canonical = join(root, '.agents/skills/greatping');
  for (const path of [bin, canonical, join(opencode, 'skills'), join(claude, 'skills')])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(canonical, 'SKILL.md'), '---\nname: greatping\n---\n');
  writeFileSync(
    join(root, '.agents/.skill-lock.json'),
    JSON.stringify({ version: 3, skills: { greatping: { source: 'nobottomline/greatping' } } }),
  );
  symlinkSync(canonical, join(opencode, 'skills/greatping'));
  symlinkSync(canonical, join(claude, 'skills/greatping'));
  writeFileSync(
    join(bin, 'npx'),
    `#!${node}\nconst fs=require('node:fs'),path=require('node:path');
if(process.argv.at(-1)!=='opencode') process.exit(1);
fs.unlinkSync(path.join(process.env.OPENCODE_CONFIG_DIR,'skills/greatping'));
`,
    { mode: 0o755 },
  );
  const result = spawnSync(node, [cli, 'setup', 'opencode', '--remove', '--yes'], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_STATE_HOME: '',
      CLAUDE_CONFIG_DIR: claude,
      CODEX_HOME: join(root, '.codex'),
      OPENCODE_CONFIG_DIR: opencode,
      PI_CODING_AGENT_DIR: join(root, 'pi'),
      PATH: bin,
      CI: '1',
      NO_COLOR: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(opencode, 'skills/greatping')), false);
  assert.equal(existsSync(join(claude, 'skills/greatping')), true);
  assert.equal(existsSync(join(canonical, 'SKILL.md')), true);
});

test('Cursor local plugin setup is offline, repeatable and preserves foreign configuration', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping cursor ownership '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    PATH: join(root, 'bin'),
    CI: '1',
    NO_COLOR: '1',
  };
  mkdirSync(env.PATH);
  if (process.platform === 'win32') copyFileSync(node, join(env.PATH, 'node.exe'));
  else symlinkSync(node, join(env.PATH, 'node'));
  mkdirSync(join(root, '.cursor'));
  const foreign = join(root, '.cursor/hooks.json');
  const original = JSON.stringify({ version: 1, hooks: { stop: [{ command: 'foreign-hook' }] } });
  writeFileSync(foreign, original);
  const invoke = (args) =>
    spawnSync(node, [cli, ...args], { env, encoding: 'utf8', timeout: 20000 });
  for (let i = 0; i < 2; i++) {
    const result = invoke(['setup', 'cursor', '--yes']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
  const status = JSON.parse(invoke(['status', '--json']).stdout);
  const plugin = status.plugins.find((p) => p.id === 'cursor');
  const report = status.integrations.find(({ id }) => id === 'cursor');
  assert.equal(report.integration, 'adapter');
  assert.deepEqual(report.coverage, {
    question: 'unsupported',
    permission: 'unsupported',
    input: 'unsupported',
    finished: 'on',
    error: 'unsupported',
  });
  assert.equal(plugin.status, 'ready');
  assert.equal(plugin.finished, true);
  assert.deepEqual(plugin.alerts, []);
  assert.equal(readFileSync(foreign, 'utf8'), original);
  const manifest = join(root, '.cursor/plugins/local/greatping/.cursor-plugin/plugin.json');
  assert.ok(existsSync(manifest));
  const removal = invoke(['setup', 'cursor', '--remove', '--yes']);
  assert.equal(removal.status, 0, removal.stderr + removal.stdout);
  assert.equal(existsSync(manifest), false);
  assert.equal(readFileSync(foreign, 'utf8'), original);
  assert.equal(invoke(['setup', 'cursor', '--yes']).status, 0);
  writeFileSync(manifest, '{"name":"user-modified"}');
  assert.equal(invoke(['setup', 'cursor', '--yes']).status, 1);
  assert.equal(invoke(['setup', 'cursor', '--remove', '--yes']).status, 1);
  assert.equal(JSON.parse(readFileSync(manifest)).name, 'user-modified');
});

test('doctor finds an adapter from an older CLI and --fix updates it', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping outdated adapter '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    OPENCODE_CONFIG_DIR: join(root, 'opencode'),
    PATH: join(root, 'bin'),
    CI: '1',
    NO_COLOR: '1',
  };
  mkdirSync(env.PATH);
  symlinkSync(node, join(env.PATH, 'node'));
  const host = join(root, 'host.mjs');
  writeFileSync(host, "console.log('opencode v2.4.1');\n", { mode: 0o755 });
  symlinkSync(host, join(env.PATH, 'opencode'));
  const invoke = (args) =>
    spawnSync(node, [cli, ...args], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(invoke(['setup', 'opencode', '--yes']).status, 0);
  // What an older CLI left behind: its own adapter, recorded as owned.
  const adapter = join(env.XDG_CONFIG_HOME, 'greatping', 'adapters', 'opencode');
  const manifest = join(adapter, 'package.json');
  const current = JSON.parse(readFileSync(manifest, 'utf8')).version;
  writeFileSync(manifest, JSON.stringify({ name: '@greatping/opencode', version: '0.1.2' }));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const { fingerprint, recordAsset } = await import('../src/integrations/ownership.ts');
    recordAsset({
      kind: 'adapter',
      host: 'opencode',
      path: adapter,
      fingerprint: fingerprint(adapter),
    });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
  const status = () =>
    JSON.parse(invoke(['status', '--json']).stdout).plugins.find((p) => p.id === 'opencode');
  assert.equal(status().version, '0.1.2');
  const found = invoke(['doctor']);
  assert.match(
    found.stderr + found.stdout,
    new RegExp(`adapter 0\\.1\\.2 is older than this CLI's ${current.replaceAll('.', '\\.')}`),
  );
  const fixed = invoke(['doctor', '--fix']);
  assert.match(
    fixed.stderr + fixed.stdout,
    new RegExp(`updated the adapter to ${current.replaceAll('.', '\\.')}`),
  );
  assert.equal(status().version, current);
  assert.equal(status().status, 'ready');
  const preferences = join(env.XDG_CONFIG_HOME, 'greatping', 'plugins', 'opencode.json');
  const saved = JSON.parse(readFileSync(preferences, 'utf8'));
  const cached = join(root, '_npx/abc123/node_modules/greatping/dist/index.js');
  mkdirSync(join(root, '_npx/abc123/node_modules/greatping/dist'), { recursive: true });
  writeFileSync(cached, "console.log('0.6.0');\n");
  writeFileSync(
    preferences,
    JSON.stringify({ ...saved, launcher: { ...saved.launcher, args: [cached] } }),
  );
  assert.match(invoke(['doctor']).stderr, /package runner's cache/);
  assert.match(invoke(['doctor', '--fix']).stderr, /Fixed — OpenCode: configured the adapter/);
  assert.deepEqual(JSON.parse(readFileSync(preferences, 'utf8')).launcher, saved.launcher);
  // A newer adapter, from a newer CLI that ran before this one, is kept.
  writeFileSync(manifest, JSON.stringify({ name: '@greatping/opencode', version: '9.0.0' }));
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const { fingerprint, recordAsset } = await import('../src/integrations/ownership.ts');
    recordAsset({
      kind: 'adapter',
      host: 'opencode',
      path: adapter,
      fingerprint: fingerprint(adapter),
    });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
  const newer = invoke(['doctor', '--fix']);
  assert.doesNotMatch(newer.stderr + newer.stdout, /older than this CLI|updated the adapter/);
  assert.equal(status().version, '9.0.0');
  // An older, unconfigured adapter whose bridge refuses this CLI (bridges
  // before 0.3.1 refused prerelease labels) is updated before it is configured.
  writeFileSync(manifest, JSON.stringify({ name: '@greatping/opencode', version: '0.3.0' }));
  writeFileSync(join(adapter, 'bridge.mjs'), 'process.exit(1);\n');
  rmSync(preferences);
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const { fingerprint, recordAsset } = await import('../src/integrations/ownership.ts');
    recordAsset({
      kind: 'adapter',
      host: 'opencode',
      path: adapter,
      fingerprint: fingerprint(adapter),
    });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
  assert.equal(status().status, 'unconfigured');
  const stale = invoke(['doctor', '--fix']);
  const output = stale.stderr + stale.stdout;
  assert.match(output, new RegExp(`updated the adapter to ${current.replaceAll('.', '\\.')}`));
  assert.match(output, /configured the adapter/);
  assert.doesNotMatch(output, /could not configure/);
  assert.equal(status().version, current);
  assert.equal(status().status, 'ready');
});

test('doctor names an old bridge instead of blaming a prerelease CLI', {
  skip: process.platform === 'win32' || Boolean(process.env.GREATPING_TEST_CLI),
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'greatping prerelease doctor '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // This CLI's build, labeled as a fleet prerelease.
  const own = fileURLToPath(new URL('..', import.meta.url));
  const pkg = join(root, 'cli');
  mkdirSync(pkg);
  cpSync(join(own, 'dist'), join(pkg, 'dist'), { recursive: true });
  symlinkSync(join(own, 'node_modules'), join(pkg, 'node_modules'));
  const manifest = JSON.parse(readFileSync(join(own, 'package.json'), 'utf8'));
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({ ...manifest, version: '0.5.4-main.g084f975' }),
  );
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    OPENCODE_CONFIG_DIR: join(root, 'opencode'),
    PATH: join(root, 'bin'),
    CI: '1',
    NO_COLOR: '1',
  };
  mkdirSync(env.PATH);
  symlinkSync(node, join(env.PATH, 'node'));
  const host = join(root, 'host.mjs');
  writeFileSync(host, "console.log('opencode v2.4.1');\n", { mode: 0o755 });
  symlinkSync(host, join(env.PATH, 'opencode'));
  const invoke = (args) =>
    spawnSync(node, [join(pkg, 'dist', 'index.js'), ...args], {
      env,
      encoding: 'utf8',
      timeout: 20000,
    });
  assert.match(invoke(['--version']).stdout, /0\.5\.4-main\.g084f975/);
  const setup = invoke(['setup', 'opencode', '--yes']);
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);
  // An adapter 0.3.0 whose bridge refuses the label as 0.3.0 did, left by an
  // older CLI, that this one cannot replace: OpenCode 2.3 is unsupported.
  const adapter = join(env.XDG_CONFIG_HOME, 'greatping', 'adapters', 'opencode');
  writeFileSync(
    join(adapter, 'package.json'),
    JSON.stringify({ name: '@greatping/opencode', version: '0.3.0' }),
  );
  writeFileSync(
    join(adapter, 'bridge.mjs'),
    "console.error('GreatPing plugin: A compatible GreatPing CLI is required (>=0.4.0, <1.0.0).');\nprocess.exit(1);\n",
  );
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const { fingerprint, recordAsset } = await import('../src/integrations/ownership.ts');
    recordAsset({
      kind: 'adapter',
      host: 'opencode',
      path: adapter,
      fingerprint: fingerprint(adapter),
    });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
  writeFileSync(host, "console.log('opencode v2.3.2');\n", { mode: 0o755 });
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const output = (({ stderr, stdout }) => stderr + stdout)(invoke(args));
    assert.match(output, /adapter 0\.3\.0 is older than this CLI's/, args.join(' '));
    assert.match(
      output,
      /0\.3\.0 refuses the CLI its launcher starts, 0\.5\.4-main\.g084f975/,
      args.join(' '),
    );
    assert.doesNotMatch(
      output,
      /compatible GreatPing CLI is required|check failed/,
      args.join(' '),
    );
  }
  // The same refusal of a stable CLI (out of range, or a failed probe) is
  // not the label's fault: doctor passes it on unchanged.
  const preferences = join(env.XDG_CONFIG_HOME, 'greatping', 'plugins', 'opencode.json');
  const saved = readFileSync(preferences, 'utf8');
  const parsed = JSON.parse(saved);
  writeFileSync(
    preferences,
    JSON.stringify({
      ...parsed,
      launcher: { command: node, args: [join(own, 'dist', 'index.js')] },
    }),
  );
  const unchanged = (({ stderr, stdout }) => stderr + stdout)(invoke(['doctor']));
  assert.match(unchanged, /check failed/);
  assert.match(unchanged, /compatible GreatPing CLI is required/);
  assert.doesNotMatch(unchanged, /refuses the CLI its launcher starts/);
  writeFileSync(preferences, saved);
  // Its check runs the launcher it saved, which may be a stable CLI: doctor
  // runs it rather than judging by its own version label.
  writeFileSync(join(adapter, 'bridge.mjs'), 'process.exit(0);\n');
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const { fingerprint, recordAsset } = await import('../src/integrations/ownership.ts');
    recordAsset({
      kind: 'adapter',
      host: 'opencode',
      path: adapter,
      fingerprint: fingerprint(adapter),
    });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
  const stable = (({ stderr, stdout }) => stderr + stdout)(invoke(['doctor']));
  assert.match(stable, /adapter 0\.3\.0 is older than this CLI's/);
  assert.doesNotMatch(stable, /refuses the CLI|cannot run this CLI|check failed/);
  // With the host supported again, --fix replaces the adapter and its check passes.
  writeFileSync(host, "console.log('opencode v2.4.1');\n", { mode: 0o755 });
  const fixed = invoke(['doctor', '--fix']);
  const output = fixed.stderr + fixed.stdout;
  assert.match(output, /updated the adapter to/);
  assert.doesNotMatch(output, /refuses the CLI|compatible GreatPing CLI is required|check failed/);
});

test('Pi reports all extension dialog reasons and finished turns', {
  skip: process.platform === 'win32',
}, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'greatping-pi-report-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  const piHome = join(home, '.pi', 'agent');
  mkdirSync(bin);
  symlinkSync(node, join(bin, 'node'));
  writeFileSync(
    join(bin, 'pi'),
    `#!${node}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') console.log('1.6.0');
else if (process.argv[2] === 'install') {
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ packages: [process.argv[3]] }));
} else process.exitCode = 1;
`,
    { mode: 0o755 },
  );
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    PI_CODING_AGENT_DIR: piHome,
    PATH: bin,
    CI: '1',
  };
  const run = (...args) =>
    spawnSync(node, [cli, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const result = run('setup', 'pi', '--yes');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Restart Pi/);
  const status = JSON.parse(run('status', '--json').stdout);
  const report = status.integrations.find(({ id }) => id === 'pi');
  assert.equal(report.integration, 'adapter');
  assert.deepEqual(report.coverage, {
    question: 'on',
    permission: 'on',
    input: 'on',
    finished: 'on',
    error: 'unsupported',
  });
});
