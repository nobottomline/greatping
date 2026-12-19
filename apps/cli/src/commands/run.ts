import { type ChildProcess, spawn } from 'node:child_process';
import { constants } from 'node:os';
import { basename } from 'node:path';
import process from 'node:process';
import { LIMITS } from '@greatping/protocol/constants';
import spawnCommand from 'cross-spawn';
import { findOnPath, windowsSystemProgram } from '../integrations/executables';
import { sendNotice } from '../operations';
import { withProgress } from '../progress';
import { muted, ui } from '../ui';
import { UsageError } from './usage';

/** Task runners and build tools whose first argument names a task ("pnpm test"). */
const TASK_RUNNERS = new Set([
  'bun',
  'bundle',
  'cargo',
  'deno',
  'docker',
  'dotnet',
  'go',
  'gradle',
  'gradlew',
  'just',
  'kubectl',
  'make',
  'mix',
  'mvn',
  'npm',
  'nx',
  'pnpm',
  'poetry',
  'rake',
  'swift',
  'terraform',
  'turbo',
  'uv',
  'yarn',
]);

/**
 * What the alert calls a command: the program and, for a known task runner,
 * a lowercase task word ("pnpm test", "make deploy", "pnpm test:unit"). Other
 * arguments never leave the computer: they can hold tokens, paths or
 * private names, and any program's first argument may be one.
 */
/** Maximum label length so appending ` succeeded` / ` failed` fits `LIMITS.titleMaxLength`. */
const MAX_LABEL_LENGTH = LIMITS.titleMaxLength - ' succeeded'.length;

export function commandLabel(argv: string[]): string {
  const [program, next] = argv;
  const name = basename(program ?? 'command');
  const runner = name.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  const label =
    next && TASK_RUNNERS.has(runner) && /^[a-z][a-z0-9:-]{0,30}$/.test(next)
      ? `${name} ${next}`
      : name;
  return label.slice(0, MAX_LABEL_LENGTH).trim() || 'command';
}

/** "45s", "4m 12s", "1h 3m". */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Runs a command with this terminal and sends one alert when it ends: whether
 * it succeeded, its exit code and how long it took. Exits with the command's
 * code, so it fits in scripts. An interrupted command (Ctrl+C) alerts
 * nobody: the user is at the keyboard.
 */
