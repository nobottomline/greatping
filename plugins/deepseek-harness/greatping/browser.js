// Observe the stock browser composer without touching answer or tool handlers.
(() => {
  const tab = crypto.randomUUID();
  const presented = new Map();
  let scheduled = false;
  let pageActive = true;
  const rendered = (element) =>
    element?.getClientRects().length &&
    !element.closest('[inert],[aria-hidden="true"]') &&
    (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true);

  const reachable = (button) => {
    if (!rendered(button)) return false;
    const rect = button.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    // Settings can cover the card without hiding it or making it inert.
    return (
      right > left &&
      bottom > top &&
      button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
    );
  };

  function report(session, visible, key, cardAt, at = Date.now()) {
    void fetch('/_greatping/preview/view', {
      method: 'POST',
      mode: 'same-origin',
      keepalive: true,
      headers: {
        'x-greatping-session': session,
        'x-greatping-tab': tab,
        'x-greatping-at': String(at),
        'x-greatping-visible': visible ? '1' : '0',
        ...(key ? { 'x-greatping-card': key, 'x-greatping-card-at': String(cardAt) } : {}),
      },
      signal: AbortSignal.timeout(2000),
    }).catch(() => {});
  }

  function inspect(force = false) {
    scheduled = false;
    const active = new Set();
    if (pageActive && document.visibilityState === 'visible') {
      for (const area of document.querySelectorAll('[data-conversation-session]')) {
        const session = area.getAttribute('data-conversation-session');
        if (!session || active.has(session) || active.size >= 16 || !rendered(area)) continue;
        const panel = area.querySelector(
          '[data-slot="conversation.composer"][data-plugin="@deepseek-ai/dsh-client-ui-approval"] ' +
            '[data-slot-factory="conversation.approval.card"] [data-approval-key][aria-busy="false"]',
        );
        const key =
          rendered(panel) && [...panel.querySelectorAll('button:enabled')].some(reachable)
            ? panel.getAttribute('data-approval-key')
            : '';
        const previous = presented.get(session);
        active.add(session);
        if (previous?.key === key && !force) continue;
        const at = Date.now();
        // A heartbeat must not make an earlier card look newer than a new audit.
        const cardAt = previous?.key === key ? previous.at : at;
        presented.set(session, { key, at: cardAt });
        report(session, true, key, cardAt, at);
      }
    }
    for (const session of presented.keys()) {
      if (active.has(session)) continue;
      presented.delete(session);
      report(session, false);
    }
  }

  // Streaming output mutates the page many times a second; throttle DOM
  // inspection to at most once every 200 ms instead of every animation frame.
  const THROTTLE_MS = 200;
  let timer = 0;
  let frame = 0;
  const cancelScheduled = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    scheduled = false;
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    timer = setTimeout(() => {
      timer = 0;
      frame = requestAnimationFrame(() => {
        frame = 0;
        inspect();
      });
    }, THROTTLE_MS);
  };
  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-conversation-session',
      'data-approval-key',
      'aria-busy',
      'inert',
      'aria-hidden',
      'data-state',
    ],
  });
  document.addEventListener('visibilitychange', () => inspect(true));
  window.addEventListener('pagehide', () => {
    cancelScheduled();
    pageActive = false;
    inspect();
  });
  window.addEventListener('pageshow', () => {
    pageActive = true;
    inspect(true);
  });
  window.addEventListener('resize', schedule);
  setInterval(() => inspect(true), 5000);
  schedule();
})();
