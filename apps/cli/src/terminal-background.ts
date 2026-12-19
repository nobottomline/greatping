import process from 'node:process';
import type { Background } from './qr';

/**
 * The terminal's background from `COLORFGBG` ("15;0": light text on black),
 * set by rxvt, Konsole, iTerm2 and others. Only this passive signal is used:
 * asking the terminal (OSC 11) means reading its reply from stdin, and a
 * reply that arrives late, over a slow SSH link for example, would end up in
 * the next prompt or the shell. Without it the background is unknown.
 */
export function backgroundFromEnv(value = process.env.COLORFGBG): Background {
  if (!value) return null;
  const background = Number(value.split(';').at(-1));
  if (!Number.isInteger(background)) return null;
  if (background === 7 || background === 15) return 'light';
  return background >= 0 && background <= 8 ? 'dark' : null;
}
