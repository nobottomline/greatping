import process from 'node:process';
import type { PingRequest } from '@greatping/protocol';
import { UnverifiedAnswerError } from '../content';
import { parseDuration } from '../duration';
import { askQuestion, sendNotice } from '../operations';
import { command, elapsed, muted, plain, spinner, ui } from '../ui';
import { UsageError } from './usage';

export async function ask(
  question: string | undefined,
  options: { choices?: string; allowText?: boolean; timeout?: string; json?: boolean },
): Promise<number> {
  if (!question?.trim()) throw new UsageError('ask', 'Write the question to send.');
  const timeout = parseDuration(options.timeout ?? '30m');
  if (timeout === null)
    throw new UsageError('ask', `Invalid timeout "${options.timeout}". Use 30s, 5m or 1h.`);
  const choices = (options.choices ?? '')
    .split(',')
    .map((choice) => choice.trim())
    .filter(Boolean);
  if (options.allowText && choices.length === 0)
    throw new UsageError('ask', 'Use --allow-text together with --choices.');
  const controller = new AbortController();
  let exitCode = 0;
  const interrupt = () => {
    exitCode = 130;
    controller.abort();
  };
  const terminate = () => {
    exitCode = 143;
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const started = Date.now();
  let progress = options.json ? undefined : spinner('Sending question to GreatPing');
  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopProgress = () => {
    clearInterval(ticker);
    progress?.stop();
  };
  try {
    const result = await askQuestion(question, choices, timeout, {
      signal: controller.signal,
      allowText: options.allowText === true,
      onCreated(request) {
        progress?.stop();
        warnIfPaused(request);
        if (options.json) return;
        progress = spinner('Waiting for your answer in GreatPing');
        ticker = setInterval(
          () =>
            progress?.update(
              `Waiting for your answer in GreatPing ${muted(`· ${elapsed(started)}`)}`,
            ),
          1000,
        );
      },
    });
    // Finish transient output before either stream receives the final result.
    stopProgress();
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    // A verified answer is the result, even when an interrupt came while it was checked.
    if (result.status === 'answered' && result.answer) {
      if (!options.json) {
        ui.success(`Answered ${muted(`after ${elapsed(started)}`)}`);
        process.stdout.write(`${terminalSafe(result.answer.choice ?? result.answer.text ?? '')}\n`);
      }
      return 0;
    }
    if (exitCode) {
      ui.warn(
        result.status === 'cancelled'
          ? result.requestId
            ? 'Question withdrawn.'
            : 'Question cancelled.'
          : `Stopped waiting. The question was already ${result.status} in GreatPing.`,
      );
      return exitCode;
    }
    ui.error(`The question was ${plain(String(result.status))}.`);
    return 2;
  } catch (error) {
    if (error instanceof UnverifiedAnswerError) {
      stopProgress();
      ui.error(
        error.message,
        'The question was withdrawn. Ask again; if this repeats, contact support.',
      );
      return 3;
    }
    if (exitCode && error instanceof Error && error.name === 'AbortError') {
      stopProgress();
      ui.warn('Question cancelled.');
      return exitCode;
    }
    throw error;
  } finally {
    stopProgress();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

export async function notify(
  message: string | undefined,
  options: { title?: string; json?: boolean },
): Promise<number> {
  if (!message?.trim()) throw new UsageError('notify', 'Write the message to send.');
  const controller = new AbortController();
  let exitCode = 0;
  const interrupt = () => {
    exitCode = 130;
    controller.abort();
  };
  const terminate = () => {
    exitCode = 143;
    controller.abort();
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const progress = options.json ? undefined : spinner('Sending notice to GreatPing');
  let result: Awaited<ReturnType<typeof sendNotice>>;
  try {
    result = await sendNotice(message, options.title, controller.signal);
  } catch (error) {
    if (!exitCode) throw error;
    progress?.stop();
    // Aborting a POST cannot prove whether the service accepted it.
    ui.warn('Sending interrupted. GreatPing may have accepted the notice; check the app.');
    return exitCode;
  } finally {
    progress?.stop();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
  if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status === 'paused') warnIfPaused({ paused: true });
  else ui.success('Notification queued.');
  return 0;
}

/**
 * The answer is typed on a device: in a terminal its escape sequences would
 * act on the display, so only its lines are kept. A pipe gets it exactly.
 */
function terminalSafe(answer: string): string {
  return process.stdout.isTTY ? answer.split('\n').map(plain).join('\n') : answer;
}

function warnIfPaused(request: Pick<PingRequest, 'paused'>): void {
  if (!request.paused) return;
  ui.warn('Alerts from this computer are paused: it is in the app, but no device was alerted.');
  ui.next(muted(`Resume with ${command('greatping resume')}.`));
}
