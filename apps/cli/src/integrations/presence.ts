import { execFileSync } from 'node:child_process';
import { platform } from 'node:os';
import { findOnPath } from './executables';

/** Without input for this long, the user is treated as away from the computer. */
export const AWAY_AFTER_SEC = 120;

function run(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    });
  } catch {
    return null;
  }
}

/**
 * Set only by the isolated test transport that real-host harnesses preload
 * (apps/cli/test/fixtures/hook-fetch.mjs), never from the environment here:
 * the idle time a harness pins, so it can check both outcomes on an active
 * Mac.
 */
const TEST_IDLE = Symbol.for('greatping.test.idleSeconds');

/** Why nobody can be at the computer whatever the idle time says. */
export type AwayReason = 'locked' | 'switched' | 'lid';

export interface PresenceReading {
  /** Seconds since the last keyboard or mouse input, or null where it cannot be read. */
  idle: number | null;
  /** Set when the screen is locked, the session is not on the console, or the lid is closed. */
  away?: AwayReason;
}

/**
 * This user's console session in `ioreg -n Root -d1` output: locked, or not
 * on the console (another user switched in). Without a session of this user
 * (an SSH login) nothing is known from it.
 */
export function macConsoleAway(ioreg: string, uid: number): AwayReason | undefined {
  // ioreg prints the array on one line; quoted values (a full name such as
  // "Ann (Work)") may hold brackets, so sessions are matched around strings.
  const users = ioreg.match(/^\s*"IOConsoleUsers"\s*=\s*\((.*)\)\s*$/m)?.[1];
  if (!users) return undefined;
  for (const session of users.match(/\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\}/g) ?? []) {
    if (session.match(/"kCGSSessionUserIDKey"\s*=\s*(\d+)/)?.[1] !== String(uid)) continue;
    if (/"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(session)) return 'locked';
    if (/"kCGSSessionOnConsoleKey"\s*=\s*No/.test(session)) return 'switched';
  }
  return undefined;
}

/**
 * A closed lid in `ioreg -r -n IOPMrootDomain -d1` output while the Mac stays
 * awake (a sleep blocker). Closed with an external display, closing does not
 * cause sleep: the user may work on that display, so the lid says nothing.
 */
export function macLidAway(ioreg: string): AwayReason | undefined {
  return /"AppleClamshellState"\s*=\s*Yes/.test(ioreg) &&
    /"AppleClamshellCausesSleep"\s*=\s*Yes/.test(ioreg)
    ? 'lid'
    : undefined;
}

const logindValue = (out: string, key: string) =>
  out.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();

/**
 * The type of a local X11 or Wayland session in `loginctl show-session`
 * output, or undefined: only such a session says anything about the screen.
 */
export function logindGraphical(out: string): 'x11' | 'wayland' | undefined {
  const type = logindValue(out, 'Type');
  if (logindValue(out, 'Remote') !== 'no') return undefined;
  return type === 'x11' || type === 'wayland' ? type : undefined;
}

/**
 * The user's graphical session in `loginctl show-session -p Type -p Remote
 * -p Active -p LockedHint` output: locked, or not the seat's active session
 * (switched to another user or VT). `LockedHint=no` does not prove an
 * unlocked screen (a locker that does not report it), so it never counts as
 * presence.
 */
export function logindAway(out: string): AwayReason | undefined {
  const value = (key: string) => logindValue(out, key);
  if (!logindGraphical(out)) return undefined;
  if (value('LockedHint') === 'yes') return 'locked';
  if (value('Active') === 'no') return 'switched';
  return undefined;
}

/**
 * Idle seconds from the same output with `-p IdleHint -p IdleSinceHint`, for
 * desktops without another idle source. `IdleSinceHint` is when the desktop
 * declared the session idle (realtime microseconds), some time after the last
 * input, so it is a lower bound: trusted only once it alone means away.
 */
export function logindIdle(out: string, now = Date.now()): number | null {
  const value = (key: string) => logindValue(out, key);
  if (!logindGraphical(out) || value('IdleHint') !== 'yes') return null;
  const since = Number(value('IdleSinceHint'));
  if (!Number.isFinite(since) || since <= 0) return null;
  const idle = Math.floor((now - since / 1000) / 1000);
  return idle >= AWAY_AFTER_SEC ? idle : null;
}

/** `gdbus call … org.gnome.Mutter.IdleMonitor.GetIdletime` output: `(uint64 12345,)`, milliseconds. */
export function parseMutterIdle(out: string): number | null {
  const ms = out.match(/^\(uint64 (\d+),\)$/m)?.[1];
  return ms === undefined ? null : Math.floor(Number(ms) / 1000);
}

/**
 * Each `ioreg` is a process: the idle time first, and the rest only while it
 * can change the answer. Without input for AWAY_AFTER_SEC the user is away
 * whatever else is read, so a caller that needs only that (`reasons: false`)
 * stops there; a lid is asked only when the console says nothing.
 */