export async function run(
  argv: string[],
  options: { onFail?: boolean; title?: string },
): Promise<number> {
  if (argv.length === 0)
    throw new UsageError('run', 'Give the command to run: greatping run -- pnpm test');
  // A line break can introduce a second command in a Windows batch launcher.
  // Never silently reinterpret a caller's argument as shell syntax.
  let needsWindowsAdapter = false;
  if (process.platform === 'win32') {
    const program = argv[0] as string;
    const native =
      /\.(?:exe|com)$/i.test(program) || /\.(?:exe|com)$/i.test(findOnPath(program) ?? '');
    needsWindowsAdapter = !native;
    if (argv.some((value) => value.includes('\0') || (!native && /[\r\n]/.test(value))))
      throw new UsageError('run', 'Windows batch commands cannot contain NUL or line breaks.');
  }
  const explicitTitle = options.title?.trim();
  if (explicitTitle && explicitTitle.length > MAX_LABEL_LENGTH)
    throw new UsageError('run', `Titles are limited to ${MAX_LABEL_LENGTH} characters.`);
  const label = explicitTitle || commandLabel(argv);
  const started = Date.now();
  const outcome = await new Promise<{ code: number; signal?: NodeJS.Signals; error?: Error }>(
    (resolve) => {
      // Pipe-driven commands can own a process group, allowing cancellation to
      // stop descendants without signalling the caller's shell. Interactive
      // commands stay in the terminal group so stdin/job control still works.
      const ownGroup = process.platform !== 'win32' && !process.stdin.isTTY;
      let child: ChildProcess | undefined;
      let interrupted: NodeJS.Signals | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      let childExited = false;
      const send = (signal: NodeJS.Signals) => {
        if (!child?.pid || (childExited && !ownGroup)) return;
        try {
          if (ownGroup) process.kill(-child.pid, signal);
          else if (process.platform === 'win32') {
            // Node cannot deliver POSIX signals on Windows. taskkill scopes the
            // forced tree termination to the child created by this wrapper.
            const killer = spawn(
              windowsSystemProgram('taskkill.exe'),
              ['/PID', String(child.pid), '/T', '/F'],
              { stdio: 'ignore' },
            );
            killer.on('error', () => child?.kill(signal));
          } else child.kill(signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
        }
      };
      const cancel = (signal: NodeJS.Signals) => {
        if (finished) return;
        if (interrupted) {
          send('SIGKILL');
          return;
        }
        interrupted = signal;
        if (childExited) return;
        // The terminal already delivers SIGINT to an attached child. Node does
        // not expose its source, so relaying could turn one Ctrl+C into two.
        // A PID-only TTY SIGINT uses the bounded forced-shutdown fallback below.
        // SIGTERM is not generated by terminal Ctrl+C and is forwarded at once.
        if (!process.stdin.isTTY || signal !== 'SIGINT') send(signal);
        // Same graceful shutdown budget as the installed execa runner.
        escalation = setTimeout(() => send('SIGKILL'), 5000);
      };
      const interrupt = () => cancel('SIGINT');
      const terminate = () => cancel('SIGTERM');
      const done = (result: { code: number; signal?: NodeJS.Signals; error?: Error }) => {
        if (finished) return;
        finished = true;
        clearTimeout(escalation);
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
        // The group leader may exit before its descendants finish. After an
        // interrupted command, none of that private process group should linger.
        if (interrupted && ownGroup) send('SIGKILL');
        resolve(
          interrupted
            ? { code: 128 + (signalNumber(interrupted) ?? 0), signal: interrupted }
            : result,
        );
      };
      // Listening before the command starts: under load this process can be
      // descheduled right after the spawn while the command runs on, and a
      // signal then would end it by Node's default action, leaving the command
      // running alone in its own process group. A handler runs only after this
      // synchronous block, when `child` is set.
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', terminate);
      try {
        // Native commands must never be reinterpreted as shebang scripts by an
        // adapter (even a script misleadingly named .exe). Node starts them
        // directly; only Windows batch/script launchers need cross-spawn.
        child = (needsWindowsAdapter ? spawnCommand : spawn)(argv[0] as string, argv.slice(1), {
          stdio: 'inherit',
          detached: ownGroup,
        });
      } catch (error) {
        process.off('SIGINT', interrupt);
        process.off('SIGTERM', terminate);
        throw error;
      }
      child.on('error', (error) => done({ code: 127, error }));
      child.on('exit', (code, signal) => {
        childExited = true;
        const result = signal
          ? { code: 128 + (signalNumber(signal) ?? 0), signal }
          : { code: code ?? 1 };
        if (process.platform !== 'win32' && !ownGroup && !interrupted && !signal) {
          // A terminal signal reaches both processes. If the child handles it
          // and exits normally, libuv can dispatch its exit before our signal
          // callback. Keep our listeners through one more poll turn before
          // treating that exit as a completion worth notifying about.
          setImmediate(() => setImmediate(() => done(result)));
        } else done(result);
      });
    },
  );
  const elapsed = durationText(Date.now() - started);
  if (outcome.error) ui.error(`Could not start ${label}.`, outcome.error.message);
  if (outcome.signal === 'SIGINT' || outcome.signal === 'SIGTERM') return outcome.code;
  const failed = outcome.code !== 0;
  if (!failed && options.onFail) return outcome.code;
  // Only the error's code leaves the computer: its message names the full path.
  const message = outcome.error
    ? `Could not start (${(outcome.error as NodeJS.ErrnoException).code ?? 'error'}).`
    : failed
      ? `Exit code ${outcome.code}${outcome.signal ? ` (${outcome.signal})` : ''} after ${elapsed}.`
      : `Finished in ${elapsed}.`;
  try {
    const sent = await withProgress(
      'Sending completion notice to GreatPing',
      (signal) => sendNotice(message, `${label} ${failed ? 'failed' : 'succeeded'}`, signal),
      {
        interrupted:
          'Completion notice interrupted. GreatPing may have accepted it; check the app.',
      },
    );
    if (sent.status === 'paused')
      ui.warn(`${label} ended; alerts from this computer are paused, so nobody was alerted.`);
  } catch (error) {
    // The command's result matters more than the alert: report and keep its code.
    ui.warn(
      `${label} ended, but GreatPing could not send the alert: ${error instanceof Error ? error.message : String(error)}`,
    );
    ui.next(muted('Check the pairing with greatping status.'));
  }
  return outcome.code;
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  return constants.signals[signal];
}
