import process from 'node:process';
import { parseArgs } from 'node:util';
import { PROTOCOL_VERSION } from '@greatping/protocol/constants';
import { ApiError } from './api';
import { PROJECT_ACTIONS } from './commands/project-actions';
import { UsageError } from './commands/usage';
import { hasSavedPairing } from './config';
import {
  adapterCapabilitiesCommand,
  HOOK_OPTIONS,
  hookCommand,
  mcpCommand,
  runtimeHealthCommand,
} from './fast-commands';
import { CommandInterrupted } from './progress';
import { color, command, muted, print, ui } from './ui';
import { prepareUpdateNotice } from './updates';
import { VERSION } from './version';

type Options = Record<string, { type: 'string' | 'boolean'; short?: string }>;

interface Command {
  usage: string;
  summary: string;
  details?: string[];
  actions?: Array<[action: string, description: string]>;
  examples?: Array<[command: string, description: string]>;
  options: Options;
  /** An empty flag continues the description above it. */
  flags?: Array<[flag: string, description: string]>;
  hidden?: boolean;
  /** Takes its arguments as they are: it never fails over one it does not know. */
  lenient?: boolean;
  run(
    values: Record<string, string | boolean | undefined>,
    positionals: string[],
    raw: string[],
  ): Promise<number> | number;
}

