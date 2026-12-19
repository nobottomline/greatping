import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { HOSTS, installHooks } from '../src/integrations/host-hooks.ts';
import { hostIntegrations, inspectHost, pluginDiagnostics } from '../src/integrations/index.ts';
import { inspectPlugin } from '../src/integrations/plugins.ts';
import { getAgentStatus } from '../src/operations.ts';
import './fixtures/isolated-hosts.mjs';

const repo = new URL('../../../', import.meta.url).pathname;
const pluginVersion = JSON.parse(
  readFileSync(join(repo, 'plugins/codex/greatping/plugin.json'), 'utf8'),
).version;
const cli = process.env.GREATPING_TEST_CLI ?? new URL('../dist/index.js', import.meta.url).pathname;
const node = process.env.GREATPING_TEST_NODE ?? process.execPath;
const isolatedHosts = new URL('./fixtures/isolated-hosts.mjs', import.meta.url).href;
const json = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

async function fixture(t, run) {
  const root = mkdtempSync(join(tmpdir(), 'greatping plugin onboarding '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    PATH: join(root, 'bin'),
    NO_COLOR: '1',
    CI: '1',
    // Agents installed for the whole computer are not the fixture's.
    NODE_OPTIONS: `--import=${isolatedHosts}`,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  for (const path of [
    env.HOME,
    env.XDG_CONFIG_HOME,
    env.CODEX_HOME,
    env.CLAUDE_CONFIG_DIR,
    env.PATH,
  ])
    mkdirSync(path, { recursive: true });
  const executable = (name) => {
    const path = join(env.PATH, process.platform === 'win32' ? `${name}.cmd` : name);
    writeFileSync(path, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
  };
  symlinkSync(node, join(env.PATH, process.platform === 'win32' ? 'node.exe' : 'node'));
  const pairing = join(env.XDG_CONFIG_HOME, 'greatping/config.json');
  json(pairing, { fixture: 'preserved' });
  const invoke = (args) =>
    spawnSync(node, [cli, ...args], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 15000,
    });
  const plugin = (host, enabled = true, version = pluginVersion) => {
    const path = join(
      host === 'claude' ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME,
      'plugins/cache/greatping/greatping',
      version,
    );
    cpSync(join(repo, 'plugins', host, 'greatping'), path, { recursive: true, filter: () => true });
    if (host === 'claude') {
      json(join(env.CLAUDE_CONFIG_DIR, 'plugins/installed_plugins.json'), {
        version: 2,
        plugins: { 'greatping@greatping': [{ scope: 'user', installPath: path, version }] },
      });
      json(HOSTS.claude.settingsPath(), {
        enabledPlugins: { 'greatping@greatping': enabled },
        foreign: 'preserved',
      });
    } else {
      writeFileSync(
        join(env.CODEX_HOME, 'config.toml'),
        `[plugins.'greatping@greatping']\nenabled = ${enabled}\n`,
      );
    }
    return path;
  };
  try {
    await run({ root, env, invoke, plugin, pairing, executable });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('a leftover cache or unrelated plugin is not a registered GreatPing installation', async (t) =>
  fixture(t, async ({ env }) => {
    cpSync(
      join(repo, 'plugins/codex/greatping'),
      join(env.CODEX_HOME, 'plugins/cache/greatping/greatping/old'),
      { recursive: true, filter: () => true },
    );
    writeFileSync(
      join(env.CODEX_HOME, 'config.toml'),
      '[plugins."foreign@market"]\nenabled = true\n',
    );
    assert.equal(inspectPlugin('codex').status, 'absent');
    assert.equal(inspectPlugin('claude').status, 'absent');
  }));

test('setup discovers both packages, keeps private pairing and avoids duplicate integrations', async (t) =>
  fixture(t, async ({ env, invoke, plugin, pairing }) => {
    const before = readFileSync(pairing, 'utf8');
    const settings = {};
    for (const host of ['claude', 'codex']) {
      plugin(host);
      const path =
        host === 'claude' ? HOSTS.claude.settingsPath() : join(env.CODEX_HOME, 'config.toml');
      settings[host] = readFileSync(path, 'utf8');
      assert.equal(inspectPlugin(host).status, 'unconfigured');
      const unapproved = invoke(['setup', host]);
      assert.equal(unapproved.status, 1);
      assert.match(unapproved.stderr, /--yes/);
      const result = invoke(['setup', host, '--yes']);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /: configure the plugin/);
      assert.equal(inspectPlugin(host).status, 'ready');
      assert.equal(inspectHost(host).hooks.status, 'off');
      assert.equal(readFileSync(path, 'utf8'), settings[host]);
      assert.equal(existsSync(join(env.XDG_CONFIG_HOME, 'greatping/setup-options.json')), false);
    }
    const integrations = hostIntegrations();
    assert.deepEqual(
      integrations.map((entry) => [entry.id, entry.hooks, entry.mcp, entry.skill, entry.finished]),
      [
        ['claude-code', 'ok', true, true, false],
        ['codex', 'ok', true, true, true],
      ],
    );
    const status = JSON.parse(invoke(['status', '--json']).stdout);
    assert.deepEqual(status.integrations, integrations);
    assert.equal(status.plugins.find((entry) => entry.id === 'codex').hookTrust, 'host-managed');
    const mcpStatus = await getAgentStatus();
    assert.deepEqual(mcpStatus.integrations, integrations);
    assert.doesNotMatch(JSON.stringify(mcpStatus), /cache\/|launcher|config\.json/);
    assert.equal(readFileSync(pairing, 'utf8'), before);
  }));

test(
  'setup names an old plugin that refuses a prerelease CLI, not a stable one',
  {
    skip: process.platform === 'win32' || Boolean(process.env.GREATPING_TEST_CLI),
  },
  async (t) =>
    fixture(t, async ({ root, env, invoke, plugin }) => {
      // A plugin before 0.3.1 refuses every CLI it rejects with this one message.
      const path = plugin('claude', true, '0.3.0');
      const manifest = join(path, '.claude-plugin/plugin.json');
      json(manifest, { ...JSON.parse(readFileSync(manifest, 'utf8')), version: '0.3.0' });
      writeFileSync(
        join(path, 'scripts/bridge.mjs'),
        "console.error('GreatPing plugin: A compatible GreatPing CLI is required (>=0.4.0, <1.0.0).');\nprocess.exit(1);\n",
      );
      // A stable CLI refused (out of range, or a failed probe): passed on unchanged.
      const stable = invoke(['setup', 'claude', '--yes']);
      assert.notEqual(stable.status, 0);
      assert.match(stable.stderr, /compatible GreatPing CLI is required/);
      assert.doesNotMatch(stable.stderr, /accepts only a GreatPing 0\.x release/);
      // This CLI's build labeled as a fleet prerelease: the plugin is named.
      const own = new URL('..', import.meta.url).pathname;
      const pkg = join(root, 'prerelease');
      mkdirSync(pkg);
      cpSync(join(own, 'dist'), join(pkg, 'dist'), { recursive: true });
      symlinkSync(join(own, 'node_modules'), join(pkg, 'node_modules'));
      const meta = JSON.parse(readFileSync(join(own, 'package.json'), 'utf8'));
      json(join(pkg, 'package.json'), { ...meta, version: '0.5.4-main.g084f975' });
      const labeled = spawnSync(node, [join(pkg, 'dist/index.js'), 'setup', 'claude', '--yes'], {
        env: { ...process.env, ...env },
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.notEqual(labeled.status, 0);
      assert.match(
        labeled.stderr,
        /plugin 0\.3\.0 accepts only a GreatPing 0\.x release, not 0\.5\.4-main\.g084f975/,
      );
      assert.match(labeled.stderr, /Claude Code's plugin manager/);
      assert.doesNotMatch(labeled.stderr, /compatible GreatPing CLI is required/);
      // The explicit migration names it the same way.
      const migrate = spawnSync(
        node,
        [join(pkg, 'dist/index.js'), 'setup', 'claude', '--migrate', '--yes'],
        { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000 },
      );
      assert.notEqual(migrate.status, 0);
      assert.match(migrate.stderr, /plugin 0\.3\.0 accepts only a GreatPing 0\.x release/);
      assert.doesNotMatch(migrate.stderr, /compatible GreatPing CLI is required/);
    }),
);

test('disabled plugins and unreadable registrations block direct setup and hook installation', async (t) =>
  fixture(t, async ({ env, invoke, plugin, pairing }) => {
    const before = readFileSync(pairing, 'utf8');
    for (const host of ['claude', 'codex']) {
      plugin(host, false);
      assert.equal(inspectPlugin(host).status, 'disabled');
      const report = hostIntegrations().find(
        ({ id }) => id === (host === 'claude' ? 'claude-code' : 'codex'),
      );
      assert.equal(report.integration, 'plugin');
      assert.equal(report.disabled, true);
      assert.equal(report.hooks, 'broken');
      assert.equal(report.coverage.question, 'off');
      assert.equal(report.coverage.finished, 'off');
      assert.equal(report.mcpState, 'off');
      assert.equal(invoke(['setup', host, '--yes']).status, 1);
      assert.equal(invoke(['hooks', 'install', host]).status, 1);
      assert.equal(invoke(['doctor', '--fix']).status, 1); // unpaired
      assert.equal(inspectHost(host).hooks.status, 'off');
      assert.equal(
        existsSync(join(env.XDG_CONFIG_HOME, 'greatping/plugins', `${host}.json`)),
        false,
      );
    }
    writeFileSync(join(env.CODEX_HOME, 'config.toml'), 'private = "DO_NOT_EXPOSE\n');
    assert.equal(inspectPlugin('codex').status, 'unknown');
    const result = invoke(['setup', 'codex', '--yes']);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /DO_NOT_EXPOSE/);
    assert.doesNotMatch(JSON.stringify(pluginDiagnostics()), /DO_NOT_EXPOSE/);
    assert.equal(readFileSync(pairing, 'utf8'), before);
  }));

test('doctor repairs plugin launchers and malformed preferences without restoring direct hooks', async (t) =>
  fixture(t, async ({ root, env, invoke, plugin }) => {
    plugin('claude');
    assert.equal(invoke(['setup', 'claude', '--yes', '--finished']).status, 0);
    const file = join(env.XDG_CONFIG_HOME, 'greatping/plugins/claude.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const cached = join(root, '_npx/abc123/node_modules/greatping/dist/index.js');
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, "console.log('0.6.0');\n");
    saved.launcher.args = [cached];
    json(file, saved);
    assert.equal(inspectPlugin('claude').status, 'broken');
    assert.match(invoke(['doctor']).stderr, /package runner's cache/);
    const repaired = invoke(['doctor', '--fix']);
    assert.equal(repaired.status, 1); // pairing remains required
    assert.match(repaired.stderr, /GreatPing plugin/);
    // --fix says what it repaired.
    assert.match(repaired.stderr, /Fixed — Claude Code: configured the plugin/);
    // Only the pairing remains, which --fix cannot do: no --fix advice.
    assert.doesNotMatch(repaired.stderr, /doctor --fix/);
    assert.equal(inspectPlugin('claude').status, 'ready');
    assert.equal(inspectPlugin('claude').finished, true);
    assert.equal(inspectHost('claude').hooks.status, 'off');
    writeFileSync(file, '{"private":"DO_NOT_EXPOSE');
    assert.equal(invoke(['setup', 'claude', '--yes']).status, 0);
    assert.equal(inspectPlugin('claude').status, 'ready');
  }));

test('standalone plugin configure never saves a cached executable or script', async (t) =>
  fixture(t, async ({ root, env, plugin }) => {
    const bridge = join(plugin('claude'), 'scripts/bridge.mjs');
    const cache = join(root, '_npx/abc123/node_modules');
    const shim = join(cache, '.bin', 'greatping');
    const script = join(cache, 'greatping/dist/index.js');
    mkdirSync(dirname(shim), { recursive: true });
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "console.log('0.6.0');\n", { mode: 0o755 });
    symlinkSync(script, shim);
    const cachedEnv = { ...env, PATH: [join(cache, '.bin'), env.PATH].join(delimiter) };
    for (const args of [[], ['--command', node, '--arg', script]]) {
      const result = spawnSync(node, [bridge, 'claude', 'configure', ...args], {
        env: cachedEnv,
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Install GreatPing globally/);
      assert.equal(existsSync(join(env.XDG_CONFIG_HOME, 'greatping/plugins/claude.json')), false);
    }
  }));

test('explicit migration captures alert preferences, preserves foreign hooks and retains plugin registration', async (t) =>
  fixture(t, async ({ env, invoke, plugin, pairing }) => {
    plugin('claude');
    const launcher = { command: join(env.PATH, 'node'), args: [cli] };
    installHooks(HOSTS.claude, launcher, true, ['questions']);
    const file = HOSTS.claude.settingsPath();
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    settings.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: 'foreign-hook' }] });
    json(file, settings);
    const before = readFileSync(pairing, 'utf8');
    const conflict = invoke(['setup', 'claude', '--yes']);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /--migrate/);
    assert.notEqual(inspectHost('claude').hooks.status, 'off');
    const result = invoke(['setup', 'claude', '--migrate', '--yes']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(inspectHost('claude').hooks.status, 'off');
    assert.equal(inspectPlugin('claude').finished, true);
    assert.deepEqual(inspectPlugin('claude').alerts, ['questions']);
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(kept.enabledPlugins['greatping@greatping'], true);
    assert.equal(kept.foreign, 'preserved');
    assert.equal(kept.hooks.UserPromptSubmit[0].hooks[0].command, 'foreign-hook');
    assert.equal(readFileSync(pairing, 'utf8'), before);
  }));

test('Codex completion preference changes keep MCP and skill and always state trust limits', async (t) =>
  fixture(t, async ({ invoke, plugin }) => {
    plugin('codex');
    assert.equal(invoke(['setup', 'codex', '--yes', '--no-finished']).status, 0);
    const report = hostIntegrations().find((entry) => entry.id === 'codex');
    assert.equal(report.hooks, 'off');
    assert.equal(report.mcp, true);
    assert.equal(report.skill, true);
    const result = invoke(['doctor']);
    assert.match(result.stderr, /Codex does not report approvals/);
    // --yes keeps the choice, like the interactive plan, and says how to change it.
    const repeated = invoke(['setup', 'codex', '--yes']);
    assert.equal(repeated.status, 0);
    assert.match(repeated.stderr, /No changes needed\./);
    assert.match(repeated.stderr, /greatping setup codex --finished --yes/);
    assert.equal(inspectPlugin('codex').finished, false);
    // With alerts on, trust is named as Codex's own step, never claimed either way.
    assert.equal(invoke(['setup', 'codex', '--yes', '--finished']).status, 0);
    const trusted = invoke(['doctor']);
    assert.match(trusted.stderr, /trust the GreatPing hooks in \/hooks/);
    assert.doesNotMatch(trusted.stderr, /untrusted/);
    assert.match(invoke(['status']).stderr, /Codex runs new hooks once you trust them in \/hooks/);
  }));

test('multiple Codex cache versions are resolved by native inventory, never by newest directory', async (t) =>
  fixture(t, async ({ env, plugin }) => {
    const selected = plugin('codex');
    cpSync(selected, join(dirname(selected), '99.0.0'), { recursive: true, filter: () => true });
    const script = join(env.PATH, 'codex');
    writeFileSync(
      script,
      `#!${node}\nconsole.log(JSON.stringify({installed:[{pluginId:'greatping@greatping',version:'${pluginVersion}',enabled:true}]}));\n`,
      { mode: 0o755 },
    );
    assert.equal(inspectPlugin('codex').status, 'broken');
    const found = inspectPlugin('codex', true);
    assert.equal(found.status, 'unconfigured');
    assert.equal(found.path, selected);
  }));

test('incomplete installed packages cannot be configured or mistaken for working tools', async (t) =>
  fixture(t, async ({ env, invoke, plugin }) => {
    const path = plugin('claude');
    rmSync(join(path, '.mcp.json'));
    assert.equal(inspectPlugin('claude').status, 'broken');
    const result = invoke(['setup', 'claude', '--yes']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /incomplete/);
    assert.equal(existsSync(join(env.XDG_CONFIG_HOME, 'greatping/plugins/claude.json')), false);
    assert.equal(hostIntegrations()[0].mcp, false);
  }));

test('hook installation preflights every host before writing any direct integration', async (t) =>
  fixture(t, async ({ env, invoke, plugin, executable }) => {
    mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    // Both agents are installed; Codex's plugin conflicts with direct hooks.
    executable('claude');
    executable('codex');
    plugin('codex');
    assert.equal(invoke(['hooks', 'install']).status, 1);
    assert.equal(inspectHost('claude').hooks.status, 'off');
    assert.equal(inspectHost('codex').hooks.status, 'off');
  }));

test('quoted Codex MCP registrations produce a migration conflict and are not repaired over the plugin', async (t) =>
  fixture(t, async ({ env, invoke, plugin }) => {
    plugin('codex');
    const file = join(env.CODEX_HOME, 'config.toml');
    writeFileSync(
      file,
      readFileSync(file, 'utf8') +
        `\n[mcp_servers.'greatping'] # native TOML syntax\ncommand = 'foreign-launcher'\nargs = ['mcp']\n`,
    );
    const before = readFileSync(file, 'utf8');
    const result = invoke(['setup', 'codex', '--yes']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--migrate/);
    assert.ok(inspectHost('codex').conflicts.some((value) => value.includes('MCP')));
    assert.equal(invoke(['doctor', '--fix']).status, 1);
    assert.equal(readFileSync(file, 'utf8'), before);
  }));

test('direct removal preserves native plugin registration and completion preferences', async (t) =>
  fixture(t, async ({ env, invoke, plugin }) => {
    plugin('claude');
    assert.equal(invoke(['setup', 'claude', '--yes', '--finished']).status, 0);
    const before = readFileSync(HOSTS.claude.settingsPath(), 'utf8');
    assert.equal(invoke(['setup', 'claude', '--remove', '--yes']).status, 0);
    assert.equal(readFileSync(HOSTS.claude.settingsPath(), 'utf8'), before);
    assert.equal(inspectPlugin('claude').status, 'ready');
    assert.equal(inspectPlugin('claude').finished, true);
    assert.equal(existsSync(join(env.CLAUDE_CONFIG_DIR, 'plugins/installed_plugins.json')), true);
  }));

test('doctor reports an outdated bundled skill, updates it with --fix and keeps edits', async (t) =>
  fixture(t, async ({ env, invoke }) => {
    const { bundledSkill, installSkill } = await import('../src/integrations/skill.ts');
    const file = join(env.CLAUDE_CONFIG_DIR, 'skills/greatping/SKILL.md');
    installSkill('claude', '---\nname: greatping\ndescription: an older release\n---\n');
    const checked = invoke(['doctor']);
    assert.match(checked.stderr, /Skill\s+▲ update available — greatping doctor --fix/);
    assert.match(readFileSync(file, 'utf8'), /an older release/);
    invoke(['doctor', '--fix']);
    assert.equal(readFileSync(file, 'utf8'), bundledSkill());
    assert.match(invoke(['doctor']).stderr, /Skill\s+✔ installed/);

    // An edited copy is reported and kept, even by --fix.
    writeFileSync(file, `${bundledSkill()}\nMy rule.\n`);
    invoke(['doctor', '--fix']);
    assert.match(readFileSync(file, 'utf8'), /My rule/);
    assert.match(invoke(['doctor']).stderr, /edited locally; kept as is/);
  }));

test('bridge childEnvironment normalizes PATH and NODE_OPTIONS case-insensitively and splitPath handles Windows quotes', async () => {
  const { childEnvironment, splitPath } = await import('../../../plugins/shared/bridge.mjs');
  const launcher = { command: join('/opt/tools', 'greatping'), args: [] };
  const env = childEnvironment(launcher, {
    Path: `C:\\Windows${delimiter}C:\\Tools`,
    node_options: '--input-type=module --max-old-space-size=4096',
    no_update_notifier: '0',
    CUSTOM_VAR: 'kept',
  });
  assert.equal('Path' in env, false, 'duplicate Path key must be removed');
  assert.equal('node_options' in env, false, 'lowercase node_options key must be normalized');
  assert.equal('no_update_notifier' in env, false);
  assert.equal(
    env.PATH,
    [dirname(launcher.command), dirname(process.execPath), `C:\\Windows${delimiter}C:\\Tools`].join(
      delimiter,
    ),
  );
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096');
  assert.equal(env.NO_UPDATE_NOTIFIER, '1');
  assert.equal(env.CUSTOM_VAR, 'kept');

  // Quoted Windows PATH entries containing semicolons and spaces stay intact.
  assert.deepEqual(splitPath('"C:\\Program Files\\Tool;v1";C:\\Windows;"D:\\My Bin"', true), [
    'C:\\Program Files\\Tool;v1',
    'C:\\Windows',
    'D:\\My Bin',
  ]);
  assert.deepEqual(splitPath('/usr/bin:/bin', false), '/usr/bin:/bin'.split(delimiter));
});