function readMac(reasons: boolean): PresenceReading {
  const hid = run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime']);
  const match = hid?.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  const idle = match?.[1] ? Math.floor(Number(match[1]) / 1e9) : null;
  if (!reasons && idle !== null && idle >= AWAY_AFTER_SEC) return { idle };
  const uid = process.getuid?.();
  const root = uid === undefined ? null : run('/usr/sbin/ioreg', ['-n', 'Root', '-d1']);
  let away = root !== null && uid !== undefined ? macConsoleAway(root, uid) : undefined;
  if (away === undefined) {
    const power = run('/usr/sbin/ioreg', ['-r', '-n', 'IOPMrootDomain', '-d1']);
    away = power !== null ? macLidAway(power) : undefined;
  }
  return away ? { idle, away } : { idle };
}

/** The user's graphical session as logind sees it (`show-user -p Display`). */
function logindSession(): string | null {
  const loginctl = findOnPath('loginctl');
  const uid = process.getuid?.();
  if (!loginctl || uid === undefined) return null;
  const id = run(loginctl, ['show-user', String(uid), '-p', 'Display'])?.match(
    /^Display=([A-Za-z0-9_-]+)$/m,
  )?.[1];
  if (!id) return null;
  return run(loginctl, [
    'show-session',
    id,
    '-p',
    'Type',
    '-p',
    'Remote',
    '-p',
    'Active',
    '-p',
    'LockedHint',
    '-p',
    'IdleHint',
    '-p',
    'IdleSinceHint',
  ]);
}

/**
 * Linux: a lock or switched session from logind (GNOME, KDE and most
 * compositors report the lock there), idle time from Mutter on GNOME (Wayland
 * and X11) or from `xprintidle` on X11. Under Wayland `xprintidle` sees only
 * XWayland input and would call a busy user idle, so it is not asked there.
 * Elsewhere only logind's idle hint, once it is old enough to mean away; a
 * desktop that sets none leaves presence unknown. KDE's ScreenSaver idle time
 * is not asked: on Plasma 6 Wayland it can stay 0, which would read as present.
 */
function readLinux(): PresenceReading {
  const env = process.env;
  const session = logindSession();
  const away = session ? logindAway(session) : undefined;
  let idle: number | null = null;
  const gnome = /gnome/i.test(env.XDG_CURRENT_DESKTOP ?? '') && env.DBUS_SESSION_BUS_ADDRESS;
  const gdbus = gnome ? findOnPath('gdbus') : null;
  if (gdbus) {
    const out = run(gdbus, [
      'call',
      '--session',
      '--dest',
      'org.gnome.Mutter.IdleMonitor',
      '--object-path',
      '/org/gnome/Mutter/IdleMonitor/Core',
      '--method',
      'org.gnome.Mutter.IdleMonitor.GetIdletime',
    ]);
    idle = out ? parseMutterIdle(out.trim()) : null;
  }
  // A terminal multiplexer may keep DISPLAY but drop the Wayland variables;
  // logind still knows the session's type.
  const wayland =
    env.XDG_SESSION_TYPE === 'wayland' ||
    Boolean(env.WAYLAND_DISPLAY) ||
    (session !== null && logindValue(session, 'Type') === 'wayland');
  if (idle === null && env.DISPLAY && !wayland) {
    const xprintidle = findOnPath('xprintidle');
    const out = xprintidle ? run(xprintidle, []) : null;
    const ms = out ? Number.parseInt(out, 10) : Number.NaN;
    if (Number.isFinite(ms)) idle = Math.floor(ms / 1000);
  }
  if (idle === null && session) idle = logindIdle(session);
  return away ? { idle, away } : { idle };
}

/**
 * Whether someone can be at the computer, read once: idle time where it can
 * be read (Windows, remote shells and desktops without an idle source give
 * null), and a reason the user is away whatever the idle time says. A reading
 * with `reasons: false` may leave the reason out once the idle time alone says
 * away (`isAway` and `isPresent` agree with a full one).
 */
export function readPresence(options: { reasons?: boolean } = {}): PresenceReading {
  const pinned = (globalThis as { [TEST_IDLE]?: unknown })[TEST_IDLE];
  if (typeof pinned === 'number') return { idle: pinned };
  // `reasons: false`: only whether the user is away or present is used, not why.
  if (platform() === 'darwin') return readMac(options.reasons !== false);
  if (platform() === 'linux') return readLinux();
  return { idle: null };
}

/**
 * True when nobody is using the computer: idle for a while, the screen
 * locked, another user on the console, or the lid closed. An attention alert
 * then skips the presence delay. Unknown presence is not away: the alert then
 * waits the delay, which only costs time, never an alert.
 */
export function isAway(reading = readPresence()): boolean {
  return reading.away !== undefined || (reading.idle !== null && reading.idle >= AWAY_AFTER_SEC);
}

/**
 * True only when someone is known to be using the computer now. Unknown
 * presence (a server, a remote shell) is not presence: a run that ends there
 * by itself keeps its finished alert.
 */
export function isPresent(reading = readPresence()): boolean {
  return reading.away === undefined && reading.idle !== null && reading.idle < AWAY_AFTER_SEC;
}
