/** "90", "90s", "5m", "1h", "2d" → seconds; null when unparseable. A bare number is seconds. */
export function parseDuration(raw: string): number | null {
  const match = /^(\d+)\s*([smhd]?)$/i.exec(raw.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  const scale = { d: 86_400, h: 3600, m: 60, s: 1, '': 1 }[unit] ?? 1;
  return value * scale;
}

/** "3m ago", "2h ago", "5d ago" for past moments; "just now" under a minute. */
export function ago(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/**
 * Local time of a future moment: "15:30" (or "3:30 PM") today, with the date
 * beyond today ("Sat 14 Nov, 15:30"): a weekday alone is ambiguous a week ahead.
 */
export function clock(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp);
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date(now).toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`;
}

const UNITS: Array<[name: string, size: number]> = [
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
];

/** A length of time in words, in its largest unit and the next one: "1 hour 30 minutes", "7 days". */
export function spokenDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const index = UNITS.findIndex(([, size]) => total >= size);
  if (index === -1) return '0 seconds';
  const words = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`;
  const [name, size] = UNITS[index] as [string, number];
  const first = words(Math.floor(total / size), name);
  const next = UNITS[index + 1];
  const remainder = next ? Math.floor((total % size) / next[1]) : 0;
  return next && remainder ? `${first} ${words(remainder, next[0])}` : first;
}
