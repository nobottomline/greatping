// Real GreatPing CLI, with only fetch and idle presence replaced. The PATH
// shim keeps recording active even when a host strips NODE_OPTIONS.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const cli = fileURLToPath(new URL('../apps/cli/dist/index.js', import.meta.url));
export const readRecords = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

export function recordingLauncher(temporary, config, env, commands) {
  const bin = join(temporary, 'bin');
  const hooks = join(temporary, 'hooks.ndjson');
  const transport = join(temporary, 'transport.ndjson');
  mkdirSync(bin);
  for (const [command, source] of Object.entries(commands)) symlinkSync(source, join(bin, command));
  const preload = new URL('../apps/cli/test/fixtures/hook-fetch.mjs', import.meta.url).href;
  const wrapper = join(temporary, 'cli-fixture.mjs');
  writeFileSync(
    wrapper,
    `import {spawn} from 'node:child_process';
import {appendFileSync} from 'node:fs';
const [cli, ...args] = process.argv.slice(2);
const isHook = args[0] === 'hook';
let input;
if (isHook) {
  const data = [];
  for await (const chunk of process.stdin) data.push(chunk);
  input = Buffer.concat(data);
  for (const line of input.toString().trim().split('\\n').filter(Boolean))
    appendFileSync(${JSON.stringify(hooks)}, JSON.stringify({args, event: JSON.parse(line)}) + '\\n');
} else if (args[0] === 'adapter-capabilities') {
  appendFileSync(${JSON.stringify(hooks)}, JSON.stringify({probe: true}) + '\\n');
}
const child = spawn(process.execPath, ['--import', ${JSON.stringify(preload)}, cli, ...args], {
  stdio: [isHook ? 'pipe' : 'inherit', 'inherit', 'inherit'],
});
if (isHook) child.stdin.end(input);
child.on('exit', (code) => { process.exitCode = code ?? 1; });\n`,
  );
  writeFileSync(
    join(bin, 'node'),
    `#!/bin/sh
if [ "$1" = ${quote(cli)} ]; then
  exec ${quote(process.execPath)} ${quote(wrapper)} "$@"
fi
exec ${quote(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );
  Object.assign(env, {
    PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
    GREATPING_TEST_SERVICE: 'https://api.greatping.com',
    GREATPING_TEST_RECORD: transport,
    GREATPING_TEST_REPORT: '1',
    GREATPING_TEST_PRESENCE: 'away',
    GREATPING_TEST_HOSTS_READY: '1',
  });
  return {
    command: join(bin, 'node'),
    hooks: () => readRecords(hooks),
    calls: () => readRecords(transport),
    pair() {
      const dir = join(config, 'greatping');
      mkdirSync(join(dir, 'hook-state'), { recursive: true });
      writeFileSync(join(dir, 'hook-state', 'report.seen'), '');
      writeFileSync(
        join(dir, 'config.json'),
        JSON.stringify({
          apiUrl: env.GREATPING_TEST_SERVICE,
          machineId: 'test-machine',
          machineToken: 'test-token',
          hostReadiness: { headerSeen: true, ready: true },
        }),
      );
    },
  };
}
