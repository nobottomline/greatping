import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { supportedNode } from '../plugins/shared/bridge.mjs';
import {
  atLeast,
  compareVersions,
  compatibleCli,
  isRelease,
  parseVersion,
} from '../plugins/shared/semver.mjs';
import {
  parseWindowsShellCommand,
  windowsShellCommand,
} from '../plugins/shared/windows-command.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(repo, 'plugins/shared/bridge.mjs');
const fixtureSource = `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log(process.env.FIXTURE_VERSION || '0.4.0');
  process.exit(0);
}
if (args[0] === 'runtime-health') { console.log(JSON.stringify({problem: process.env.FIXTURE_PAIRING_PROBLEM || null})); process.exit(0); }
appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({args, pid:process.pid})+'\\n');
if (process.env.FIXTURE_HANG === '1') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({input})+'\\n');
  process.stdout.write('fixture output');
  process.stderr.write('fixture diagnostic');
  process.exit(Number(process.env.FIXTURE_EXIT || 0));
}
`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'greatping plugin '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin with spaces');
  const home = join(root, 'home');
  const config = join(root, 'config');
  const codex = join(home, '.codex');
  for (const path of [bin, home, codex]) mkdirSync(path, { recursive: true });
  const script = join(root, 'fixture-cli.mjs');
  const log = join(root, 'calls.jsonl');
  writeFileSync(script, fixtureSource, { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(script, join(bin, 'greatping'));
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    CODEX_HOME: codex,
    CLAUDE_CONFIG_DIR: '',
    PATH: bin,
    FIXTURE_LOG: log,
    FIXTURE_VERSION: '0.4.0',
    FIXTURE_HANG: '',
    FIXTURE_EXIT: '',
    GREATPING_DISABLE: '',
    NO_UPDATE_NOTIFIER: '1',
  };
  const run = (host, mode, args = [], overrides = {}) =>
    spawnSync(process.execPath, [source, host, mode, ...args], {
      env: { ...env, ...overrides },
      input: overrides.input ?? '',
      encoding: 'utf8',
      timeout: 12_000,
    });
  const settings = (host) => join(config, 'greatping/plugins', `${host}.json`);
  const write = (path, value) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const calls = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { root, bin, home, config, codex, env, script, log, run, settings, write, calls };
}

