import { LIMITS } from '@greatping/protocol/constants';
import { clock, parseDuration, spokenDuration } from '../duration';
import { changePause } from '../operations';
import { withProgress } from '../progress';
import { command, muted, ui } from '../ui';
import { UsageError } from './usage';

/**
 * Pauses this computer's alerts on every device. Requests still reach the
 * app's inbox; nothing is pushed until the pause ends or `greatping resume`.
 */
export async function pause(duration: string | undefined) {
  const seconds = parseDuration(duration ?? '1h');
  if (seconds === null) {
    throw new UsageError(
      'pause',
      `Invalid duration "${duration}". Use a value like 30m, 2h or 1d.`,
    );
  }
  if (seconds < 60 || seconds > LIMITS.pauseMaxSec) {
    // A number alone is seconds, which is rarely what "pause 30" meant.
    const bare = duration !== undefined && /^\s*\d+\s*$/.test(duration);
    throw new UsageError(
      'pause',
      'Pause for at least a minute and at most 7 days.',
      bare ? `A number alone is seconds; for minutes, use ${duration?.trim()}m.` : undefined,
    );
  }
  const res = await withProgress(
    'Pausing alerts in GreatPing',
    (signal) => changePause(seconds, signal),
    {
      interrupted:
        'Pause interrupted. GreatPing may have applied the change; run greatping status.',
    },
  );
  ui.success(
    `Paused alerts from this computer for ${spokenDuration(seconds)}, until ${clock(res.alertsPausedUntil ?? 0)}.`,
  );
  ui.next(
    muted(`Requests still appear in the app. Resume early with ${command('greatping resume')}.`),
  );
  return 0;
}

export async function resume() {
  await withProgress('Resuming alerts in GreatPing', (signal) => changePause(null, signal), {
    interrupted: 'Resume interrupted. GreatPing may have applied the change; run greatping status.',
  });
  ui.success('Resumed alerts from this computer.');
  return 0;
}