const commands: Record<string, Command> = {
  update: {
    usage: 'greatping update [--check] [--json]',
    summary: 'Check npm for updates and show how to update this installation',
    details: [
      'Checks npm now, bypassing the automatic cache. Does not install or remove packages.',
    ],
    options: { check: { type: 'boolean' }, json: { type: 'boolean' } },
    flags: [
      ['--check', 'Check only (the default)'],
      ['--json', 'Print versions and installation information as JSON'],
    ],
    run: async (v, p) => {
      if (p.length)
        throw new UsageError('update', 'Update checks do not take positional arguments.');
      const { checkForUpdates } = await import('./updates');
      return checkForUpdates({ json: Boolean(v.json) });
    },
  },
  login: {
    usage: 'greatping login [--name <name>]',
    summary: 'Pair this computer with your GreatPing devices',
    details: [
      'Install the GreatPing app on your phone or tablet from greatping.com.',
      'Shows a QR code (sized to fit the terminal) and a code to enter in the app.',
    ],
    options: { name: { type: 'string' } },
    flags: [['--name <name>', 'Name shown in the app (default: this computer’s name)']],
    run: async (v) => (await import('./commands/login')).login({ name: v.name as string }),
  },
  logout: {
    usage: 'greatping logout [--yes]',
    summary: 'Unpair this computer',
    options: { yes: { type: 'boolean', short: 'y' } },
    flags: [['-y, --yes', 'Skip the confirmation']],
    run: async (v) => (await import('./commands/login')).logout({ yes: Boolean(v.yes) }),
  },
  status: {
    usage: 'greatping status [--json]',
    summary: 'Show pairing, devices and agent integrations',
    options: { json: { type: 'boolean' } },
    flags: [['--json', 'Print machine-readable status']],
    run: async (v) => (await import('./commands/status')).status({ json: Boolean(v.json) }),
  },
  ask: {
    usage: 'greatping ask <question> [--choices a,b [--allow-text]] [--timeout 30m] [--json]',
    summary: 'Ask a question and wait for the answer from your devices',
    details: [
      'Prints the answer to stdout, so it works in scripts:',
      `  ${'answer=$(greatping ask "Deploy now?" --choices Yes,No)'}`,
    ],
    options: {
      choices: { type: 'string', short: 'c' },
      'allow-text': { type: 'boolean' },
      timeout: { type: 'string', short: 't' },
      json: { type: 'boolean' },
    },
    flags: [
      ['-c, --choices <a,b>', 'Offer choices instead of a free-text answer'],
      ['--allow-text', 'With --choices, also accept an answer in the user’s own words'],
      ['-t, --timeout <time>', 'Give up after 30s, 5m, 1h … (default: 30m)'],
      ['--json', 'Print {"requestId","status","paused","answer"} as JSON'],
    ],
    run: async (v, p) =>
      (await import('./commands/ask')).ask(p.join(' ') || undefined, {
        choices: v.choices as string,
        allowText: Boolean(v['allow-text']),
        timeout: v.timeout as string,
        json: Boolean(v.json),
      }),
  },
  notify: {
    usage: 'greatping notify <message> [--title <title>] [--json]',
    summary: 'Send an alert to your devices',
    options: { title: { type: 'string' }, json: { type: 'boolean' } },
    flags: [
      ['--title <title>', 'Bold first line of the alert'],
      ['--json', 'Print requestId and accepted/paused status'],
    ],
    run: async (v, p) =>
      (await import('./commands/ask')).notify(p.join(' ') || undefined, {
        title: v.title as string,
        json: Boolean(v.json),
      }),
  },
  run: {
    usage: 'greatping run [--on-fail] [--title <title>] -- <command> [args…]',
    summary: 'Run a command and get an alert when it finishes',
    details: [
      'Runs the command in this terminal and alerts your devices when it ends,',
      'with success or the exit code and how long it took. The alert names the',
      'program, and the task for known task runners ("pnpm test"); other',
      'arguments never leave the computer. Exits with the command’s code;',
      'Ctrl+C alerts nobody. Put the command after --.',
    ],
    options: { 'on-fail': { type: 'boolean' }, title: { type: 'string' } },
    flags: [
      ['--on-fail', 'Alert only when the command fails'],
      ['--title <title>', 'Name the alert instead of the command'],
    ],
    run: async (v, p) =>
      (await import('./commands/run')).run(p, {
        onFail: Boolean(v['on-fail']),
        title: v.title as string,
      }),
  },
  test: {
    usage: 'greatping test [--status <id>] [--json]',
    summary: 'Send a test notification or check a previous test',
    details: [
      'By default, sends one test to each eligible device and waits up to 30 seconds.',
      'If a result is pending, use the printed --status command on this computer.',
      'Exit 0 means Apple or Google accepted at least one notification. Check the',
      'device to see if it appeared. Exit 1 includes tests still awaiting acceptance.',
    ],
    options: { status: { type: 'string' }, json: { type: 'boolean' } },
    flags: [
      ['--status <id>', 'Check a test once without sending another notification'],
      ['--json', 'Print the test ID, pending flag and device results as JSON'],
    ],
    run: async (v, p) => {
      if (p.length) throw new UsageError('test', 'Use --status <id> to check a previous test.');
      return (await import('./commands/test')).test({
        status: v.status as string | undefined,
        json: Boolean(v.json),
      });
    },
  },
  project: {
    usage: 'greatping project [show|labels <folder|hidden>|name <name>|hide|reset|list] [--json]',
    summary: 'Choose how alerts name the project they come from',
    details: [
      'Without an action, lists available commands and the cached computer setting.',
      'Alerts can show the project an agent works in, e.g. "Codex · billing-api".',
      'The label is the folder name of the git repository, or a name you choose;',
      'nothing else about the project leaves this computer. Labels are hidden',
      'until you turn them on with greatping project labels folder.',
      'name, hide and reset apply to the project of the current directory.',
      'show and list read local settings; run greatping status to refresh the computer mode.',
    ],
    actions: PROJECT_ACTIONS,
    options: { json: { type: 'boolean' } },
    flags: [['--json', 'Print machine-readable settings (default, show, list)']],
    run: async (v, p) =>
      (await import('./commands/project')).project(p[0], p.slice(1), { json: Boolean(v.json) }),
  },
  setup: {
    usage: 'greatping setup [agent] [options]',
    summary: 'Connect your coding agents to GreatPing',
    details: [
      'Agents: claude (or claude-code), codex, antigravity (or agy), gemini, qwen, copilot,',
      'opencode, pi, cursor, codebuddy, crush, zcode, trae-cli, qoder, devin, junie,',
      'droid (or factory-droid), kilo, kimi-code (or kimi), vibe (or mistral-vibe),',
      'deepseek (or deepseek-harness).',
      'When omitted, setup looks for supported agents on this computer.',
      'Setup needs an installed CLI. A temporary package runner can pair with login but cannot set up agents.',
      'DeepSeek Harness Web is an opt-in preview. Name it explicitly to install it.',
      '',
      'In a terminal, setup shows one plan and writes nothing until you Apply.',
      'In scripts, add --yes. Existing choices are kept unless a flag changes them.',
      '',
      'What each agent alerts on:',
      '  Claude Code  questions, permissions, tool input; finished turns optional',
      '  Codex        questions, finished turns, plus MCP tools (trust new hooks in /hooks)',
      '  Antigravity  questions, permission requests, finished turns, plus MCP tools',
      '  Gemini CLI   questions, permissions, finished turns, plus MCP tools',
      '  Qwen Code    questions, permissions, finished turns, plus MCP tools',
      '  Copilot CLI  permissions, input forms, finished turns, plus MCP tools',
      '  OpenCode     questions, permissions, finished turns',
      '  Pi           extension dialogs, finished turns',
      '  Cursor IDE   finished turns',
      '  CodeBuddy    permissions, questions, finished turns, errors, plus MCP tools',
      '  Charm Crush  permissions, questions, finished turns and errors',
      '  Kimi Code    permissions, questions, eligible finished turns and errors, plus MCP tools',
      '  Mistral Vibe permissions, questions, finished turns, errors, plus MCP tools',
      '  Junie CLI    permissions, questions, finished turns and errors, plus MCP tools',
      '  Factory Droid permissions, questions and turn-end alerts, plus MCP tools',
      '  ZCode        permissions, questions, finished turns, plus MCP tools',
      '  TRAE CLI     permissions, questions, finished turns, plus MCP tools (trust hooks in /hooks)',
      '  Kilo CLI     permissions, TUI questions, finished turns, errors, plus MCP tools',
      '  DeepSeek     Web permissions, finished turns and errors',
      '  Qoder        permissions, questions, tool input, finished turns, errors, plus MCP tools',
      '  Devin        permissions, questions, finished turns, plus MCP tools',
      'Claude Code, Codex, Antigravity, Gemini CLI, Qwen Code and Copilot CLI get',
      'hooks and the GreatPing skill (Antigravity: in a GreatPing plugin folder);',
      'Claude Code and Codex can use an installed GreatPing plugin instead.',
      'OpenCode, Pi, Cursor, Kilo and DeepSeek Harness use bundled native adapters.',
      'Automatic alerts do not include the contents of the host prompt.',
    ],
    examples: [
      ['greatping setup', 'Choose agents and review the plan'],
      ['greatping setup claude --finished', 'Also alert when Claude Code finishes a turn'],
      ['greatping setup --yes', 'Set up every agent found, without prompts'],
      ['greatping setup codex --remove', 'Remove what GreatPing set up for Codex'],
    ],
    options: {
      finished: { type: 'boolean' },
      'no-finished': { type: 'boolean' },
      'no-skill': { type: 'boolean' },
      mcp: { type: 'boolean' },
      'no-mcp': { type: 'boolean' },
      remove: { type: 'boolean' },
      migrate: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
    flags: [
      ['--finished', 'Alert when a turn finishes; without either flag, a saved choice'],
      ['', 'is kept, else on except for Claude Code'],
      ['--no-finished', 'No finished-turn alerts (also disables Codex question alerts)'],
      ['--no-skill', 'Skip the separate skill of a direct setup;'],
      ['', 'plugins and adapters include their own'],
      ['--no-mcp', 'Skip or remove MCP registration where setup manages it separately;'],
      ['', 'the choice is saved, --mcp adds it again'],
      ['--remove', 'Remove what GreatPing set up; keeps the pairing'],
      ['--migrate', 'Move a direct Claude Code/Codex setup into an installed plugin'],
      ['-y, --yes', 'Apply without asking (required when not interactive)'],
    ],
    run: async (v, p) => {
      if (p.length > 1)
        throw new UsageError(
          'setup',
          `setup takes one agent at a time; unexpected argument "${p[1]}".`,
          `Run greatping setup ${p[0]}, then greatping setup ${p[1]}; or omit the agent for all.`,
        );
      if (v.finished && v['no-finished'])
        throw new UsageError(
          'setup',
          'Choose either --finished or --no-finished.',
          'No settings were changed.',
        );
      if (v.mcp && v['no-mcp'])
        throw new UsageError(
          'setup',
          'Choose either --mcp or --no-mcp.',
          'No settings were changed.',
        );
      const { setup } = await import('./commands/setup');
      return setup(p[0], {
        ...(v.finished ? { finished: true } : v['no-finished'] ? { finished: false } : {}),
        ...(v.mcp ? { mcp: true } : v['no-mcp'] ? { mcp: false } : {}),
        skill: !v['no-skill'],
        remove: Boolean(v.remove),
        migrate: Boolean(v.migrate),
        yes: Boolean(v.yes),
      });
    },
  },
  pause: {
    usage: 'greatping pause [duration]',
    summary: 'Pause alerts from this computer (default 1h, up to 7d)',
    details: [
      'Requests still appear in the app, but no device is alerted until the pause',
      'ends. Durations: 30m, 2h, 1d (a number alone is seconds). Devices can pause',
      'and resume too.',
    ],
    options: {},
    run: async (_v, p) => (await import('./commands/pause')).pause(p[0]),
  },
  resume: {
    usage: 'greatping resume',
    summary: 'Resume alerts from this computer',
    options: {},
    run: async () => (await import('./commands/pause')).resume(),
  },
  doctor: {
    usage: 'greatping doctor [--fix] [--verbose] [--report]',
    summary: 'Check pairing, alerts and agent integrations',
    details: ['Runs each installed hook once with a test event that sends nothing.'],
    options: {
      fix: { type: 'boolean' },
      verbose: { type: 'boolean' },
      report: { type: 'boolean' },
    },
    flags: [
      ['--fix', 'Repair hooks and tools that cannot run or are outdated'],
      ['--verbose', 'Include the service address for troubleshooting'],
      ['--report', 'Print a support report without names, paths or content'],
    ],
    run: async (v) => {
      const { doctor, doctorReport } = await import('./commands/doctor');
      return v.report
        ? doctorReport()
        : doctor({ fix: Boolean(v.fix), verbose: Boolean(v.verbose) });
    },
  },
  hooks: {
    usage: 'greatping hooks <install|uninstall|status> [agent] [--finished|--no-finished]',
    summary: 'Manage agent hooks without changing MCP or skills',
    details: [
      'Advanced: usually use greatping setup to configure the complete integration.',
      'With no action, show the current integration status. Removing hooks keeps',
      'pairing, MCP tools and skills. Use greatping doctor to check that hooks run.',
    ],
    actions: [
      ['status', 'Show the current integration status'],
      ['install [agent]', 'Install hooks for one agent or all detected agents'],
      ['uninstall [agent]', 'Remove only GreatPing hooks; preserve other hooks'],
    ],
    hidden: true,
    options: { finished: { type: 'boolean' }, 'no-finished': { type: 'boolean' } },
    flags: [
      ['--finished', 'Also alert when a turn finishes'],
      ['--no-finished', 'Stop alerting when a turn finishes (not Codex: its alerts include them)'],
    ],
    run: async (v, p) => {
      if (v.finished && v['no-finished'])
        throw new UsageError(
          'hooks',
          'Choose either --finished or --no-finished.',
          'No settings were changed.',
        );
      const { hooks } = await import('./commands/hooks');
      return hooks(
        p[0],
        p[1],
        v.finished ? { finished: true } : v['no-finished'] ? { finished: false } : {},
      );
    },
  },
  uninstall: {
    usage: 'greatping uninstall [--dry-run] [--yes] [--local-only] [--json]',
    summary: 'Remove GreatPing integrations, pairing and local state',
    options: {
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'local-only': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    flags: [
      ['--dry-run', 'Show the removal plan without changes or network access'],
      ['-y, --yes', 'Confirm removal non-interactively'],
      ['--local-only', 'Skip server revocation; unpair in the app separately'],
      ['--json', 'Print a structured plan or removal result'],
    ],
    run: async (v) =>
      (await import('./commands/uninstall')).uninstall({
        dryRun: Boolean(v['dry-run']),
        yes: Boolean(v.yes),
        localOnly: Boolean(v['local-only']),
        json: Boolean(v.json),
      }),
  },
  mcp: {
    usage: 'greatping mcp',
    summary: 'Serve GreatPing’s tools to an agent over MCP (stdio)',
    details: [
      'Pair this computer with the GreatPing app first: greatping login.',
      'Tools: notify, ask_user, get_status, pause_alerts and resume_alerts.',
    ],
    options: {},
    run: () => mcpCommand(),
  },
  'runtime-health': {
    usage: 'greatping runtime-health',
    summary: 'Internal: local pairing readiness',
    hidden: true,
    options: {},
    run: () => runtimeHealthCommand(),
  },
  'adapter-capabilities': {
    usage: 'greatping adapter-capabilities',
    summary: 'Internal: supported native adapters',
    hidden: true,
    options: {},
    run: () => adapterCapabilitiesCommand(),
  },
  hook: {
    usage: 'greatping hook <agent> [--finished] [--event NAME] [--batch [--after PID]]',
    summary: 'Internal: handle an agent hook event (or, with --batch, one per line) from stdin',
    hidden: true,
    options: HOOK_OPTIONS,
    // An agent's hook never fails over what it was given.
    lenient: true,
    run: (_v, _p, raw) => hookCommand(raw),
  },
};

function printHelp(): void {
  print();
  print(`  ${color.bold('GreatPing')} ${muted(`v${VERSION}`)}`);
  print(`  ${muted('Get an alert on your phone or tablet when your coding agent needs you.')}`);
  print();
  print(`  ${color.bold('Usage')}  ${command('greatping <command> [options]')}`);
  print();
  print(`  ${color.bold('Commands')}`);
  // Onboarding order first: pair, connect agents, check.
  const order = ['login', 'setup', 'status', 'doctor', 'test'];
  const visible = Object.entries(commands)
    .filter(([, c]) => !c.hidden)
    .sort(
      ([a], [b]) =>
        (order.includes(a) ? order.indexOf(a) : order.length) -
        (order.includes(b) ? order.indexOf(b) : order.length),
    );
  const width = Math.max(...visible.map(([name]) => name.length));
  for (const [name, c] of visible) print(`    ${command(name.padEnd(width))}  ${c.summary}`);
  print();
  print(`  ${color.bold('Options')}`);
  print(`    ${command('--no-color')}         Plain output (also NO_COLOR=1)`);
  print(`    ${command('--no-update-check')}  Skip npm update checks (also NO_UPDATE_NOTIFIER=1)`);
  print(`    ${command('-h, --help')}         Help for a command: greatping <command> --help`);
  print(`    ${command('-v, --version')}      Print the version`);
  print();
  print(
    hasSavedPairing()
      ? `  ${muted(`Pairing saved on this computer. Check your devices with ${command('greatping status')}.`)}`
      : `  ${muted(`Get started with ${command('greatping login')}.`)}`,
  );
  print();
}

function printCommandHelp(name: string, c: Command): void {
  print();
  print(`  ${color.bold(c.summary)}`);
  print();
  print(`  ${color.bold('Usage')}  ${command(c.usage)}`);
  if (c.details) {
    print();
    for (const line of c.details) print(line ? `  ${muted(line)}` : '');
  }
  if (c.actions) {
    print();
    print(`  ${color.bold('Commands')}`);
    const width = Math.max(...c.actions.map(([action]) => action.length));
    for (const [action, description] of c.actions)
      print(`    ${command(`greatping ${name} ${action.padEnd(width)}`)}  ${description}`);
  }
  if (c.examples) {
    print();
    print(`  ${color.bold('Examples')}`);
    const width = Math.max(...c.examples.map(([example]) => example.length));
    for (const [example, description] of c.examples)
      print(`    ${command(example.padEnd(width))}  ${muted(description)}`);
  }
  const flags = [...(c.flags ?? [])];
  if (flags.length) {
    print();
    print(`  ${color.bold('Options')}`);
    const width = Math.max(...flags.map(([flag]) => flag.length));
    for (const [flag, description] of flags)
      print(`    ${command(flag.padEnd(width))}  ${description}`);
  }
  print();
}

async function main(argv: string[]): Promise<number> {
  const separatorIndex = argv.indexOf('--');
  const [name, ...rest] = argv.filter(
    (arg, index) =>
      !(
        (arg === '--no-color' || arg === '--no-update-check') &&
        (separatorIndex === -1 || index < separatorIndex)
      ),
  );
  if (!name || name === '-h' || name === '--help' || name === 'help') {
    const topic = name === 'help' ? rest[0] : undefined;
    const target = topic && Object.hasOwn(commands, topic) ? commands[topic] : undefined;
    if (topic && target) printCommandHelp(topic, target);
    else printHelp();
    return 0;
  }
  if (name === '-v' || name === '--version') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (name === 'version') {
    process.stdout.write(`greatping ${VERSION} (protocol ${PROTOCOL_VERSION})\n`);
    return 0;
  }

  const target = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (!target) {
    // Only a command the help lists: an internal one is never suggested.
    const guess = Object.keys(commands).find(
      (key) => !commands[key]?.hidden && key.startsWith(name.slice(0, 2)),
    );
    ui.error(
      `Unknown command "${name}".`,
      guess
        ? `Did you mean ${command(`greatping ${guess}`)}?`
        : `Run ${command('greatping --help')} to see all commands.`,
    );
    return 1;
  }
  const separator = rest.indexOf('--');
  const own = separator === -1 ? rest : rest.slice(0, separator);
  if (own.includes('--help') || own.includes('-h')) {
    printCommandHelp(name, target);
    return 0;
  }

  if (target.lenient) return target.run({}, [], rest);
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: rest,
      options: target.options,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(
      name,
      error instanceof Error ? error.message.replace(/\. To specify.*$/s, '.') : 'Invalid options.',
    );
  }
  return target.run(
    parsed.values as Record<string, string | boolean | undefined>,
    parsed.positionals,
    rest,
  );
}

const argv = process.argv.slice(2);
const showUpdateNotice = prepareUpdateNotice(argv);
void main(argv)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof CommandInterrupted) {
      if (!error.silent) ui.warn(error.message);
      process.exitCode = error.exitCode;
      return;
    }
    if (error instanceof UsageError) {
      ui.error(error.message, error.hint);
      const usage = error.command ? commands[error.command]?.usage : undefined;
      if (usage) print(`    ${muted('Usage:')} ${command(usage)}`);
    } else if (error instanceof ApiError) {
      ui.error(
        error.message,
        error.status === 401
          ? `Run ${command('greatping logout')} and then ${command('greatping login')} to pair again.`
          : error.status === 0
            ? 'Check your internet connection and try again.'
            : undefined,
      );
    } else {
      ui.error(error instanceof Error ? error.message : String(error));
      if (process.env.GREATPING_DEBUG && error instanceof Error && error.stack)
        print(muted(error.stack));
    }
    process.exitCode = 1;
  })
  .then(showUpdateNotice);
