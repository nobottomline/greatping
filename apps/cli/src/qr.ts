import { toQR } from 'toqr';

const QUIET_ZONE = 2;

/**
 * How large a QR code is drawn in the terminal:
 * - `full`: one module per row, two cells wide. Every module fills whole
 *   character cells, so it scans with any font or line spacing; it needs
 *   the most room.
 * - `compact`: half blocks, two modules per row, about half the height.
 * - `none`: the terminal is too small for either; show only the typed code.
 */
export type QrMode = 'full' | 'compact' | 'none';

/**
 * How modules are painted:
 * - `color`: explicit black and white, independent of the terminal theme.
 * - `reverse`: no color (NO_COLOR); reverse video paints whole cells,
 *   line spacing included, in the terminal's own foreground.
 * - `plain`: no escape sequences at all (a log or a pipe); compact only.
 */
export type QrStyle = 'color' | 'reverse' | 'plain';

/** The terminal's background, when known; decides which modules a colorless code inks. */
export type Background = 'dark' | 'light' | null;

interface Matrix {
  /** Modules per side, including the quiet zone. */
  width: number;
  dark(x: number, y: number): boolean;
}

function matrix(payload: string): Matrix {
  const modules = toQR(payload);
  const size = Math.sqrt(modules.length);
  return {
    width: size + QUIET_ZONE * 2,
    dark: (x, y) => {
      const mx = x - QUIET_ZONE;
      const my = y - QUIET_ZONE;
      return mx >= 0 && my >= 0 && mx < size && my < size && modules[my * size + mx] === 1;
    },
  };
}

/** Rows and columns a rendering occupies. */
export function qrDimensions(
  payload: string,
  mode: Exclude<QrMode, 'none'>,
): { rows: number; columns: number } {
  const { width } = matrix(payload);
  return mode === 'full'
    ? { rows: width, columns: width * 2 }
    : { rows: Math.ceil(width / 2), columns: width };
}

/**
 * The largest rendering that fits the terminal together with `reserved`
 * lines of surrounding text and an indent of `indent` columns. The last
 * column stays free so automatic wrapping never breaks a row. An unknown
 * size (a pipe, a log) gets the compact code.
 */
export function chooseQrMode(
  payload: string,
  terminal: { rows?: number; columns?: number },
  reserved: { full: number; compact: number },
  options: { indent?: number; full?: boolean } = {},
): QrMode {
  if (!terminal.rows || !terminal.columns) return 'compact';
  const { rows, columns } = terminal;
  const indent = options.indent ?? 2;
  const fits = (mode: Exclude<QrMode, 'none'>) => {
    const size = qrDimensions(payload, mode);
    return size.rows + reserved[mode] <= rows && size.columns + indent < columns;
  };
  if (options.full !== false && fits('full')) return 'full';
  if (fits('compact')) return 'compact';
  return 'none';
}

const SGR = {
  darkBg: '\x1b[40m',
  lightBg: '\x1b[107m',
  darkFg: '\x1b[30m',
  lightFg: '\x1b[97m',
  reverse: '\x1b[7m',
  noReverse: '\x1b[27m',
  reset: '\x1b[0m',
};

/**
 * Renders a QR code for the terminal, always dark modules on light.
 *
 * In color, compact rows draw an upper half block whose foreground is the top
 * module and background the bottom one; the background also fills any line
 * spacing, so it belongs to the bottom module and never splits a module.
 *
 * Without color, "ink" is the terminal's foreground: on a light background
 * the dark modules are inked, on a dark one the light modules and quiet zone
 * are, so the code is the right way round either way. An unknown background
 * is treated as light. Reverse video paints the whole cell, so compact rows
 * follow the same rule as in color: the line spacing takes the bottom module.
 */
export function renderQr(
  payload: string,
  options: { style: QrStyle; mode?: Exclude<QrMode, 'none'>; background?: Background },
): string[] {
  const { width, dark } = matrix(payload);
  const mode = options.style === 'plain' ? 'compact' : (options.mode ?? 'full');
  // Below the code, half a row may remain: quiet zone, so light.
  const light = (x: number, y: number) => y >= width || !dark(x, y);
  const ink =
    options.background === 'dark'
      ? (x: number, y: number) => light(x, y)
      : (x: number, y: number) => y < width && dark(x, y);
  const lines: string[] = [];
  const rowStep = mode === 'full' ? 1 : 2;
  for (let y = 0; y < width; y += rowStep) {
    let line = '';
    let current = '';
    const paint = (style: string, text: string) => {
      if (style !== current) {
        line += style;
        current = style;
      }
      line += text;
    };
    for (let x = 0; x < width; x++) {
      if (options.style === 'color') {
        if (mode === 'full') paint(dark(x, y) ? SGR.darkBg : SGR.lightBg, '  ');
        else
          paint(
            `${dark(x, y) ? SGR.darkFg : SGR.lightFg}${dark(x, y + 1) && y + 1 < width ? SGR.darkBg : SGR.lightBg}`,
            '▀',
          );
        continue;
      }
      const top = ink(x, y);
      if (mode === 'full') {
        paint(top ? SGR.reverse : SGR.noReverse, '  ');
        continue;
      }
      const bottom = ink(x, y + 1);
      if (options.style === 'plain') {
        line += top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ';
        continue;
      }
      // Reverse video fills the cell, line spacing included, with ink.
      if (top && bottom) paint(SGR.reverse, ' ');
      else if (!top && !bottom) paint(SGR.noReverse, ' ');
      else if (top) paint(SGR.noReverse, '▀');
      else paint(SGR.reverse, '▀');
    }
    lines.push(options.style === 'plain' ? line : `${line}${SGR.reset}`);
  }
  return lines;
}