test('generated packages contain their canonical skill and launcher and valid contained paths', (t) => {
  const f = fixture(t);
  const generated = spawnSync(
    process.execPath,
    ['scripts/build-agent-plugins.mjs', '--output', f.root],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(generated.status, 0, generated.stderr);
  const current = spawnSync(process.execPath, ['scripts/build-agent-plugins.mjs', '--check'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(current.status, 0, current.stderr);
  for (const host of ['claude', 'codex']) {
    const pkg = join(f.root, 'plugins', host, 'greatping');
    assert.equal(
      readFileSync(join(pkg, 'scripts/bridge.mjs'), 'utf8'),
      readFileSync(source, 'utf8'),
    );
    assert.equal(
      readFileSync(join(pkg, 'skills/greatping/SKILL.md'), 'utf8'),
      readFileSync(join(repo, 'skills/greatping/SKILL.md'), 'utf8'),
    );
    const hooks = JSON.parse(readFileSync(join(pkg, 'hooks/hooks.json'), 'utf8')).hooks;
    assert.equal(hooks.Stop[0].hooks[0].async, undefined);
    assert.equal(hooks.SessionEnd[0].hooks[0].async, undefined);
    if (host === 'codex') {
      assert.equal(hooks.PermissionRequest, undefined);
      // cmd.exe must not take `node` from the session's project directory.
      for (const groups of Object.values(hooks))
        assert.match(
          groups[0].hooks[0].command,
          /^set NoDefaultCurrentDirectoryInExePath=1& node /,
        );
    } else assert.equal(hooks.PreToolUse[0].matcher, 'AskUserQuestion');
    assert.ok(existsSync(join(pkg, 'LICENSE')));
  }
  for (const host of ['opencode', 'pi']) {
    const pkg = join(f.root, 'plugins', host, 'greatping');
    const metadata = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    assert.equal(metadata.name, `@greatping/${host}`);
    assert.equal(metadata.type, 'module');
    assert.equal(metadata.dependencies, undefined, 'Pi dependencies are provided by its host');
    for (const [generatedFile, canonical] of [
      ['index.js', `plugins/shared/${host}.js`],
      ['bridge.mjs', 'plugins/shared/bridge.mjs'],
      ['windows-command.mjs', 'plugins/shared/windows-command.mjs'],
      ['semver.mjs', 'plugins/shared/semver.mjs'],
      ['native.mjs', 'plugins/shared/native.mjs'],
      ['skills/greatping/SKILL.md', 'skills/greatping/SKILL.md'],
    ])
      assert.equal(
        readFileSync(join(pkg, generatedFile), 'utf8'),
        readFileSync(join(repo, canonical), 'utf8'),
      );
    if (host === 'pi') {
      assert.deepEqual(metadata.pi, { extensions: ['./index.js'], skills: ['./skills'] });
      assert.ok(metadata.keywords.includes('pi-package'));
    } else assert.equal(metadata.main, './index.js');
  }
  const catalog = JSON.parse(readFileSync(join(f.root, '.agents/plugins/marketplace.json')));
  assert.ok(existsSync(join(f.root, catalog.plugins[0].source.path, 'plugin.json')));
  const claude = JSON.parse(readFileSync(join(f.root, '.claude-plugin/marketplace.json')));
  assert.ok(existsSync(join(f.root, claude.plugins[0].source, '.claude-plugin/plugin.json')));
});

test('configuration preserves pairing, defaults and completion opt-in across package cache updates', (t) => {
  const f = fixture(t);
  const pairing = join(f.config, 'greatping/config.json');
  f.write(pairing, '{"fixture":"unchanged"}\n');
  assert.equal(f.run('claude', 'configure').status, 0);
  assert.equal(JSON.parse(readFileSync(f.settings('claude'))).finished, false);
  assert.equal(f.run('claude', 'configure', ['--finished']).status, 0);
  assert.equal(f.run('claude', 'configure').status, 0);
  assert.equal(JSON.parse(readFileSync(f.settings('claude'))).finished, true);
  assert.equal(f.run('codex', 'configure').status, 0);
  assert.equal(JSON.parse(readFileSync(f.settings('codex'))).finished, true);
  const copied = join(f.root, 'new cache with spaces/bridge.mjs');
  mkdirSync(dirname(copied), { recursive: true });
  cpSync(source, copied);
  for (const module of ['windows-command.mjs', 'semver.mjs'])
    cpSync(join(repo, 'plugins/shared', module), join(dirname(copied), module));
  const result = spawnSync(process.execPath, [copied, 'claude', 'check'], {
    env: f.env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const alias = join(f.root, 'cache alias');
  symlinkSync(dirname(copied), alias, 'dir');
  const throughAlias = spawnSync(process.execPath, [join(alias, 'bridge.mjs'), 'claude', 'check'], {
    env: f.env,
    encoding: 'utf8',
  });
  assert.equal(throughAlias.status, 0, throughAlias.stderr);
  assert.match(throughAlias.stderr, /launcher ready/);
  assert.equal(readFileSync(pairing, 'utf8'), '{"fixture":"unchanged"}\n');
  if (process.platform !== 'win32')
    assert.equal(statSync(f.settings('claude')).mode & 0o777, 0o600);
});

test('saved stable launcher survives a sparse PATH and forwards stdin and preference flags silently', (t) => {
  const f = fixture(t);
  assert.equal(f.run('claude', 'configure', ['--finished']).status, 0);
  const payload = '{"session_id":"local-fixture","hook_event_name":"Stop"}\n';
  const result = f.run('claude', 'hook', [], { PATH: '', input: payload, FIXTURE_EXIT: '7' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(f.calls()[0].args, [
    'hook',
    'claude',
    '--finished',
    '--alerts',
    'questions,permissions,tool-input',
  ]);
  assert.equal(f.calls()[1].input, payload);
});

test('legacy exec, quoted and encoded Windows handlers suppress duplicate plugin hooks', (t) => {
  for (const format of ['claude', 'codex', 'windows']) {
    const host = format === 'windows' ? 'codex' : format;
    const f = fixture(t);
    const path =
      host === 'claude' ? join(f.home, '.claude/settings.json') : join(f.codex, 'hooks.json');
    const handler =
      host === 'claude'
        ? {
            command: join(f.bin, 'greatping'),
            args: ['hook', host, '--finished', '--alerts', 'questions'],
          }
        : {
            command:
              format === 'windows'
                ? windowsShellCommand([join(f.bin, 'greatping'), 'hook', host, '--finished'])
                : `'${join(f.bin, 'greatping')}' hook '${host}' --finished`,
          };
    f.write(path, { hooks: { Stop: [{ hooks: [handler, { command: 'foreign-hook' }] }] } });
    const before = readFileSync(path, 'utf8');
    assert.equal(f.run(host, 'configure').status, 0);
    assert.equal(JSON.parse(readFileSync(f.settings(host))).finished, true);
    if (host === 'claude')
      assert.deepEqual(JSON.parse(readFileSync(f.settings(host))).alerts, ['questions']);
    assert.equal(f.run(host, 'hook', [], { input: 'private fixture' }).status, 0);
    assert.deepEqual(f.calls(), []);
    assert.match(f.run(host, 'check').stderr, /CLI hooks/);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
});

test('Windows hook scripts quote typographic apostrophes the way PowerShell reads them', () => {
  const parts = [String.raw`C:\Users\O’Brien\node.exe`, String.raw`C:\it‘s ‚odd‛\index.js`, "a'b"];
  const command = windowsShellCommand(parts);
  const prefix = command.slice(0, command.lastIndexOf(' ') + 1);
  const script = Buffer.from(command.slice(prefix.length), 'base64').toString('utf16le');
  // PowerShell's single-quoted string ends at U+0027 or any of U+2018 to
  // U+201B, and two of them in a row stand for the second.
  const quote = /['\u2018-\u201B]/;
  const literal = (text) => {
    assert.match(text[0], quote);
    let value = '';
    for (let i = 1; i < text.length; i++) {
      if (!quote.test(text[i])) value += text[i];
      else if (quote.test(text[i + 1] ?? '')) value += text[++i];
      else return { value, rest: text.slice(i + 1) };
    }
    assert.fail('unterminated string');
  };
  const assigned = (name) => {
    const line = script.split('\n').find((entry) => entry.startsWith(`$s.${name} = `));
    const { value, rest } = literal(line.slice(`$s.${name} = `.length));
    assert.equal(rest, '', `${name} leaves no code after its string`);
    return value;
  };
  assert.equal(assigned('FileName'), parts[0]);
  assert.equal(assigned('Arguments'), `"${parts[1]}" "${parts[2]}"`);
  assert.deepEqual(parseWindowsShellCommand(command), parts);
  // Earlier releases doubled only the ASCII quote; their hooks stay ours.
  const legacy = script.replace(/([\u2018-\u201B])\1/g, '$1');
  assert.notEqual(legacy, script);
  assert.deepEqual(
    parseWindowsShellCommand(prefix + Buffer.from(legacy, 'utf16le').toString('base64')),
    parts,
  );
});

test('foreign handlers do not suppress plugin hooks and are never changed', (t) => {
  const f = fixture(t);
  const path = join(f.home, '.claude/settings.json');
  f.write(path, { hooks: { Stop: [{ hooks: [{ command: 'echo greatping hook claude' }] }] } });
  const before = readFileSync(path, 'utf8');
  assert.equal(f.run('claude', 'configure').status, 0);
  assert.equal(f.run('claude', 'hook').status, 0);
  assert.equal(f.calls().length, 2);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('recorded custom launchers suppress duplicate hooks independently of their directory name', (t) => {
  for (const host of ['claude', 'codex']) {
    const f = fixture(t);
    const path =
      host === 'claude' ? join(f.home, '.claude/settings.json') : join(f.codex, 'hooks.json');
    const launcher = { command: join(f.bin, 'node'), args: [f.script] };
    const handler =
      host === 'claude'
        ? {
            command: launcher.command,
            args: [...launcher.args, 'hook', host, '--finished', '--alerts', 'questions'],
          }
        : { command: `'${launcher.command}' '${f.script}' hook '${host}' --finished` };
    f.write(path, { hooks: { Stop: [{ hooks: [handler] }] } });
    const journal = join(f.config, 'greatping/installation.json');
    f.write(journal, { version: 1, assets: [{ kind: 'hooks', host, path, launcher }] });
    assert.equal(f.run(host, 'configure').status, 0);
    assert.equal(f.run(host, 'check').status, 1);
    assert.equal(JSON.parse(readFileSync(f.settings(host))).finished, true);
    assert.equal(f.run(host, 'hook').status, 0);
    assert.deepEqual(f.calls(), []);
    // Another script using the same Node executable is not the recorded CLI.
    f.write(journal, {
      version: 1,
      assets: [
        {
          kind: 'hooks',
          host,
          path,
          launcher: { ...launcher, args: [join(f.root, 'foreign.mjs')] },
        },
      ],
    });
    assert.equal(f.run(host, 'check').status, 0);
    assert.equal(f.run(host, 'hook').status, 0);
    assert.equal(f.calls().length, 2);
  }
});

test('MCP conflicts refuse a second server without overwriting configuration or emitting protocol noise', (t) => {
  for (const host of ['claude', 'codex']) {
    const f = fixture(t);
    assert.equal(f.run(host, 'configure').status, 0);
    const path = host === 'claude' ? join(f.home, '.claude.json') : join(f.codex, 'config.toml');
    f.write(
      path,
      host === 'claude'
        ? { mcpServers: { greatping: { command: 'foreign-server' } } }
        : '[mcp_servers."greatping"] # user registration\ncommand = "foreign-server"\n',
    );
    const before = readFileSync(path, 'utf8');
    const result = f.run(host, 'mcp');
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /separately registered/);
    assert.deepEqual(f.calls(), []);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
});

const TRIPLE = '"""';

test('a Codex MCP server is found in every TOML form the CLI reads, and only that one', (t) => {
  const forms = [
    '[ mcp_servers . greatping ]\ncommand = "foreign-server"\n',
    '["mcp_servers".\'greatping\']\ncommand = "foreign-server"\n',
    '[mcp_servers]\ngreatping = { command = "foreign-server" }\n',
    'mcp_servers.greatping.command = "foreign-server"\n',
    '[mcp_servers.greatping.env]\nEXAMPLE = "kept"\n',
    'mcp_servers = { greatping = { command = "greatping", args = ["mcp"] } }\n',
    'mcp_servers = { other = { command = "x", args = ["a,b"] }, "greatping" = { command = "y" } }\n',
    'mcp_servers."greatping" = { command = "foreign-server" }\n',
    '[mcp_servers]\n"greatping" = { command = "foreign-server" }\n',
    // Triple quotes in a comment or a one-line string open nothing.
    `model = "x" # Example: ${TRIPLE}\n[mcp_servers.greatping]\ncommand = "foreign-server"\n`,
    `note = 'a ${TRIPLE} b'\n[mcp_servers.greatping]\ncommand = "foreign-server"\n`,
    `# ${TRIPLE}\n[mcp_servers.greatping]\ncommand = "foreign-server"\n`,
  ];
  for (const toml of forms) {
    const f = fixture(t);
    assert.equal(f.run('codex', 'configure').status, 0);
    f.write(join(f.codex, 'config.toml'), toml);
    const result = f.run('codex', 'mcp');
    assert.equal(result.status, 1, toml);
    assert.match(result.stderr, /separately registered/);
  }
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure').status, 0);
  for (const toml of [
    '[mcp_servers.other]\ncommand = "greatping"\nargs = ["mcp_servers.greatping = 1"]\n',
    // Text that only looks like a registration, inside multi-line strings.
    'developer_instructions = ' +
      '"""' +
      '\n[mcp_servers . greatping]\ncommand = "x"\n' +
      '"""' +
      '\n',
    "notes = '''\n[mcp_servers.greatping]\n'''\nmcp_servers = { other = { command = \"greatping\" } }\n",
    `"developer_instructions" = ${TRIPLE}\n[mcp_servers.greatping]\n${TRIPLE}\n`,
    // A multi-line string inside an array.
    `notes = [\n  ${TRIPLE}\n[mcp_servers.greatping]\n${TRIPLE},\n]\n`,
    // An escaped quote does not end a multi-line basic string.
    `doc = ${TRIPLE}\nsay \\${TRIPLE} here\n[mcp_servers.greatping]\n${TRIPLE}\n`,
  ]) {
    f.write(join(f.codex, 'config.toml'), toml);
    assert.doesNotMatch(f.run('codex', 'mcp').stderr, /separately registered/, toml);
  }
});

test('hooks fail open for missing, corrupt or missing-launcher settings and disclose no private JSON', (t) => {
  const f = fixture(t);
  assert.equal(f.run('claude', 'hook').status, 0);
  assert.equal(f.run('claude', 'mcp').status, 1);
  f.write(f.settings('claude'), '{"fixture_private_value":"sensitive-example",broken');
  for (const mode of ['hook', 'check', 'mcp']) {
    const result = f.run('claude', mode);
    assert.equal(result.status, mode === 'hook' ? 0 : 1);
    assert.doesNotMatch(result.stderr + result.stdout, /sensitive-example/);
    assert.equal(result.stdout, '');
  }
  rmSync(f.settings('claude'));
  assert.equal(f.run('claude', 'configure').status, 0);
  rmSync(join(f.bin, 'node'));
  assert.equal(f.run('claude', 'hook').status, 0);
  assert.equal(f.run('claude', 'check').status, 1);
});

test('incompatible CLI versions and runtime-specific launcher paths are refused without saving', (t) => {
  const f = fixture(t);
  for (const version of [
    '0.3.3',
    '2.0.0',
    '2.0.0-rc.1',
    '0.4.0-preview',
    '0.5.3-main.0841975',
    'unexpected',
  ]) {
    const result = f.run('claude', 'configure', [], { FIXTURE_VERSION: version });
    assert.equal(result.status, 1, version);
    // A label that is not SemVer is named as such, not reported as too old.
    if (['0.5.3-main.0841975', 'unexpected'].includes(version))
      assert.match(result.stderr, /not valid SemVer 2\.0\.0/, version);
    else assert.match(result.stderr, /compatible GreatPing CLI is required/, version);
    assert.doesNotMatch(result.stderr, /0841975|unexpected/);
    assert.equal(existsSync(f.settings('claude')), false);
  }
  for (const command of [
    'v24.1.0/node',
    'v24.0.0-rc.1/bin/node',
    'greatping/0.5.4-main.g084f975/bin/greatping',
    'v25.0.0-nightly20261101a1b2c3d4e5/bin/node',
  ]) {
    const result = f.run('claude', 'configure', ['--command', join(f.root, command)]);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /survives runtime updates/, command);
  }
  assert.equal(existsSync(f.settings('claude')), false);
  // A folder that merely starts with a version is an ordinary stable path.
  const notes = join(f.root, '1.2.3-notes', 'bin');
  mkdirSync(notes, { recursive: true });
  symlinkSync(process.execPath, join(notes, 'node'));
  const stable = f.run('claude', 'configure', [
    '--command',
    join(notes, 'node'),
    '--arg',
    f.script,
  ]);
  assert.equal(stable.status, 0, stable.stderr);
});

test('a prerelease or build-labeled CLI above the minimum is configured', (t) => {
  // The 1.x line keeps the bridge contract: plugins need no update for 1.0.0.
  for (const version of [
    '0.5.4-main.g084f975',
    'v0.5.3-main.084f975',
    '0.4.0+fleet.1',
    '1.0.0-rc.1',
    '1.0.0',
  ]) {
    const f = fixture(t);
    const result = f.run('claude', 'configure', [], { FIXTURE_VERSION: version });
    assert.equal(result.status, 0, `${version}: ${result.stderr}`);
    assert.equal(f.run('claude', 'check', [], { FIXTURE_VERSION: version }).status, 0);
  }
});

test('the bridge and the CLI recognise the same versioned launcher paths', () => {
  // The CLI installs launchers the bridge must accept, so both use one pattern.
  const pattern = (file, name) => {
    const text = readFileSync(join(repo, file), 'utf8');
    const match = new RegExp(
      `function ${name}\\([^)]*\\)[^{]*\\{\\s*return (/.+?/)\\.test\\(`,
      's',
    ).exec(text);
    assert.ok(match, `${name} in ${file}`);
    return match[1];
  };
  assert.equal(
    pattern('plugins/shared/bridge.mjs', 'versioned'),
    pattern('apps/cli/src/integrations/launcher.ts', 'isVersionedPath'),
  );
});

test('the CLI types of the shared SemVer module name exactly what it exports', async () => {
  const module = await import('../plugins/shared/semver.mjs');
  const declared = [
    ...readFileSync(join(repo, 'plugins/shared/semver.d.mts'), 'utf8').matchAll(
      /^export (?:const|function) (\w+)/gm,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(declared.sort(), Object.keys(module).sort());
});

test('versions parse and compare by SemVer 2.0.0', () => {
  assert.deepEqual(parseVersion('0.5.3-main.084f975+build.007'), {
    core: ['0', '5', '3'],
    prerelease: ['main', '084f975'],
    build: 'build.007',
  });
  assert.deepEqual(parseVersion('22.20.0'), {
    core: ['22', '20', '0'],
    prerelease: [],
    build: null,
  });
  for (const version of ['0.5.4', '22.20.0']) assert.equal(isRelease(version), true, version);
  for (const version of ['0.5.4-main.g1', '0.5.4+g1', 'v0.5.4', '0.5', ''])
    assert.equal(isRelease(version), false, version);
  for (const valid of [
    '0.0.0',
    '0.5.3-0',
    '0.5.3-0a',
    '0.5.3--',
    '0.5.3-x-y.0.z',
    '0.5.3+001',
    '0.5.3-rc.1+exp.sha.5114f85',
    '99999999999999999999.0.0',
  ])
    assert.ok(parseVersion(valid), valid);
  for (const invalid of [
    '',
    'v0.5.3',
    '0.5',
    '0.5.3.1',
    '00.5.3',
    '0.05.3',
    '0.5.03',
    '0.5.3-',
    '0.5.3-01',
    '0.5.3-main.0841975',
    '0.5.3-a..b',
    '0.5.3-a.',
    '0.5.3+',
    '0.5.3+a..b',
    '0.5.3-a+b+c',
    '0.5.3-a_b',
    '0.5.3-ä',
    ' 0.5.3',
    '0.5.3 ',
    '0.5.3\n',
    '0.5.3-١',
    `0.5.3-${'a'.repeat(260)}`,
    null,
    undefined,
    503,
    ['0.5.3'],
  ])
    assert.equal(parseVersion(invalid), null, String(invalid));

  // The precedence example of semver.org §11, then core, numeric and length cases.
  const ascending = [
    '0.5.2',
    '0.5.3-0',
    '0.5.3-2',
    '0.5.3-10',
    '0.5.3-alpha',
    '0.5.3-alpha.1',
    '0.5.3-alpha.beta',
    '0.5.3-beta',
    '0.5.3-beta.2',
    '0.5.3-beta.11',
    '0.5.3-main.084f975',
    '0.5.3-main.g084f975',
    '0.5.3-rc.1',
    '0.5.3',
    '0.5.4-main.g084f975',
    '0.5.4',
    '0.5.10',
    '0.10.0',
    '1.0.0-rc.1',
    '1.0.0',
    '9007199254740993.0.0',
    '9007199254740994.0.0',
  ];
  for (let i = 0; i < ascending.length; i++)
    for (let j = 0; j < ascending.length; j++)
      assert.equal(
        compareVersions(parseVersion(ascending[i]), parseVersion(ascending[j])),
        Math.sign(i - j),
        `${ascending[i]} vs ${ascending[j]}`,
      );
  // Uppercase sorts before lowercase in ASCII; build metadata never orders.
  assert.equal(compareVersions(parseVersion('1.0.0-Z'), parseVersion('1.0.0-a')), -1);
  assert.equal(compareVersions(parseVersion('1.0.0+a'), parseVersion('1.0.0+b')), 0);
  assert.equal(compareVersions(parseVersion('1.0.0-a+1'), parseVersion('1.0.0-a+2')), 0);

  assert.equal(atLeast('0.5.3-main.084f975', '0.4.0'), true);
  assert.equal(atLeast('0.5.3-main.084f975', '0.5.2'), true);
  assert.equal(atLeast('0.5.3-main.084f975', '0.5.3'), false);
  assert.equal(atLeast('0.4.0-preview', '0.4.0'), false);
  assert.equal(atLeast('0.4.0+build', '0.4.0'), true);
  assert.equal(atLeast('22.20.0', '22.20.0'), true);
  assert.equal(atLeast('22.19.9', '22.20.0'), false);
  assert.equal(atLeast('26.0.0-nightly20261101abcdef', '22.20.0'), true);
  assert.equal(atLeast('22.20.0-pre', '22.20.0'), false);
  for (const invalid of ['v0.5.3', '0.5', '0.5.3-01', 'unexpected', '', undefined])
    assert.equal(atLeast(invalid, '0.0.0'), false, String(invalid));
  assert.equal(atLeast('0.5.3', 'unexpected'), false);

  // Node stays a stable release, as the CLI's own startup check requires.
  for (const version of ['22.20.0', '22.20.1', '24.22.0', '100.0.0'])
    assert.equal(supportedNode(version), true, version);
  for (const version of ['22.19.9', '26.0.0-nightly20261101abcdef', '24.0.0-rc.1', '24.0.0+x', ''])
    assert.equal(supportedNode(version), false, version);

  for (const version of [
    '0.4.0',
    '0.5.3-main.084f975',
    '0.5.4-main.g084f975',
    '0.99.0+x',
    '1.0.0-rc.1',
    '1.0.0',
    '1.99.99+x',
  ])
    assert.equal(compatibleCli(version), true, version);
  for (const version of [
    '0.3.9',
    '0.4.0-rc.1',
    '2.0.0-0',
    '2.0.0-rc.1',
    '2.0.0',
    '0.5.3-main.0841975',
    '',
  ])
    assert.equal(compatibleCli(version), false, version);
});

test('MCP forwards output and exit status; hook opt-out invokes no CLI', (t) => {
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure').status, 0);
  const result = f.run('codex', 'mcp', [], { input: 'protocol fixture\n', FIXTURE_EXIT: '7' });
  assert.equal(result.status, 7);
  assert.equal(result.stdout, 'fixture output');
  assert.equal(result.stderr, 'fixture diagnostic');
  assert.deepEqual(f.calls()[0].args, ['mcp']);
  rmSync(f.log);
  // Any value but 0 opts out, as for the CLI's own hooks.
  for (const value of ['1', 'yes'])
    assert.equal(f.run('codex', 'hook', [], { GREATPING_DISABLE: value }).status, 0);
  assert.deepEqual(f.calls(), []);
});

test('hook deadline kills an unresponsive CLI without failing the host', (t) => {
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure').status, 0);
  const start = Date.now();
  const result = f.run('codex', 'hook', [], { FIXTURE_HANG: '1' });
  assert.equal(result.status, 0);
  assert.ok(Date.now() - start < 10_000);
  assert.equal(result.stdout + result.stderr, '');
  assert.throws(() => process.kill(f.calls()[0].pid, 0));
});

test('terminating MCP also terminates an unresponsive child', async (t) => {
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure').status, 0);
  const bridge = spawn(process.execPath, [source, 'codex', 'mcp'], {
    env: { ...f.env, FIXTURE_HANG: '1' },
    stdio: 'pipe',
  });
  t.after(() => bridge.kill('SIGKILL'));
  for (let i = 0; i < 100 && !existsSync(f.log); i++)
    await new Promise((done) => setTimeout(done, 20));
  assert.ok(existsSync(f.log));
  const closed = once(bridge, 'close');
  bridge.kill('SIGTERM');
  await closed;
  assert.throws(() => process.kill(f.calls()[0].pid, 0));
});

test('native adapters reject a released CLI without adapter capabilities', (t) => {
  const f = fixture(t);
  for (const host of ['opencode', 'pi']) {
    const result = f.run(host, 'configure');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not include native adapters/);
    assert.equal(existsSync(f.settings(host)), false);
  }
});

test('Cursor native package uses Cursor root variables and valid nonblocking hook responses', (t) => {
  const f = fixture(t);
  const pkg = join(repo, 'plugins/cursor/greatping');
  const cursorRoot = `\${CURSOR_PLUGIN_ROOT}`;
  const metadata = JSON.parse(readFileSync(join(pkg, '.cursor-plugin/plugin.json')));
  assert.equal(metadata.name, 'greatping');
  const hooks = JSON.parse(readFileSync(join(pkg, 'hooks/hooks.json')));
  assert.equal(hooks.version, 1);
  assert.deepEqual(Object.keys(hooks.hooks), [
    'sessionStart',
    'beforeSubmitPrompt',
    'stop',
    'sessionEnd',
  ]);
  assert.equal(hooks.hooks.stop[0].async, undefined);
  assert.ok(hooks.hooks.stop[0].command.includes(cursorRoot));
  const mcp = JSON.parse(readFileSync(join(pkg, 'mcp.json'))).mcpServers.greatping;
  assert.deepEqual(mcp.args, [`${cursorRoot}/scripts/bridge.mjs`, 'cursor', 'mcp']);
  assert.equal(
    readFileSync(join(pkg, 'skills/greatping/SKILL.md'), 'utf8'),
    readFileSync(join(repo, 'skills/greatping/SKILL.md'), 'utf8'),
  );
  // An unconfigured or opted-out notification hook must still return valid
  // allow JSON to Cursor. It must never block a prompt or inject a follow-up.
  for (const overrides of [{}, { GREATPING_DISABLE: '1' }]) {
    const result = f.run('cursor', 'hook', [], overrides);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { continue: true });
    assert.equal(result.stderr, '');
  }
});

test('plugin launcher check exposes a mismatched pairing without changing preferences', (t) => {
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure').status, 0);
  const saved = readFileSync(f.settings('codex'), 'utf8');
  const result = f.run('codex', 'check', [], { FIXTURE_PAIRING_PROBLEM: 'environment_mismatch' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Saved pairing belongs to another environment/);
  assert.equal(readFileSync(f.settings('codex'), 'utf8'), saved);
});

test('the Codex hook command runs under a module-only NODE_OPTIONS as well', {
  skip: process.platform === 'win32',
}, (t) => {
  const f = fixture(t);
  assert.equal(f.run('codex', 'configure', ['--finished']).status, 0);
  const hooks = JSON.parse(
    readFileSync(join(repo, 'plugins/codex/greatping/hooks/hooks.json'), 'utf8'),
  ).hooks;
  const command = hooks.Stop[0].hooks[0].command;
  assert.doesNotMatch(command, /require\(/, 'a module has no require');
  for (const NODE_OPTIONS of ['', '--input-type=module']) {
    rmSync(f.log, { force: true });
    const result = spawnSync('/bin/sh', ['-c', command], {
      env: { ...f.env, PLUGIN_ROOT: join(repo, 'plugins/codex/greatping'), NODE_OPTIONS },
      input: '{"hook_event_name":"Stop","session_id":"module-options"}\n',
      encoding: 'utf8',
      timeout: 12_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(
      f.calls()[0]?.args,
      ['hook', 'codex', '--finished'],
      `the hook reached the CLI with NODE_OPTIONS=${NODE_OPTIONS}`,
    );
  }
});

test('a plugin configuration that cannot be saved leaves no temporary file behind', (t) => {
  const f = fixture(t);
  // The preferences path is a folder with something in it: the rename must fail.
  const blocked = f.settings('claude');
  mkdirSync(join(blocked, 'inside'), { recursive: true });
  const result = f.run('claude', 'configure');
  assert.equal(result.status, 1);
  assert.deepEqual(
    readdirSync(dirname(blocked)).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('every process the plugin runtime starts is started hidden on Windows', () => {
  const calls = (text) => {
    const found = [];
    for (const match of text.matchAll(/\b(?:spawn|spawnSync)\(/g)) {
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        if (text[end] === ')' && --depth === 0) break;
      }
      found.push(text.slice(match.index, end + 1));
    }
    return found;
  };
  for (const file of ['plugins/shared/bridge.mjs', 'plugins/shared/native.mjs']) {
    const text = readFileSync(join(repo, file), 'utf8');
    const found = calls(text.replace(/^import .*$/gm, ''));
    assert.ok(found.length >= 4, `${file}: found ${found.length} calls`);
    for (const call of found) {
      // `options(value)` is the one place native.mjs sets them for its deliveries.
      const hidden =
        call.includes('windowsHide: true') ||
        (call.includes('options(value)') &&
          /const options = \(value\) => \(\{[^}]*windowsHide: true/s.test(text));
      assert.ok(hidden, `${file}: ${call.split('\n')[0]}`);
    }
  }
});
