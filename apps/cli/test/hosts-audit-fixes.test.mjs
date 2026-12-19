import './fixtures/isolated-hosts.mjs';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { windowsShellCommand } from '../../../plugins/shared/windows-command.mjs';
import { writePlugin } from '../src/integrations/antigravity.ts';
import { coversHost } from '../src/integrations/coverage-check.ts';
import { findHostCommand } from '../src/integrations/detection.ts';
import {
  eachCommandCandidate,
  findAllOnPath,
  WINDOWS_ABSOLUTE,
} from '../src/integrations/executables.ts';
import {
  HOSTS,
  inspectHooks,
  installHooks,
  uninstallHooks,
} from '../src/integrations/host-hooks.ts';
import { PROFILES } from '../src/integrations/hosts/index.ts';
import { ConcurrentChange, snapshot, writeText } from '../src/integrations/json-file.ts';
import { JsoncText } from '../src/integrations/jsonc-edit.ts';
import { unsafeLauncher, windowsFailOpen } from '../src/integrations/launcher.ts';
import { fingerprint, ownedAssets, recordAsset } from '../src/integrations/ownership.ts';

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'greatping-hosts-audit-'));
  const keys = [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'GEMINI_CLI_HOME',
    'COPILOT_HOME',
    'JUNIE_HOME',
    'KIMI_SHARE_DIR',
    'QODER_CONFIG_DIR',
    'QODERCN_CONFIG_DIR',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const config = join(home, 'config');
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
  });
  for (const key of keys.slice(7)) delete process.env[key];
  try {
    return await fn(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

/** Builds the pre-fix Windows encoded command using legacyLiteral (ASCII ' only, not U+2019). */
function legacyLiteralWindowsCommand(parts) {
  const argument = (value) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1')}"`;
  const legacyLiteral = (value) => `'${value.replace(/'/g, "''")}'`;
  const metadata = Buffer.from(JSON.stringify(parts)).toString('base64');
  const script = [
    `# greatping-argv:${metadata}`,
    "$ErrorActionPreference = 'Stop'",
    '$s = New-Object System.Diagnostics.ProcessStartInfo',
    '$s.UseShellExecute = $false',
    `$s.FileName = ${legacyLiteral(parts[0])}`,
    `$s.Arguments = ${legacyLiteral(parts.slice(1).map(argument).join(' '))}`,
    '$p = [System.Diagnostics.Process]::Start($s)',
    '$p.WaitForExit()',
    'exit $p.ExitCode',
  ].join('\n');
  const body = Buffer.from(script, 'utf16le').toString('base64');
  return `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${body}`;
}

function barePowershellCommand(parts) {
  const current = windowsShellCommand(parts);
  return `powershell.exe${current.slice(current.indexOf(' -NoLogo '))}`;
}

function makeFakeLauncher(home, subdir = 'bin') {
  const dir = join(home, subdir);
  mkdirSync(dir, { recursive: true });
  const node = join(dir, 'node');
  const script = join(dir, 'cli.mjs');
  writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(node, 0o755);
  writeFileSync(script, 'export {};\n', { mode: 0o600 });
  return { command: node, args: [script] };
}

function makeFakeWindowsLauncher(home, subdir = 'O\u2019Brien') {
  const psDir = join(home, 'C:', 'Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  mkdirSync(psDir, { recursive: true });
  const ps = join(psDir, 'powershell.exe');
  writeFileSync(ps, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(ps, 0o755);

  const dir = join(home, 'C:', subdir);
  mkdirSync(dir, { recursive: true });
  const node = join(dir, 'node.exe');
  const script = join(dir, 'cli.mjs');
  writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(node, 0o755);
  writeFileSync(script, 'export {};\n', { mode: 0o600 });
  process.env.PATH = home;
  return { command: `C:/${subdir}/node.exe`, args: [`C:/${subdir}/cli.mjs`] };
}

function withCwd(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

test('#3 (P1): default Windows host flags legacyLiteral as outdated instead of ok', async () => {
  await withHome((home) => {
    const launcher = makeFakeWindowsLauncher(home);
    const host = HOSTS.codex;
    withCwd(home, () =>
      withPlatform('win32', () => {
        installHooks(host, launcher, true);
        const settingsPath = host.settingsPath();
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        const legacy = legacyLiteralWindowsCommand([
          launcher.command,
          ...launcher.args,
          'hook',
          'codex',
          '--finished',
        ]);
        for (const groups of Object.values(settings.hooks)) {
          for (const group of groups) {
            for (const handler of group.hooks) handler.command = legacy;
          }
        }
        writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

        const state = inspectHooks(host);
        assert.equal(state.status, 'outdated');
        assert.equal(state.problem, 'written by an older GreatPing');

        installHooks(host, launcher, true);
        assert.equal(inspectHooks(host).status, 'ok');
      }),
    );
  });
});

test('#3 (P1): wrapped Windows hosts recognize and flag legacyLiteral and bare powershell.exe', async () => {
  await withHome((home) => {
    const launcher = makeFakeWindowsLauncher(home);
    withCwd(home, () =>
      withPlatform('win32', () => {
        // 1. silentShell (Devin)
        {
          const host = HOSTS.devin;
          installHooks(host, launcher, false);
          const path = host.settingsPath();
          for (const make of [legacyLiteralWindowsCommand, barePowershellCommand]) {
            const settings = JSON.parse(readFileSync(path, 'utf8'));
            const inner = make([launcher.command, ...launcher.args, 'hook', 'devin']);
            const wrapped = `${inner} >NUL 2>&1 & exit /b 0`;
            for (const groups of Object.values(settings.hooks)) {
              for (const group of groups) {
                for (const handler of group.hooks) handler.command = wrapped;
              }
            }
            writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
            const state = inspectHooks(host);
            assert.equal(state.status, 'outdated');
            assert.equal(
              state.problem,
              make === barePowershellCommand
                ? 'starts PowerShell without its full path'
                : 'written by an older GreatPing',
            );
          }
          assert.equal(uninstallHooks(host), true);
          assert.equal(inspectHooks(host).status, 'off');
        }

        // 2. Gemini CLI
        {
          const host = HOSTS.gemini;
          installHooks(host, launcher, false);
          const path = host.settingsPath();
          for (const make of [legacyLiteralWindowsCommand, barePowershellCommand]) {
            const settings = JSON.parse(readFileSync(path, 'utf8'));
            const inner = make([launcher.command, ...launcher.args, 'hook', 'gemini']);
            const wrapped = windowsFailOpen(inner);
            for (const groups of Object.values(settings.hooks)) {
              for (const group of groups) {
                for (const handler of group.hooks) handler.command = wrapped;
              }
            }
            writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
            const state = inspectHooks(host);
            assert.equal(state.status, 'outdated');
            assert.equal(state.problem, 'written by an older GreatPing');
          }
          assert.equal(uninstallHooks(host), true);
          assert.equal(inspectHooks(host).status, 'off');
        }

        // 3. Copilot CLI (ownedFile)
        {
          const host = HOSTS.copilot;
          installHooks(host, launcher, false);
          const path = host.settingsPath();
          for (const make of [legacyLiteralWindowsCommand, barePowershellCommand]) {
            const settings = JSON.parse(readFileSync(path, 'utf8'));
            for (const [event, handlers] of Object.entries(settings.hooks)) {
              const inner = make([
                launcher.command,
                ...launcher.args,
                'hook',
                'copilot',
                '--event',
                event,
              ]);
              for (const handler of handlers) handler.powershell = `& ${inner}`;
            }
            const updated = `${JSON.stringify(settings, null, 2)}\n`;
            writeFileSync(path, updated);
            recordAsset({
              kind: 'hooks',
              path,
              host: 'copilot',
              launcher,
              fingerprint: fingerprint(path),
            });
            const state = inspectHooks(host);
            assert.equal(state.status, 'outdated');
            assert.equal(state.problem, 'written by an older GreatPing');
          }
          assert.equal(uninstallHooks(host), true);
          assert.equal(inspectHooks(host).status, 'off');
        }

        // 4. TOML host (Kimi Code)
        {
          const prof = HOSTS['kimi-code'];
          const host = {
            ...prof,
            toml: { ...prof.toml, versionProblem: undefined, validateEdit: undefined },
          };
          installHooks(host, launcher, false);
          const path = host.settingsPath();
          for (const make of [legacyLiteralWindowsCommand, barePowershellCommand]) {
            const inner = make([launcher.command, ...launcher.args, 'hook', 'kimi-code']);
            const wrapped = `${inner} >NUL 2>&1 & exit /b 0`;
            const text = readFileSync(path, 'utf8').replace(
              /^command = ".*"$/gm,
              `command = ${JSON.stringify(wrapped)}`,
            );
            writeFileSync(path, text);
            const state = inspectHooks(host);
            assert.equal(state.status, 'outdated');
            assert.equal(state.problem, 'written by an older GreatPing');
          }
          assert.equal(uninstallHooks(host), true);
          assert.equal(inspectHooks(host).status, 'off');
        }
      }),
    );
  });
});

test('#3 (P1): guarded Junie PermissionRequest flags bare powershell.exe and legacyLiteral', async () => {
  await withHome((home) => {
    const launcher = makeFakeWindowsLauncher(home);
    const host = HOSTS.junie;
    withCwd(home, () =>
      withPlatform('win32', () => {
        installHooks(host, launcher, false);
        const path = host.settingsPath();

        // Bare powershell.exe on guarded PermissionRequest
        {
          const settings = JSON.parse(readFileSync(path, 'utf8'));
          const inner = barePowershellCommand([
            launcher.command,
            ...launcher.args,
            'hook',
            'junie',
            '--event',
            'PermissionRequest',
          ]);
          settings.hooks.PermissionRequest[0].hooks[0].command = `${inner} >NUL 2>&1 & exit /b 1`;
          writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
          const state = inspectHooks(host);
          assert.equal(state.status, 'outdated');
          assert.equal(state.problem, 'starts PowerShell without its full path');
        }

        // legacyLiteral on guarded PermissionRequest
        {
          const settings = JSON.parse(readFileSync(path, 'utf8'));
          const inner = legacyLiteralWindowsCommand([
            launcher.command,
            ...launcher.args,
            'hook',
            'junie',
            '--event',
            'PermissionRequest',
          ]);
          settings.hooks.PermissionRequest[0].hooks[0].command = `${inner} >NUL 2>&1 & exit /b 1`;
          writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
          const state = inspectHooks(host);
          assert.equal(state.status, 'outdated');
          assert.equal(state.problem, 'written by an older GreatPing');
        }
      }),
    );
  });
});

test('#4 (P1): coversHost returns false when evicted-cache hooks are broken', async () => {
  await withHome((home) => {
    const cacheDir = join(home, '_npx', 'deadbeef1234', 'node_modules', 'greatping', 'dist');
    mkdirSync(cacheDir, { recursive: true });
    const node = join(home, 'node');
    const script = join(cacheDir, 'cli.mjs');
    writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(node, 0o755);
    writeFileSync(script, 'export {};\n', { mode: 0o600 });

    installHooks(HOSTS.devin, { command: node, args: [script] }, false);
    const asking = { hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'exec' };

    // Live cache: outdated with tie -> still runnable -> covered.
    const live = inspectHooks(HOSTS.devin);
    assert.equal(live.status, 'outdated');
    assert.equal(live.tie?.kind, 'cache');
    assert.equal(coversHost('devin', asking), true);

    // Evicted cache: broken with tie -> must NOT be treated as covered.
    rmSync(script);
    const broken = inspectHooks(HOSTS.devin);
    assert.equal(broken.status, 'broken');
    assert.equal(broken.tie?.kind, 'cache');
    assert.equal(coversHost('devin', asking), false);
  });
});

test('#5 (P1): readHooks inspects all own handlers per event and flags duplicates/unguarded/async', async () => {
  await withHome((home) => {
    const launcher = makeFakeLauncher(home);

    // Junie: [guardedGroup, unguardedGroup] in PermissionRequest
    {
      const host = HOSTS.junie;
      installHooks(host, launcher, false);
      assert.equal(inspectHooks(host).status, 'ok');
      const path = host.settingsPath();
      const settings = JSON.parse(readFileSync(path, 'utf8'));
      const guarded = settings.hooks.PermissionRequest[0];
      const unguardedCommand = guarded.hooks[0].command.replace(/ >\/dev\/null 2>&1; exit 1$/, '');
      settings.hooks.PermissionRequest.push({
        matcher: '.*',
        hooks: [{ ...guarded.hooks[0], command: unguardedCommand }],
      });
      writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
      const state = inspectHooks(host);
      assert.equal(state.status, 'outdated');
      assert.equal(state.problem, 'installed by an older GreatPing');

      installHooks(host, launcher, false);
      assert.equal(inspectHooks(host).status, 'ok');
    }

    // Claude: [syncGroup, oldAsyncGroup] in Stop
    {
      const host = HOSTS.claude;
      installHooks(host, launcher, false);
      assert.equal(inspectHooks(host).status, 'ok');
      const path = host.settingsPath();
      const settings = JSON.parse(readFileSync(path, 'utf8'));
      const syncGroup = settings.hooks.Stop[0];
      settings.hooks.Stop.push({
        hooks: [{ ...syncGroup.hooks[0], async: true }],
      });
      writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
      const state = inspectHooks(host);
      assert.equal(state.status, 'outdated');
      assert.equal(state.problem, 'installed by an older GreatPing');

      installHooks(host, launcher, false);
      assert.equal(inspectHooks(host).status, 'ok');
    }
  });
});

test('#18 (P2): writeText checks unchanged before backup, uses wx, and hashes original directly', async () => {
  await withHome((home) => {
    const file = join(home, 'settings.json');
    writeFileSync(file, '{"a":1}\n');
    const stale = snapshot(file);
    writeFileSync(file, '{"a":2}\n');

    // Stale snapshot must fail without creating or recording a backup.
    assert.throws(
      () => writeText(file, '{"a":3}\n', { expected: stale }),
      (err) => err instanceof ConcurrentChange,
    );
    const backup = `${file}.greatping-backup`;
    assert.equal(existsSync(backup), false);
    assert.equal(
      ownedAssets().some((asset) => asset.kind === 'backup' && asset.path === backup),
      false,
    );

    // Fresh snapshot creates backup and records matching fingerprint.
    const fresh = snapshot(file);
    writeText(file, '{"a":3}\n', { expected: fresh });
    assert.equal(readFileSync(backup, 'utf8'), '{"a":2}\n');
    const recorded = ownedAssets().find(
      (asset) => asset.kind === 'backup' && asset.path === backup,
    );
    assert.ok(recorded);
    assert.equal(recorded.fingerprint, fingerprint(backup));

    // Subsequent write must NOT overwrite existing backup (wx ignores EEXIST).
    writeText(file, '{"a":4}\n', { expected: snapshot(file) });
    assert.equal(readFileSync(backup, 'utf8'), '{"a":2}\n');
  });
});

test('#18 (P2): writePlugin and installOwnedFile roll back first-install journal record on write failure', async () => {
  await withHome((home) => {
    const launcher = makeFakeLauncher(home);

    // Antigravity first-install failure: read-only plugins dir causes renameSync to fail.
    const pluginPath = HOSTS.antigravity.settingsPath();
    const pluginsDir = dirname(pluginPath);
    const configDir = dirname(pluginsDir);
    mkdirSync(pluginsDir, { recursive: true });
    chmodSync(pluginsDir, 0o500);
    try {
      assert.throws(() => writePlugin(pluginPath, { greatping: {} }, launcher));
      assert.equal(
        ownedAssets().some((asset) => asset.kind === 'hooks' && asset.path === pluginPath),
        false,
      );
      // No leftover staged temp dirs
      assert.deepEqual(
        readdirSync(configDir).filter((name) => name.startsWith('.greatping-plugin.')),
        [],
      );
    } finally {
      chmodSync(pluginsDir, 0o700);
    }

    // Copilot (ownedFile) first-install failure: read-only hooks dir causes staging/link to fail.
    const copilotPath = HOSTS.copilot.settingsPath();
    const hooksDir = dirname(copilotPath);
    mkdirSync(hooksDir, { recursive: true });
    chmodSync(hooksDir, 0o500);
    try {
      assert.throws(() => installHooks(HOSTS.copilot, launcher, false));
      assert.equal(
        ownedAssets().some((asset) => asset.kind === 'hooks' && asset.path === copilotPath),
        false,
      );
    } finally {
      chmodSync(hooksDir, 0o700);
    }
  });
});

test('#19 (P2): Windows PATHEXT skips empty entries and rejects drive-relative paths', async () => {
  assert.equal(WINDOWS_ABSOLUTE.test('C:\\Windows\\System32'), true);
  assert.equal(WINDOWS_ABSOLUTE.test('C:/Users/dev/bin'), true);
  assert.equal(WINDOWS_ABSOLUTE.test('\\\\server\\share\\bin'), true);
  assert.equal(WINDOWS_ABSOLUTE.test('\\tools\\bin'), false);
  assert.equal(WINDOWS_ABSOLUTE.test('/tools/bin'), false);
  assert.equal(WINDOWS_ABSOLUTE.test('C:tools\\bin'), false);

  await withHome((home) => {
    const cwd = process.cwd();
    const winBin = join(home, 'C:', 'bin');
    mkdirSync(winBin, { recursive: true });
    // Extensionless POSIX npm shim + real .CMD wrapper
    writeFileSync(join(winBin, 'mytool'), '#!/bin/sh\n');
    writeFileSync(join(winBin, 'mytool.CMD'), '@echo off\r\n');

    process.chdir(home);
    try {
      withPlatform('win32', () => {
        process.env.PATHEXT = '.EXE;.CMD;';
        // Trailing ';' must NOT match extensionless POSIX shim; drive-relative dirs skipped.
        assert.deepEqual(findAllOnPath('mytool', `\\tools\\bin;/usr/bin;C:/bin`), [
          join('C:', 'bin', 'mytool.CMD'),
        ]);
        process.env.PATHEXT = ';;;';
        assert.deepEqual(findAllOnPath('mytool', 'C:/bin'), []);

        // unsafeLauncher rejects drive-relative Windows executable paths.
        assert.match(
          unsafeLauncher('cmd', '\\tools\\greatping.exe') ?? '',
          /relative to the project/,
        );
        assert.match(
          unsafeLauncher('cmd', '/tools/greatping.exe') ?? '',
          /relative to the project/,
        );
        assert.equal(unsafeLauncher('cmd', 'C:\\tools\\greatping.exe'), null);
        assert.equal(unsafeLauncher('cmd', '\\\\server\\share\\greatping.exe'), null);
      });
    } finally {
      process.chdir(cwd);
    }
  });
});

test('#21 (P3): uninstallHooks refuses dangling symlink at ownedFile without forgetting ownership', async () => {
  await withHome((home) => {
    const launcher = makeFakeLauncher(home);
    const host = HOSTS.copilot;
    installHooks(host, launcher, false);
    const path = host.settingsPath();
    rmSync(path);
    symlinkSync(join(home, 'does-not-exist.json'), path);

    assert.throws(() => uninstallHooks(host), /was changed after GreatPing wrote it/);
    assert.equal(
      ownedAssets().some((asset) => asset.kind === 'hooks' && asset.path === path),
      true,
    );
  });
});

test('#28 (P3): devin profile defines movedSkillDir beside recorded hooks and mcp files', () => {
  assert.equal(
    PROFILES.devin.movedSkillDir?.('hooks', '/custom/devin/config.json'),
    join('/custom/devin', 'skills', 'greatping'),
  );
  assert.equal(
    PROFILES.devin.movedSkillDir?.('mcp', '/custom/devin/mcp_config.json'),
    join('/custom/devin', 'skills', 'greatping'),
  );
});

test('#34 (PERF): JsoncText AST cache stays accurate across reads, edits, failures, and direct text mutation', () => {
  const source = `{
  // user comment
  "keep": 1,
  "items": [
    "a", // trailing comment
  ],
}
`;
  const doc = new JsoncText(source, '/tmp/settings.json');
  assert.equal(doc.get(['keep']), 1);
  assert.deepEqual(doc.get(['items']), ['a']);
  assert.equal(doc.bare(['items']), false);

  doc.set(['hooks', 'Stop'], [{ hooks: [{ type: 'command', command: 'greatping hook codex' }] }]);
  assert.deepEqual(JSON.parse(JSON.stringify(doc.get(['hooks', 'Stop']))), [
    { hooks: [{ type: 'command', command: 'greatping hook codex' }] },
  ]);

  doc.push(['items'], 'b');
  assert.deepEqual(doc.get(['items']), ['a', 'b']);

  doc.remove(['items', 0]);
  assert.deepEqual(doc.get(['items']), ['b']);
  doc.remove(['items', 0]);
  assert.deepEqual(doc.get(['items']), []);
  assert.equal(doc.bare(['items']), true);

  // Failed edit leaves document and cache consistent.
  assert.throws(() => doc.push(['keep'], 'nope'));
  assert.equal(doc.get(['keep']), 1);

  // Direct mutation of public `.text` invalidates cache.
  doc.text = '{"keep": 99}\n';
  assert.equal(doc.get(['keep']), 99);
  assert.equal(doc.get(['items']), undefined);
});

test('#34 (PERF): eachCommandCandidate short-circuits lazily and findHostCommand updates when journal changes', async () => {
  await withHome((home) => {
    const bin1 = join(home, 'bin1');
    const bin2 = join(home, 'bin2');
    mkdirSync(bin1, { recursive: true });
    mkdirSync(bin2, { recursive: true });
    const first = join(bin1, 'qodercli');
    const second = join(bin2, 'qodercn');
    writeFileSync(first, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(first, 0o755);
    writeFileSync(second, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(second, 0o755);
    process.env.PATH = `${bin1}:${bin2}`;

    const gen = eachCommandCandidate(['qodercli', 'qodercn']);
    assert.equal(gen.next().value, first);
    // Repeated findHostCommand calls work and reflect journal updates.
    assert.equal(findHostCommand('qoder'), first);
    recordAsset({ kind: 'adapter', path: bin1, host: 'qoder' });
    assert.equal(findHostCommand('qoder'), second);
  });
});
