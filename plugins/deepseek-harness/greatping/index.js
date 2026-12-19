import { readFileSync } from 'node:fs';
import { readSettings } from './bridge.mjs';
import { lifecycle } from './lifecycle.mjs';
import { events } from './native.mjs';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
export const qualifiedVersion = manifest.engines.dsh;
export const name = 'greatping-deepseek-harness';
export const inject = ['profileContext', 'webStartup', 'webServer', 'typertGateway'];

const HOST = 'deepseek-harness';
const ROUTE = '/_greatping/preview/view';
const disabled = () => process.env.GREATPING_DISABLE && process.env.GREATPING_DISABLE !== '0';
const localName = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;
const localAddress = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const tabId = /^[0-9a-f-]{36}$/;
const cardId = /^approval:\d{1,12}$/;

function checkVersion(anchor) {
  try {
    const runtime = JSON.parse(readFileSync(anchor, 'utf8'));
    return runtime.name === '@deepseek-ai/dsh' && runtime.version === qualifiedVersion;
  } catch {
    return false;
  }
}

export function apply(ctx) {
  const profile = ctx.profileContext;
  // Explicit composition into the stock Web profile only, not Desktop, SDK,
  // ACP, headless or alternate names composed with the same Web bundle.
  if (profile.name !== 'web' || ctx.webServer.host !== '127.0.0.1') return;
  if (!checkVersion(profile.installAnchor)) {
    console.warn(
      `GreatPing DeepSeek Harness preview requires dsh ${qualifiedVersion} exactly; adapter inactive.`,
    );
    return;
  }
  if (disabled()) return;
  try {
    if (!readSettings(HOST)) return;
    const script = readFileSync(new URL('./browser.js', import.meta.url), 'utf8');
    const observer = lifecycle(
      events(HOST),
      (id) =>
        ctx.typertGateway
          .getPendingRemoteEvents()
          .filter((pending) => pending.agentId === id && pending.event === 'approval/request')
          .length,
    );
    const safe =
      (fn) =>
      (...args) => {
        try {
          fn(...args);
        } catch {
          // Observers cannot affect the host or expose exceptions with host data.
        }
      };
    const view = safe(observer.view);
    // The unique route is also the ownership guard. On a duplicate plugin
    // row, its registration throws before a second set of observers mounts.
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE,
        auth: 'required',
        handler(req, res, peer) {
          const { headers } = req;
          const host = headers.host;
          const origin = headers.origin;
          if (
            req.method !== 'POST' ||
            peer?.principal.kind !== 'owner' ||
            !localAddress.has(req.socket.remoteAddress) ||
            !localName.test(host) ||
            origin !== `${ctx.webServer.protocol}//${host}` ||
            headers['sec-fetch-site'] !== 'same-origin'
          ) {
            res.writeHead(403).end();
            return;
          }
          const session = headers['x-greatping-session'];
          const tab = headers['x-greatping-tab'];
          const visible = headers['x-greatping-visible'];
          const at = Number(headers['x-greatping-at']);
          const card = headers['x-greatping-card'];
          const cardAt = Number(headers['x-greatping-card-at']);
          if (
            typeof session === 'string' &&
            typeof tab === 'string' &&
            tabId.test(tab) &&
            (visible === '0' || visible === '1') &&
            Number.isSafeInteger(at) &&
            (card === undefined ||
              (typeof card === 'string' && cardId.test(card) && Number.isSafeInteger(cardAt)))
          ) {
            view(session, tab, visible === '1', at, card, cardAt);
          }
          res.writeHead(204).end();
        },
      }),
    );
    ctx.effect(() => observer.shutdown);
    ctx.on('session/event', safe(observer.event), { global: true });
    ctx.on('session/disposed', safe(observer.dispose), { global: true });
    ctx.on(
      'agent/status',
      safe(({ agent, status }) => {
        if (status === 'idle') observer.idle(agent.session);
      }),
      { global: true },
    );
    ctx.on(
      'webserver/index-inject',
      safe((table, peer) => {
        if (peer.principal.kind === 'owner')
          table.push({ kind: 'script', placement: 'body', text: script });
      }),
    );
  } catch {
    // A bad configuration or plugin composition must not prevent DSH startup.
  }
}
