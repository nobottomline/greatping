import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deepseekHarness } from '../src/integrations/hosts/deepseek-harness.ts';
import { kilo } from '../src/integrations/hosts/kilo.ts';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));

for (const profile of [kilo, deepseekHarness]) {
  test(`${profile.name} maps only supported native kinds and does not gate errors on finished`, () => {
    const event = (hook_event_name, extra = {}, finished = false) =>
      profile.steps({ session_id: 'fixture', hook_event_name, ...extra }, { finished });
    assert.deepEqual(event('Started'), [{ op: 'resolve-session' }]);
    assert.deepEqual(event('Finished'), [{ op: 'resolve-session' }]);
    assert.equal(event('Finished', {}, true)[1].reason, 'finished');
    assert.deepEqual(event('SessionEnd'), [{ op: 'resolve-session' }]);
    assert.deepEqual(
      event('Error').map(({ op, reason }) => [op, reason]),
      [
        ['resolve-session', undefined],
        ['notify', 'error'],
      ],
    );
    assert.deepEqual(event('PromptOpen', { correlation: 'p', reason: 'permission' }), [
      { op: 'notify', correlation: 'p', reason: 'permission' },
    ]);
    assert.deepEqual(event('PromptClose', { correlation: 'p' }), [
      { op: 'resolve', correlation: 'p' },
    ]);
    assert.deepEqual(event('PromptOpen', { correlation: 'p', reason: 'input' }), []);
    assert.equal(
      event('PromptOpen', { correlation: 'p', reason: 'question' }).length,
      profile === kilo ? 1 : 0,
    );
  });

  test(`${profile.name} native setup guards the version, preserves settings and checks fingerprints`, {
    skip: process.platform === 'win32',
  }, (t) => {
    const temp = mkdtempSync(join(tmpdir(), "greatping native profiles '"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const config = join(temp, 'config');
    const gp = join(config, 'greatping');
    const bin = join(temp, 'bin');
    const env = {
      HOME: temp,
      USERPROFILE: temp,
      XDG_CONFIG_HOME: config,
      PATH: bin,
      NO_COLOR: '1',
      CI: '1',
    };
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, 'node'));
    const name = profile.command;
    const npm = profile.native.npm;
    const npmRoot = join(temp, 'node_modules', '@deepseek-ai', 'dsh');
    const launcher = npm ? join(npmRoot, npm.entry) : join(temp, 'kilo.mjs');
    mkdirSync(dirname(launcher), { recursive: true });
    if (npm)
      writeFileSync(
        join(npmRoot, 'package.json'),
        JSON.stringify({
          name: npm.name,
          version: '0.2.3-alpha.3',
          bin: { dsh: npm.entry },
        }),
      );
    symlinkSync(launcher, join(bin, name));
    const version = profile === kilo ? '7.8.40' : '0.2.3-alpha.3';
    // Kilo takes later 7.x releases; the DeepSeek preview only its exact one.
    const unsupported = profile === kilo ? '7.8.39' : '0.2.2-rc.5';
    const setVersion = (value) =>
      writeFileSync(launcher, `console.log(${JSON.stringify(value)});\n`, { mode: 0o755 });
    const alias = profile.aliases[0] ?? profile.id;
    const exec = (...args) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        env,
        cwd: temp,
        encoding: 'utf8',
        timeout: 12000,
      });
      return { ...result, text: result.stderr + result.stdout };
    };
    const native = join(gp, 'adapters', profile.id);
    const entry =
      profile === kilo
        ? join(config, 'kilo', 'plugins', 'greatping.js')
        : join(native, 'cordis.patch.yml');
    const foreign =
      profile === kilo
        ? join(config, 'kilo', 'kilo.jsonc')
        : join(temp, '.dsh', 'profiles', 'web', 'cordis.patch.yml');
    const original = 'foreign settings remain byte for byte\n';
    mkdirSync(dirname(foreign), { recursive: true });
    writeFileSync(foreign, original);

    setVersion(unsupported);
    assert.match(
      exec('setup', alias, '--yes').text,
      profile === kilo ? /requires .* or a later 7\.x release/ : /requires .* exactly/,
    );
    assert.match(
      exec('doctor').text,
      profile === kilo ? /requires .* or a later 7\.x release/ : /requires .* exactly/,
    );
    assert.equal(existsSync(entry), false);
    setVersion(version);
    const ownershipPath = join(gp, 'installation.json');
    mkdirSync(gp, { recursive: true });
    writeFileSync(ownershipPath, '{invalid journal');
    assert.notEqual(exec('setup', alias, '--yes').status, 0);
    assert(!existsSync(native));
    rmSync(ownershipPath);
    if (profile.native.optIn) {
      exec('setup', 'all', '--yes');
      assert.equal(existsSync(native), false);
    }
    const result = exec('setup', alias, '--yes');
    assert.equal(result.status, 0, result.text);
    const installed = readFileSync(entry, 'utf8');
    assert(installed.includes(pathToFileURL(join(native, 'index.js')).href));
    const preferencesPath = join(gp, 'plugins', `${profile.id}.json`);
    const preferences = readFileSync(preferencesPath, 'utf8');
    assert.equal(JSON.parse(preferences).finished, true);
    assert.equal(exec('setup', profile.id, '--yes').status, 0);
    assert.equal(readFileSync(entry, 'utf8'), installed);
    assert.equal(readFileSync(preferencesPath, 'utf8'), preferences);
    const doctor = exec('doctor').text;
    assert(doctor.includes(`${version} (qualified)`));
    assert.match(
      doctor,
      /Adapter events.*Started, Finished, Error, PromptOpen, PromptClose, SessionEnd/,
    );
    if (profile.native.optIn) {
      assert.match(result.text, /dsh web --patch/);
      assert.match(doctor, /dsh web --patch/);
    }
    writeFileSync(entry, '# user-modified entry\n');
    assert.notEqual(exec('setup', alias, '--yes').status, 0);
    assert.notEqual(exec('setup', alias, '--remove', '--yes').status, 0);
    assert.equal(readFileSync(entry, 'utf8'), '# user-modified entry\n');
    assert(existsSync(native));
    writeFileSync(entry, installed);
    const ownership = readFileSync(ownershipPath, 'utf8');
    writeFileSync(ownershipPath, '{invalid journal');
    assert.notEqual(exec('setup', alias, '--remove', '--yes').status, 0);
    assert(existsSync(entry));
    writeFileSync(ownershipPath, ownership);
    const unmanaged = join(temp, '.agents', 'skills', 'greatping', 'SKILL.md');
    const canonical = readFileSync(new URL('../../../skills/greatping/SKILL.md', import.meta.url));
    if (profile.native.optIn) {
      mkdirSync(dirname(unmanaged), { recursive: true });
      writeFileSync(unmanaged, canonical);
    }
    // The adapter's runtime caches what its CLI can do beside the preferences.
    const capabilities = join(dirname(preferencesPath), `${profile.id}.capabilities.json`);
    writeFileSync(capabilities, '{"key":"[]","batch":true}');
    assert.equal(exec('setup', alias, '--remove', '--yes').status, 0);
    assert.equal(existsSync(entry), false);
    assert.equal(existsSync(native), false);
    assert.equal(existsSync(join(gp, 'adapters')), false, 'the emptied adapters folder goes too');
    assert.equal(existsSync(capabilities), false, 'the capability cache goes with the adapter');
    assert.equal(readFileSync(preferencesPath, 'utf8'), preferences);
    assert.equal(readFileSync(foreign, 'utf8'), original);
    if (profile.native.optIn) assert.deepEqual(readFileSync(unmanaged), canonical);
    if (profile === kilo) {
      // Qwen can point QWEN_HOME at the same folder and register as another
      // installer. Removing Kilo must not remove Qwen's copy.
      assert.equal(exec('setup', alias, '--yes').status, 0);
      const journal = JSON.parse(readFileSync(ownershipPath, 'utf8'));
      const shared = journal.assets.find((entry) => entry.kind === 'skill');
      shared.hosts = ['kilo', 'qwen'];
      shared.host = 'qwen';
      writeFileSync(ownershipPath, JSON.stringify(journal));
      env.QWEN_HOME = join(temp, '.kilo');
      assert.equal(exec('setup', alias, '--remove', '--yes').status, 0);
      assert.deepEqual(readFileSync(join(shared.path, 'SKILL.md')), canonical);
      const kept = JSON.parse(readFileSync(ownershipPath, 'utf8')).assets;
      assert.equal(kept.find((entry) => entry.kind === 'skill')?.host, 'qwen');
    }
  });
}
