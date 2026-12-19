// SemVer 2.0.0 (semver.org) for the plugin bridge and the CLI: one
// implementation. Generated packages carry a byte-identical copy beside their
// bridge; the CLI bundles this file.
//
// Numeric identifiers have no leading zeros, a prerelease follows `-` and
// build metadata follows `+`. A build of an unreleased commit is labeled as a
// prerelease of the next version, such as 0.5.4-main.g084f975.

const IDENTIFIER = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)` +
    `(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?` +
    '(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$',
);

/** The oldest CLI a plugin bridge drives: its hook, mcp and check contract. */
export const MIN_CLI = '0.4.0';
/** The first CLI version whose bridge contract may differ: the next major. */
export const CLI_BELOW = '2.0.0';

/**
 * The version's core, prerelease identifiers and build metadata, as strings,
 * or null if it is not SemVer (or longer than 256 characters).
 */
export function parseVersion(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const match = SEMVER.exec(value);
  if (!match) return null;
  return {
    core: match.slice(1, 4),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ?? null,
  };
}

// Digit strings without leading zeros order by length, then digit by digit,
// so numbers beyond Number.MAX_SAFE_INTEGER keep their order.
function compareNumbers(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIdentifiers(a, b) {
  const [numericA, numericB] = [/^\d+$/.test(a), /^\d+$/.test(b)];
  if (numericA && numericB) return compareNumbers(a, b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SemVer precedence of two parsed versions: -1, 0 or 1. Build metadata is ignored. */
export function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    const order = compareNumbers(a.core[i], b.core[i]);
    if (order) return order;
  }
  // A prerelease precedes its release: 0.5.4-main.g084f975 < 0.5.4.
  if (!a.prerelease.length || !b.prerelease.length)
    return Math.sign(b.prerelease.length - a.prerelease.length);
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const order = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (order) return order;
  }
  return Math.sign(a.prerelease.length - b.prerelease.length);
}

/** Whether `actual` is valid SemVer at or above `minimum`; anything else is refused. */
export function atLeast(actual, minimum) {
  const [left, right] = [parseVersion(actual), parseVersion(minimum)];
  return Boolean(left && right && compareVersions(left, right) >= 0);
}

/** A release: valid SemVer with neither a prerelease nor build metadata. */
export function isRelease(version) {
  const parsed = parseVersion(version);
  return Boolean(parsed && !parsed.prerelease.length && parsed.build === null);
}

/**
 * A CLI a plugin bridge drives: at least MIN_CLI and below 2.0.0, labeled
 * builds included. The 1.x line keeps the 0.x bridge contract, so plugins
 * need no update for 1.0.0.
 */
export function compatibleCli(version) {
  // `-0` is the lowest prerelease of CLI_BELOW, so none of its prereleases pass.
  return atLeast(version, MIN_CLI) && !atLeast(version, `${CLI_BELOW}-0`);
}
