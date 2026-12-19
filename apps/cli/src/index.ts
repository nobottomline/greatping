import process from 'node:process';
import { hookFallbackExit } from './observer-exit';
import { MIN_NODE_VERSION, supportsNodeVersion, VERSION } from './version';

const args = process.argv.slice(2);
const [command] = args;
const own = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
const wantsHelp = own.includes('--help') || own.includes('-h');

/**
 * The exit code of a hook that could not run at all (a Node.js too old for
 * the CLI, an installation that does not load): the agent's own no-decision
 * code where it has one, and nothing written anywhere.
 */
async function hookUnavailable(): Promise<number> {
  const syncFallback = hookFallbackExit(args.slice(1));
  try {
    const { hookExitCode } = await import('./fast-commands');
    const code = await hookExitCode(args.slice(1));
    return code || syncFallback;
  } catch {
    return syncFallback;
  }
}

// Check before loading dependencies that may use Node APIs this runtime lacks.
if (!supportsNodeVersion(process.versions.node)) {
  if (command === 'hook') {
    // A hook never fails or speaks to its host, whatever runs it.
    process.exitCode = await hookUnavailable();
  } else {
    process.stderr.write(
      `GreatPing requires Node.js ${MIN_NODE_VERSION} or later (found ${process.versions.node}). Install a current LTS release from nodejs.org and try again.\n`,
    );
    process.exitCode = 1;
  }
} else if (
  (command === '-v' || command === '--version') &&
  args.length === 1 &&
  !process.stdout.isTTY
) {
  // Scripts and launchers ask for it piped. In a terminal the full command
  // runs: it may show the notice of a newer release after the version.
  process.stdout.write(`${VERSION}\n`);
} else if (command === 'hook' && !wantsHelp) {
  // The commands below run on every agent event or start: each loads only
  // what it needs instead of the whole command table.
  try {
    const { hookCommand } = await import('./fast-commands');
    process.exitCode = await hookCommand(args.slice(1));
  } catch {
    process.exitCode = await hookUnavailable();
  }
} else if (command === 'runtime-health' && !wantsHelp) {
  const { runtimeHealthCommand } = await import('./fast-commands');
  process.exitCode = await runtimeHealthCommand();
} else if (command === 'adapter-capabilities' && !wantsHelp) {
  const { adapterCapabilitiesCommand } = await import('./fast-commands');
  process.exitCode = await adapterCapabilitiesCommand();
} else if (command === 'mcp' && !wantsHelp) {
  try {
    const { mcpCommand } = await import('./fast-commands');
    process.exitCode = await mcpCommand();
  } catch (error) {
    process.stderr.write(
      `greatping mcp could not start: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
} else {
  await import('./cli');
}
