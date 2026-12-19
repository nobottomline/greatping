import { appendFileSync } from 'node:fs';

// A recorded HTTP call precedes the observer's final local writes. A test
// that owns its temporary home can wait for the observer to finish first.
const exitMarker = process.env.GREATPING_TEST_OBSERVER_EXIT;
if (exitMarker && process.argv.includes('--detached')) {
  process.once('exit', () => appendFileSync(exitMarker, ''));
}

// A harness may pin whether someone is at the computer: `present` or `away`.
// Honoured only here, in the isolated test transport (presence.ts).
const presence = process.env.GREATPING_TEST_PRESENCE;
if (presence === 'present' || presence === 'away')
  globalThis[Symbol.for('greatping.test.idleSeconds')] = presence === 'present' ? 0 : 3600;

// This subprocess must never use the network, including on an unexpected route.
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(url);
  const report = process.env.GREATPING_TEST_REPORT && target.pathname === '/v1/machine/me';
  const allowed =
    target.origin === process.env.GREATPING_TEST_SERVICE &&
    (report
      ? ['PATCH', 'GET'].includes(options.method)
      : ['/v1/requests', '/v1/requests/resolve'].includes(target.pathname) &&
        options.method === 'POST') &&
    options.redirect === 'error' &&
    new Headers(options.headers).get('authorization') === 'Bearer test-token';
  // A slow network on closes, recorded when the server would see them.
  const delay = Number(process.env.GREATPING_TEST_RESOLVE_DELAY_MS || 0);
  if (delay && target.pathname.endsWith('/resolve'))
    await new Promise((done) => setTimeout(done, delay));
  appendFileSync(
    process.env.GREATPING_TEST_RECORD,
    `${JSON.stringify({
      ...(process.env.GREATPING_TEST_REPORT ? { pid: process.pid } : {}),
      origin: target.origin,
      method: options.method ?? 'GET',
      path: target.pathname,
      body: JSON.parse(options.body ?? 'null'),
      entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
      unexpected: !allowed,
    })}\n`,
  );
  if (!allowed || process.env.GREATPING_TEST_FETCH_FAIL) {
    throw new Error('Isolated hook transport rejected the request');
  }
  // Whether every device of the account opens any agent's alerts: sent with
  // every response, as the service does; unset, it says nothing (older Worker).
  const ready = process.env.GREATPING_TEST_HOSTS_READY;
  const headers = ready === undefined ? {} : { 'x-greatping-hosts-ready': ready };
  const json = (value, init = {}) => Response.json(value, { ...init, headers });
  const refused = (process.env.GREATPING_TEST_REFUSE_HOSTS ?? '').split(',').filter(Boolean);
  const body = JSON.parse(options.body ?? 'null');
  if (target.pathname === '/v1/requests' && refused.includes(body?.host))
    return json({ error: { code: 'host_not_ready', message: 'Not ready' } }, { status: 412 });
  if (report && options.method === 'PATCH' && process.env.GREATPING_TEST_REPORT_FAIL)
    return json({ error: { code: 'fixture_report_unavailable' } }, { status: 503 });
  if (report) return json({ machine: { projectLabels: 'hidden' } });
  if (target.pathname === '/v1/requests') {
    const outcome = process.env.GREATPING_TEST_ALERT_OUTCOME;
    if (outcome === 'network') throw new Error('No network');
    if (outcome === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
    // Return a non-Response so api() fails locally after the POST is recorded
    // (a malformed 2xx body is classified as a transient network failure).
    if (outcome === 'local') return null;
    const status = { rejected: 403, rate_limited: 429, service: 503, revoked: 401 }[outcome];
    if (status) return json({ error: { code: 'fixture_error' } }, { status });
  }
  return json(
    target.pathname.endsWith('/resolve')
      ? { resolved: 1 }
      : { id: 'fixture-request', status: 'pending' },
  );
};
