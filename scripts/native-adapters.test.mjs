import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import Kilo from '../plugins/kilo/greatping/index.js';
import OpenCode from '../plugins/opencode/greatping/index.js';

const { events, mcp } = await import(
  process.env.GREATPING_TEST_NATIVE ?? new URL('../plugins/shared/native.mjs', import.meta.url)
);

async function fixture(t, action) {
  const root = mkdtempSync(join(tmpdir(), 'greatping adapter conformance '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  const log = join(root, 'events.ndjson');
  const cli = join(root, 'cli.mjs');
  writeFileSync(
    cli,
    `import {appendFileSync} from 'node:fs';
if (process.argv.includes('mcp')) {
  const {createInterface} = await import('node:readline');
  createInterface({input:process.stdin}).on('line', line => {
    const p=JSON.parse(line);
    if (p.method==='tools/call') appendFileSync(${JSON.stringify(log)},line+'\\n');
    if (p.method==='notifications/cancelled') { appendFileSync(${JSON.stringify(log)},line+'\\n'); console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/greatping/cancellation',params:{requestId:p.params.requestId,confirmed:true}})); }
    else if (p.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{protocolVersion:'2025-11-25',capabilities:{},serverInfo:{name:'fixture',version:'1'}}}));
  });
} else {
  let text=''; for await (const c of process.stdin) text+=c;
  await new Promise(r=>setTimeout(r,25));
  appendFileSync(${JSON.stringify(log)},text+'\\n');
}`,
  );
  mkdirSync(join(root, 'greatping/plugins'), { recursive: true });
  for (const host of ['opencode', 'pi', 'kilo'])
    writeFileSync(
      join(root, 'greatping/plugins', `${host}.json`),
      JSON.stringify({
        version: 1,
        launcher: { command: process.execPath, args: [cli] },
        finished: true,
        alerts: ['questions', 'permissions', 'tool-input'],
      }),
    );
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  try {
    await action({ root, records });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
}

const PROMPT_WAIT = 1700;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

test('OpenCode 1.x strips private prompts, preserves order and suppresses child/error/duplicate completion', async (t) =>
  fixture(t, async ({ records }) => {
    const plugin = await OpenCode.server({
      directory: '/project',
      client: { session: { get: async () => ({ data: { parentID: 'parent' } }) } },
    });
    const emit = (type, properties) => plugin.event({ event: { type, properties } });
    for (const [id, parentID] of [
      ['root', undefined],
      ['child', 'root'],
    ]) {
      await emit('session.created', { info: { id, parentID } });
      await emit('session.status', { sessionID: id, status: { type: 'busy' } });
      await emit('question.asked', { sessionID: id, id: 'q1', questions: ['private question'] });
      await pause(PROMPT_WAIT);
      await emit('question.rejected', {
        sessionID: id,
        requestID: 'q1',
        answers: ['private answer'],
      });
      await emit('session.idle', { sessionID: id });
      await emit('session.idle', { sessionID: id });
    }
    await emit('session.status', { sessionID: 'root', status: { type: 'busy' } });
    await emit('session.error', { sessionID: 'root', error: { message: 'private error' } });
    await emit('session.idle', { sessionID: 'root' });
    const config = {
      mcp: { greatping: { type: 'remote', url: 'user-managed' } },
      skills: { paths: ['/existing'] },
    };
    await plugin.config(config);
    assert.equal(config.mcp.greatping.url, 'user-managed');
    assert.equal(config.skills.paths[0], '/existing');
    await plugin.dispose();
    assert.equal(records().filter((r) => r.hook_event_name === 'Finished').length, 1);
    assert.equal(records().filter((r) => r.hook_event_name === 'PromptOpen').length, 2);
    assert.equal(JSON.stringify(records()).includes('private'), false);
    const names = records()
      .filter((r) => r.session_id === 'root')
      .map((r) => r.hook_event_name);
    assert.deepEqual(names.slice(0, 4), ['Started', 'PromptOpen', 'PromptClose', 'Finished']);
  }));

test('OpenCode 1.x never alerts for prompts a client answers at once (opencode run, auto-accept)', async (t) =>
  fixture(t, async ({ records }) => {
    const plugin = await OpenCode.server({
      directory: '/project',
      client: { session: { get: async () => ({ data: {} }) } },
    });
    const emit = (type, properties) => plugin.event({ event: { type, properties } });
    await emit('session.created', { info: { id: 'run' } });
    await emit('session.status', { sessionID: 'run', status: { type: 'busy' } });
    await emit('permission.asked', { sessionID: 'run', id: 'p1', permission: 'private bash' });
    await emit('permission.replied', { sessionID: 'run', requestID: 'p1', reply: 'reject' });
    await emit('permission.asked', { sessionID: 'run', id: 'p2' });
    await emit('session.idle', { sessionID: 'run' });
    await pause(PROMPT_WAIT);
    await plugin.dispose();
    assert.deepEqual(
      records().map((r) => r.hook_event_name),
      ['Started', 'Finished'],
    );
  }));

test('Kilo replays captured TUI and run signals: paired prompts, terminal error, interrupt and no child alerts', async (t) =>
  fixture(t, async ({ records }) => {
    const before = process.env.KILOCODE_VERSION;
    t.after(() => {
      if (before === undefined) delete process.env.KILOCODE_VERSION;
      else process.env.KILOCODE_VERSION = before;
    });
    // Earlier releases, prereleases and another major load nothing.
    for (const version of ['7.8.39', '7.8.40-beta.1', '8.0.0', '']) {
      process.env.KILOCODE_VERSION = version;
      assert.deepEqual(Kilo.server({}), {}, version);
    }
    process.env.KILOCODE_VERSION = '7.9.2';
    assert.notDeepEqual(Kilo.server({ directory: '/project', client: {} }), {});
    process.env.KILOCODE_VERSION = '7.8.40';
    const plugin = Kilo.server({
      directory: '/project',
      client: { session: { get: async () => ({ data: {} }) } },
    });
    const root = new URL('../apps/cli/test/fixtures/hosts/kilo/', import.meta.url);
    const emit = async (file) => {
      const event = JSON.parse(readFileSync(new URL(`${file}.json`, root), 'utf8'));
      await plugin.event({ event });
    };
    for (const file of [
      '01-run-finished-session-created',
      '03-run-finished-session-status',
      '04-run-finished-session-status',
      '05-run-finished-session-idle',
      '09-run-permission-autorejected-permission-asked',
      '10-run-permission-autorejected-permission-replied',
      '11-run-auto-approved-permission-asked',
      '12-run-auto-approved-permission-replied',
      '16-tui-permission-approved-permission-asked',
      '23-tui-question-answered-question-asked',
      '34-subagent-session-created',
      '35-subagent-session-idle',
    ])
      await emit(file);
    await pause(PROMPT_WAIT);
    for (const file of [
      '17-tui-permission-approved-permission-replied',
      '24-tui-question-answered-question-replied',
      '27-tui-interrupt-session-error',
      '28-tui-interrupt-session-idle',
      '30-api-error-400-session-error',
      '33-model-unreachable-session-status',
    ])
      await emit(file);
    await plugin.dispose();
    const events = records();
    assert.deepEqual(
      events.map((r) => r.hook_event_name),
      [
        'Started',
        'Finished',
        'PromptOpen',
        'PromptOpen',
        'PromptClose',
        'PromptClose',
        'SessionEnd',
        'Error',
      ],
    );
    assert.equal(events[2].reason, 'permission');
    assert.equal(events[3].reason, 'question');
    assert.equal(events[2].correlation, events[4].correlation);
    assert.equal(events[3].correlation, events[5].correlation);
    assert(!JSON.stringify(events).includes('<text>'));
  }));

test('Kilo cannot overtake a resumed session event waiting for identity', async (t) =>
  fixture(t, async ({ records }) => {
    const before = process.env.KILOCODE_VERSION;
    t.after(() => {
      if (before === undefined) delete process.env.KILOCODE_VERSION;
      else process.env.KILOCODE_VERSION = before;
    });
    process.env.KILOCODE_VERSION = '7.8.40';
    const lookup = Promise.withResolvers();
    const plugin = Kilo.server({
      directory: '/project',
      client: { session: { get: () => lookup.promise } },
    });
    const emit = (type, properties) => plugin.event({ event: { type, properties } });
    const busy = emit('session.status', { sessionID: 'resumed', status: { type: 'busy' } });
    await emit('session.updated', { info: { id: 'resumed' } });
    lookup.resolve({ data: { id: 'resumed' } });
    // Resolve the lookup but interleave idle before the busy handler resumes.
    for (let i = 0; i < 3; i++) await Promise.resolve();
    const idle = emit('session.idle', { sessionID: 'resumed' });
    await Promise.all([busy, idle]);
    await plugin.dispose();
    assert.deepEqual(
      records().map((event) => event.hook_event_name),
      ['Started', 'Finished'],
    );
  }));

/** A fake OpenCode 2 plugin context: a controllable event stream and sessions. */
function openCode2(sessions = {}, location = { directory: '/project' }) {
  const queued = [];
  let wake = null;
  let subscriptions = 0;
  let broken = false;
  const contributed = { mcp: null, skill: null, idle: null };
  const ctx = {
    location,
    session: {
      hook: async (name, callback) => {
        if (name === 'experimental.idle') contributed.idle = callback;
      },
      get: async ({ sessionID }) => {
        const info = sessions[sessionID];
        if (!info) throw new Error('Session not found');
        return { id: sessionID, location, time: {}, ...info };
      },
    },
    mcp: {
      transform: async (callback) => {
        contributed.mcp = callback;
      },
    },
    skill: {
      transform: async (callback) => {
        contributed.skill = callback;
      },
    },
    event: {
      subscribe: ({ signal }) => {
        subscriptions++;
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (broken) {
                broken = false;
                return;
              }
              if (queued.length) {
                yield queued.shift();
                continue;
              }
              await new Promise((done) => {
                wake = done;
                signal.addEventListener('abort', done, { once: true });
              });
            }
          },
        };
      },
    },
  };
  const emit = async (type, data, extra = {}) => {
    queued.push({ id: `evt_${queued.length}`, type, created: Date.now(), data, ...extra });
    wake?.();
    await pause(30);
  };
  // Ends the current subscription, as a dropped event stream would.
  const breakStream = async () => {
    broken = true;
    wake?.();
    await pause(1200);
  };
  return { ctx, emit, contributed, subscriptions: () => subscriptions, breakStream };
}

test('OpenCode 2 alerts on prompts still open after the delay, never on instant replies, and finishes roots only', async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2();
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    await emit('session.created', { sessionID: 'ses_root', location: { directory: '/project' } });
    await emit('session.created', {
      sessionID: 'ses_child',
      parentID: 'ses_root',
      location: { directory: '/project' },
    });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('permission.asked', {
      id: 'per_1',
      sessionID: 'ses_root',
      action: 'bash',
      resources: ['private command'],
    });
    await pause(PROMPT_WAIT);
    await emit('permission.replied', { sessionID: 'ses_root', requestID: 'per_1', reply: 'once' });
    // `opencode run` cancels a question form at once; nothing alerts.
    await emit('form.created', {
      form: {
        id: 'frm_1',
        sessionID: 'ses_root',
        title: 'private',
        metadata: { kind: 'question' },
      },
    });
    await emit('form.cancelled', { id: 'frm_1', sessionID: 'ses_root' });
    await emit('form.created', {
      form: {
        id: 'frm_2',
        sessionID: 'ses_root',
        title: 'private',
        metadata: { kind: 'question' },
      },
    });
    await pause(PROMPT_WAIT);
    await emit('form.replied', { id: 'frm_2', sessionID: 'ses_root', answer: { q0: 'private' } });
    // A subagent's prompt alerts in its own thread; its end closes it.
    await emit('session.execution.started', { sessionID: 'ses_child' });
    await emit('permission.asked', { id: 'per_2', sessionID: 'ses_child', action: 'edit' });
    await pause(PROMPT_WAIT);
    await emit('session.execution.interrupted', { sessionID: 'ses_child', reason: 'user' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.failed', {
      sessionID: 'ses_root',
      error: { message: 'private' },
    });
    await dispose();
    const root = records().filter((r) => r.session_id === 'ses_root');
    assert.deepEqual(
      root.map((r) => [r.hook_event_name, r.correlation, r.reason].filter(Boolean)),
      [
        ['PromptOpen', 'permission:per_1', 'permission'],
        ['PromptClose', 'permission:per_1'],
        ['PromptOpen', 'form:frm_2', 'question'],
        ['PromptClose', 'form:frm_2'],
        ['Finished'],
        ['Started'],
        ['SessionEnd'],
      ],
    );
    assert.deepEqual(
      records()
        .filter((r) => r.session_id === 'ses_child')
        .map((r) => r.hook_event_name),
      ['PromptOpen', 'SessionEnd'],
    );
    assert.ok(records().every((r) => r.cwd === '/project'));
    assert.equal(JSON.stringify(records()).includes('private'), false);
  }));

test('OpenCode 2 ignores other locations, archived runs and unknown sessions; looks up older sessions', async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2({
      ses_old: { parentID: undefined },
      ses_old_child: { parentID: 'ses_old' },
      ses_elsewhere: { location: { directory: '/elsewhere' } },
    });
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    // Another directory's instance of this plugin handles these.
    await emit('session.created', { sessionID: 'ses_other', location: { directory: '/other' } });
    await emit('session.execution.started', { sessionID: 'ses_other' });
    await emit('session.execution.succeeded', { sessionID: 'ses_other' });
    await emit('session.execution.succeeded', { sessionID: 'ses_elsewhere' });
    await emit('session.created', {
      sessionID: 'ses_ws',
      location: { directory: '/project', workspaceID: 'wrk_1' },
    });
    await emit('session.execution.succeeded', { sessionID: 'ses_ws' });
    // `opencode run --archived`: a scripted run alerts nothing.
    await emit('session.created', { sessionID: 'ses_ci', location: { directory: '/project' } });
    await emit('session.archived', { sessionID: 'ses_ci' });
    await emit('session.execution.started', { sessionID: 'ses_ci' });
    await emit('permission.asked', { id: 'per_ci', sessionID: 'ses_ci', action: 'bash' });
    await pause(PROMPT_WAIT);
    await emit('session.execution.succeeded', { sessionID: 'ses_ci' });
    // Unknown and global (MCP elicitation) sessions fail closed.
    await emit('session.execution.succeeded', { sessionID: 'ses_missing' });
    await emit('form.created', {
      form: { id: 'frm_g', sessionID: 'global', title: 'x', metadata: { kind: 'mcp-elicitation' } },
    });
    await pause(PROMPT_WAIT);
    // Sessions from before the plugin started are looked up.
    await emit('session.execution.succeeded', { sessionID: 'ses_old_child' });
    await emit('session.execution.succeeded', { sessionID: 'ses_old' });
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [['ses_old', 'Finished']],
    );
  }));

test('OpenCode 2 waits for background subagents before a finished alert', async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2();
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    await emit('session.created', { sessionID: 'ses_root', location: { directory: '/project' } });
    await emit('session.created', {
      sessionID: 'ses_bg',
      parentID: 'ses_root',
      location: { directory: '/project' },
    });
    await emit('session.created', {
      sessionID: 'ses_grandchild',
      parentID: 'ses_bg',
      location: { directory: '/project' },
    });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.started', { sessionID: 'ses_bg' });
    await emit('session.execution.started', { sessionID: 'ses_grandchild' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_bg' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_grandchild' });
    // The subagent's report wakes the root, which finishes again.
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await emit('session.deleted', { sessionID: 'ses_root' });
    await dispose();
    assert.deepEqual(
      records().map((r) => r.hook_event_name),
      ['Started', 'Finished', 'SessionEnd'],
    );
  }));

test('OpenCode 2 follows moved sessions and closes archived and deleted ones', async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2();
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    // Moved away: the destination's instance alerts from now on.
    await emit('session.created', { sessionID: 'ses_moved', location: { directory: '/project' } });
    await emit('session.moved', { sessionID: 'ses_moved', location: { directory: '/worktree' } });
    await emit('session.execution.succeeded', { sessionID: 'ses_moved' });
    // Moved here: this instance takes it over.
    await emit('session.created', { sessionID: 'ses_in', location: { directory: '/worktree' } });
    await emit('session.moved', { sessionID: 'ses_in', location: { directory: '/project' } });
    await emit('session.execution.succeeded', { sessionID: 'ses_in' });
    // Archived within the delay: the prompt never alerts.
    await emit('session.created', { sessionID: 'ses_arch', location: { directory: '/project' } });
    await emit('permission.asked', { id: 'per_a', sessionID: 'ses_arch', action: 'bash' });
    await emit('session.archived', { sessionID: 'ses_arch' });
    await pause(PROMPT_WAIT);
    // Archived after alerting: its alert closes.
    await emit('session.created', { sessionID: 'ses_late', location: { directory: '/project' } });
    await emit('permission.asked', { id: 'per_l', sessionID: 'ses_late', action: 'bash' });
    await pause(PROMPT_WAIT);
    await emit('session.archived', { sessionID: 'ses_late' });
    // Deleted sessions can no longer be looked up: their event's location decides.
    await emit(
      'session.deleted',
      { sessionID: 'ses_unknown' },
      { location: { directory: '/project' } },
    );
    await emit(
      'session.deleted',
      { sessionID: 'ses_foreign' },
      { location: { directory: '/other' } },
    );
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [
        ['ses_in', 'Finished'],
        ['ses_late', 'PromptOpen'],
        ['ses_late', 'SessionEnd'],
        ['ses_unknown', 'SessionEnd'],
      ],
    );
  }));

test('OpenCode 2 holds a finished alert for subagents of unseen parents and recovers from a broken stream', async (t) =>
  fixture(t, async ({ records }) => {
    const sessions = {
      ses_root: {},
      ses_mid: { parentID: 'ses_root' },
      ses_leaf: { parentID: 'ses_mid' },
      ses_gap: {},
    };
    const host = openCode2(sessions);
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    // Only the grandchild's start is seen; its parent is looked up.
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.started', { sessionID: 'ses_leaf' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    // A prompt is asked, then the stream drops: its reply and the session's
    // archiving are lost with the leaf's end.
    await emit('session.created', { sessionID: 'ses_gap', location: { directory: '/project' } });
    await emit('permission.asked', { id: 'per_gap', sessionID: 'ses_gap', action: 'bash' });
    await host.breakStream();
    sessions.ses_gap = { time: { archived: 1 } };
    await pause(PROMPT_WAIT);
    assert.equal(host.subscriptions(), 2);
    await emit('session.execution.succeeded', { sessionID: 'ses_gap' });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [
        ['ses_root', 'Started'],
        ['ses_root', 'Started'],
        ['ses_root', 'Finished'],
      ],
    );
  }));

test('OpenCode 2 closes an alert sent before a broken stream when its session ends after it', async (t) =>
  fixture(t, async ({ records }) => {
    const sessions = { ses_sent: {}, ses_child: { parentID: 'ses_root' }, ses_root: {} };
    const host = openCode2(sessions);
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    await emit('session.created', { sessionID: 'ses_sent', location: { directory: '/project' } });
    await emit('permission.asked', { id: 'per_sent', sessionID: 'ses_sent', action: 'bash' });
    await emit('session.created', {
      sessionID: 'ses_child',
      parentID: 'ses_root',
      location: { directory: '/project' },
    });
    await emit('permission.asked', { id: 'per_child', sessionID: 'ses_child', action: 'bash' });
    await pause(PROMPT_WAIT);
    // The stream drops: the replies and the archiving are lost with it.
    await host.breakStream();
    sessions.ses_sent = { time: { archived: 1 } };
    await emit('session.execution.succeeded', { sessionID: 'ses_sent' });
    await emit('session.execution.interrupted', { sessionID: 'ses_child' });
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [
        ['ses_sent', 'PromptOpen'],
        ['ses_child', 'PromptOpen'],
        ['ses_sent', 'SessionEnd'],
        ['ses_child', 'SessionEnd'],
      ],
    );
  }));

test("OpenCode 2 takes OpenCode's own account of background work before a finished alert", async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2();
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    assert.equal(typeof host.contributed.idle, 'function');
    await emit('session.created', { sessionID: 'ses_root', location: { directory: '/project' } });
    const turn = async (background) => {
      await emit('session.execution.started', { sessionID: 'ses_root' });
      host.contributed.idle({ sessionID: 'ses_root', background });
      await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    };
    // A subagent the adapter never saw (another location, a gap) still holds.
    await turn([{ kind: 'subagent', sessionID: 'ses_root', childSessionID: 'ses_x' }]);
    // A long-lived background shell does not.
    await turn([
      { kind: 'shell', sessionID: 'ses_root', shellID: 'sh', command: 'private dev server' },
    ]);
    await turn([]);
    await dispose();
    assert.deepEqual(
      records().map((r) => r.hook_event_name),
      ['Started', 'Finished', 'Started', 'Finished'],
    );
    assert.equal(JSON.stringify(records()).includes('private'), false);
  }));

test('OpenCode 2 keeps a background report across a slow lookup and joins it with its own tracking', async (t) =>
  fixture(t, async ({ records }) => {
    let release;
    const slow = new Promise((done) => {
      release = done;
    });
    const host = openCode2({ ses_old: {}, ses_child: { parentID: 'ses_old' } });
    const get = host.ctx.session.get;
    host.ctx.session.get = async (input) => {
      if (input.sessionID === 'ses_old') await slow;
      return get(input);
    };
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    // The idle hook runs while the start of this execution waits on a lookup.
    const started = emit('session.execution.started', { sessionID: 'ses_old' });
    host.contributed.idle({
      sessionID: 'ses_old',
      background: [{ kind: 'subagent', sessionID: 'ses_old', childSessionID: 'ses_x' }],
    });
    release();
    await started;
    await emit('session.execution.succeeded', { sessionID: 'ses_old' });
    // A descendant prompted on its own is not a background job of the root.
    await emit('session.execution.started', { sessionID: 'ses_child' });
    await emit('session.execution.started', { sessionID: 'ses_old' });
    host.contributed.idle({ sessionID: 'ses_old', background: [] });
    await emit('session.execution.succeeded', { sessionID: 'ses_old' });
    await emit('session.execution.succeeded', { sessionID: 'ses_child' });
    await emit('session.execution.started', { sessionID: 'ses_old' });
    host.contributed.idle({ sessionID: 'ses_old', background: [] });
    await emit('session.execution.succeeded', { sessionID: 'ses_old' });
    await dispose();
    assert.deepEqual(
      records().map((r) => r.hook_event_name),
      ['Started', 'Started', 'Started', 'Finished'],
    );
  }));

test('OpenCode 2 follows work across a move and archives sessions from before a restart', async (t) =>
  fixture(t, async ({ records }) => {
    const host = openCode2({ ses_before: { time: {} } });
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    // A root moved here while its subagent keeps working where it was.
    await emit('session.created', { sessionID: 'ses_root', location: { directory: '/elsewhere' } });
    await emit('session.created', {
      sessionID: 'ses_sub',
      parentID: 'ses_root',
      location: { directory: '/elsewhere' },
    });
    await emit('session.execution.started', { sessionID: 'ses_sub' });
    await emit('session.moved', { sessionID: 'ses_root', location: { directory: '/project' } });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_sub' });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    // Archived after a restart: looked up, then its thread closes.
    await emit('session.archived', { sessionID: 'ses_before' });
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [
        // The first execution of a session seen created has nothing to clear.
        ['ses_root', 'Started'],
        ['ses_root', 'Finished'],
        ['ses_before', 'SessionEnd'],
      ],
    );
  }));

test('OpenCode 2 owns only its own spelling of a path and splits idle reports by execution', async (t) =>
  fixture(t, async ({ root, records }) => {
    const real = join(root, 'project');
    const alias = join(root, 'alias');
    mkdirSync(real);
    symlinkSync(real, alias);
    const host = openCode2({}, { directory: real });
    const dispose = await OpenCode.setup(host.ctx);
    const { emit } = host;
    const busy = [{ kind: 'subagent', sessionID: 'ses_root', childSessionID: 'ses_x' }];
    const idle = (background) => host.contributed.idle({ sessionID: 'ses_root', background });
    // OpenCode keeps a location per spelling: the alias is another location's.
    await emit('session.created', { sessionID: 'ses_alias', location: { directory: alias } });
    await emit('session.execution.succeeded', { sessionID: 'ses_alias' });
    await emit('session.created', { sessionID: 'ses_root', location: { directory: real } });
    // A job's report taken in the same execution: its final word is idle.
    await emit('session.execution.started', { sessionID: 'ses_root' });
    idle(busy);
    idle([]);
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    // Still working at the end: held.
    await emit('session.execution.started', { sessionID: 'ses_root' });
    idle(busy);
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    // The next execution reported before this one's end was read: that report
    // is the next execution's, made after this end was created.
    await emit('session.execution.started', { sessionID: 'ses_root' });
    const ended = Date.now();
    await pause(5);
    idle(busy);
    await emit('session.execution.succeeded', { sessionID: 'ses_root' }, { created: ended });
    await emit('session.execution.started', { sessionID: 'ses_root' });
    await emit('session.execution.succeeded', { sessionID: 'ses_root' });
    await dispose();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name]),
      [
        ['ses_root', 'Finished'],
        ['ses_root', 'Started'],
        ['ses_root', 'Started'],
        ['ses_root', 'Finished'],
        ['ses_root', 'Started'],
      ],
    );
  }));

test('OpenCode 2 lets the instance of the exact path own a session when both spellings run', async (t) =>
  fixture(t, async ({ root, records }) => {
    const real = join(root, 'project');
    const alias = join(root, 'alias');
    mkdirSync(real);
    symlinkSync(real, alias);
    const exact = openCode2({}, { directory: alias });
    const other = openCode2({}, { directory: real });
    const disposeExact = await OpenCode.setup(exact.ctx);
    const disposeOther = await OpenCode.setup(other.ctx);
    for (const host of [exact, other]) {
      await host.emit('session.created', { sessionID: 'ses_one', location: { directory: alias } });
      await host.emit('session.execution.started', { sessionID: 'ses_one' });
      await host.emit('session.execution.succeeded', { sessionID: 'ses_one' });
    }
    await disposeExact();
    await disposeOther();
    assert.deepEqual(
      records().map((r) => [r.session_id, r.hook_event_name, r.cwd]),
      [['ses_one', 'Finished', alias]],
    );
  }));

test('OpenCode 2 contributes tools and the skill without replacing user entries', async (t) =>
  fixture(t, async () => {
    const host = openCode2();
    const dispose = await OpenCode.setup(host.ctx);
    assert.equal(OpenCode.id, 'greatping');
    assert.equal(typeof OpenCode.server, 'function');
    const servers = new Map();
    const editor = {
      get: (name) => servers.get(name),
      set: (name, value) => servers.set(name, value),
    };
    host.contributed.mcp(editor);
    const added = servers.get('greatping');
    assert.equal(added.type, 'local');
    assert.equal(added.command.at(-1), 'mcp');
    assert.equal(added.command[0], process.execPath);
    servers.set('greatping', { type: 'remote', url: 'user-managed' });
    host.contributed.mcp(editor);
    assert.equal(servers.get('greatping').url, 'user-managed');
    const skills = new Map();
    host.contributed.skill({
      get: (id) => skills.get(id),
      add: (skill) => skills.set(skill.id, skill),
    });
    const skill = skills.get('greatping');
    assert.equal(skill.name, 'greatping');
    assert.match(skill.description, /^Reach the user's phone/);
    assert.match(skill.path, /skills[\\/]greatping[\\/]SKILL\.md$/);
    assert.ok(skill.content.startsWith('\n# GreatPing') || skill.content.startsWith('# GreatPing'));
    assert.ok(!skill.content.includes('description:'));
    // A throwing editor must not disable the plugin.
    host.contributed.mcp({
      get: () => undefined,
      set: () => {
        throw new Error('invalid');
      },
    });
    await dispose();
    assert.equal(host.subscriptions(), 1);
  }));

test('native queue hands events still queued at shutdown to one ordered batch', async (t) =>
  fixture(t, async ({ root, records }) => {
    const log = join(root, 'events.ndjson');
    writeFileSync(
      join(root, 'cli.mjs'),
      `import {appendFileSync} from 'node:fs';
if (process.argv.includes('adapter-capabilities')) { console.log('opencode,pi,cursor,hook-batch'); process.exit(0); }
let text=''; for await (const c of process.stdin) text+=c;
const batch=process.argv.includes('--batch');
const after=process.argv[process.argv.indexOf('--after')+1];
if (!batch) await new Promise(r=>setTimeout(r,1500));
const alive=(pid)=>{try{process.kill(Number(pid),0);return true}catch{return false}};
if (batch) while (alive(after)) await new Promise(r=>setTimeout(r,20));
for (const line of text.trim().split('\\n')) appendFileSync(${JSON.stringify(log)},JSON.stringify({...JSON.parse(line),batch,after:batch?after:undefined})+'\\n');`,
    );
    const queue = events('opencode');
    queue.send({ hook_event_name: 'Started', session_id: 'run' });
    queue.send({
      hook_event_name: 'PromptOpen',
      session_id: 'run',
      correlation: 'c',
      reason: 'question',
    });
    queue.send({ hook_event_name: 'Finished', session_id: 'run' });
    await pause(300);
    const closing = Date.now();
    await queue.close();
    assert.ok(Date.now() - closing < 8500, 'shutdown flushes within its budget');
    const seen = records();
    assert.deepEqual(
      seen.map((r) => [r.hook_event_name, r.batch]),
      [
        ['Started', false],
        ['PromptOpen', true],
        ['Finished', true],
      ],
    );
    assert.match(seen[1].after, /^\d+$/, 'the batch names the hook it waits for');
    assert.ok(
      seen.every((r, i) => Number.isFinite(r.at) && (i === 0 || r.at >= seen[i - 1].at)),
      'events carry the order the queue took them in',
    );
    assert.equal(queue.close(), queue.close(), 'closing twice waits for the same shutdown');
    assert.ok(
      seen.every((r, i) => i === 0 || r.at > seen[i - 1].at),
      'times strictly increase within a queue',
    );
  }));

test('native queue asks its CLI at every start and stands in with the remembered answer', async (t) =>
  fixture(t, async ({ root }) => {
    const log = join(root, 'calls.log');
    const cli = join(root, 'cli.mjs');
    writeFileSync(
      cli,
      `import {appendFileSync} from 'node:fs';
if (process.argv.includes('adapter-capabilities')) {
  appendFileSync(${JSON.stringify(log)}, 'probe\\n');
  await new Promise(r=>setTimeout(r,800));
  console.log('opencode,pi,cursor,hook-batch');
} else {
  for await (const c of process.stdin);
  appendFileSync(${JSON.stringify(log)}, (process.argv.includes('--batch') ? 'batch' : 'single') + '\\n');
}`,
    );
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    const remembered = join(root, 'greatping/plugins/pi.capabilities.json');
    const key = JSON.stringify(
      [process.execPath, cli].map((part) => `${part}@${statSync(part).mtimeMs}`),
    );
    // Stopping before this start's answer: the remembered one stands in.
    writeFileSync(remembered, JSON.stringify({ key, batch: false }));
    let queue = events('pi');
    queue.send({ hook_event_name: 'Started', session_id: 's' });
    queue.send({ hook_event_name: 'Finished', session_id: 's' });
    await queue.close();
    for (let i = 0; i < 100 && calls().filter((c) => c !== 'probe').length < 2; i++)
      await pause(20);
    // The probe runs beside the first delivery: their lines can come in either order.
    assert.deepEqual(calls().sort(), ['probe', 'single', 'single']);
    // The answer that came later is remembered for the next start.
    for (let i = 0; i < 100 && JSON.parse(readFileSync(remembered, 'utf8')).batch !== true; i++)
      await pause(20);
    assert.equal(JSON.parse(readFileSync(remembered, 'utf8')).batch, true);
    // Written whole, never through a half-written file another host could read.
    assert.deepEqual(
      readdirSync(dirname(remembered)).filter((name) => name.endsWith('.tmp')),
      [],
    );
    queue = events('pi');
    queue.send({ hook_event_name: 'Started', session_id: 's' });
    queue.send({ hook_event_name: 'Finished', session_id: 's' });
    await queue.close();
    for (let i = 0; i < 100 && !calls().includes('batch'); i++) await pause(20);
    assert.equal(calls().filter((c) => c === 'probe').length, 2, 'every start asks again');
    assert.ok(calls().includes('batch'));
  }));

test('native queue fails open for missing settings and honours session opt-out', async (t) =>
  fixture(t, async ({ root, records }) => {
    const before = process.env.GREATPING_DISABLE;
    process.env.GREATPING_DISABLE = '1';
    const queue = events('pi');
    queue.send({ hook_event_name: 'Finished', session_id: 'session' });
    await queue.close();
    assert.deepEqual(records(), []);
    if (before === undefined) delete process.env.GREATPING_DISABLE;
    else process.env.GREATPING_DISABLE = before;
    rmSync(join(root, 'greatping/plugins/pi.json'));
    const unconfigured = events('pi');
    unconfigured.send({ hook_event_name: 'Finished', session_id: 'session' });
    await unconfigured.close();
    assert.deepEqual(records(), []);
  }));

test('native MCP cancellation reaches the runtime before the child is stopped', async (t) =>
  fixture(t, async ({ records }) => {
    const controller = new AbortController();
    const result = mcp(
      'pi',
      'tools/call',
      { name: 'ask_user', arguments: { question: 'fixture', timeoutSeconds: 10 } },
      { signal: controller.signal },
    );
    const rejected = assert.rejects(result, /cancelled/);
    for (let i = 0; i < 100 && !records().some((r) => r.method === 'tools/call'); i++)
      await new Promise((done) => setTimeout(done, 25));
    assert.ok(
      records().some((r) => r.method === 'tools/call'),
      'MCP tool request reached runtime',
    );
    controller.abort();
    await rejected;
    assert.equal(
      records().find((r) => r.method === 'notifications/cancelled')?.params.requestId,
      2,
    );
  }));

test('native MCP gives a runtime that never starts its own deadline, not the answer time', async (t) =>
  fixture(t, async ({ root }) => {
    writeFileSync(join(root, 'cli.mjs'), 'process.stdin.resume(); setInterval(() => {}, 1000);\n');
    const started = Date.now();
    await assert.rejects(
      mcp(
        'pi',
        'tools/call',
        { name: 'ask_user', arguments: { question: 'fixture', timeoutSeconds: 60 } },
        { startupMs: 300 },
      ),
      /cancelled/,
    );
    assert.ok(Date.now() - started < 5000);
  }));

test('OpenCode suppresses completion when a late session lookup overlaps an error', async (t) =>
  fixture(t, async ({ records }) => {
    let finishLookup;
    const lookup = new Promise((done) => {
      finishLookup = done;
    });
    const plugin = await OpenCode.server({
      directory: '/project',
      client: { session: { get: () => lookup } },
    });
    const emit = (type, properties) => plugin.event({ event: { type, properties } });
    await emit('session.status', { sessionID: 'existing', status: { type: 'busy' } });
    const idle = emit('session.idle', { sessionID: 'existing' });
    await emit('session.error', { sessionID: 'existing' });
    finishLookup({ data: { id: 'existing' } });
    await idle;
    await plugin.dispose();
    assert.equal(
      records().some((r) => r.hook_event_name === 'Finished'),
      false,
    );
    assert.equal(
      records().some((r) => r.hook_event_name === 'SessionEnd'),
      true,
    );
  }));

// This drives the built CLI and its actual MCP SDK, not a server that merely
// records receipt of notifications/cancelled. No hosted service is contacted.
async function runtimeFixture(t, mode, action) {
  const cli = fileURLToPath(new URL('../apps/cli/dist/index.js', import.meta.url));
  assert.ok(existsSync(cli), `${cli} is missing: run pnpm -F greatping build first`);
  const root = mkdtempSync(join(tmpdir(), 'greatping real native cancellation '));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  const resolver = fileURLToPath(new URL('../apps/cli/test/ts-resolve.mjs', import.meta.url));
  const account = new URL('../apps/cli/test/fixtures/account.mjs', import.meta.url).href;
  const { spawnSync } = await import('node:child_process');
  const paired = spawnSync(
    process.execPath,
    [
      '--experimental-transform-types',
      '--no-warnings',
      '--import',
      resolver,
      '--input-type=module',
      '-e',
      `import {pairedConfig} from ${JSON.stringify(account)};console.log(JSON.stringify(pairedConfig('https://api.greatping.com')));`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(paired.status, 0, paired.stderr);
  mkdirSync(join(root, 'greatping/plugins'), { recursive: true });
  writeFileSync(join(root, 'greatping/config.json'), paired.stdout, { mode: 0o600 });
  const log = join(root, 'events.ndjson');
  const preload = join(root, 'fetch.mjs');
  writeFileSync(
    preload,
    `import {appendFileSync} from 'node:fs';
const record=(event)=>appendFileSync(${JSON.stringify(log)},JSON.stringify({event,at:Date.now()})+'\\n');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
globalThis.fetch=async(url,init)=>{
 const path=new URL(url).pathname;
 if(path==='/v1/manifests') return Response.json({manifests:[]});
 if(path==='/v1/requests'&&init.method==='POST') {
  record('creating');await delay(2500);record('created');
  return Response.json({id:'owned-question',status:'pending',expiresAt:Date.now()+60000});
 }
 if(path==='/v1/requests/owned-question/cancel') {
  record('cancelling');await delay(1200);record('cancel-complete');
  return ${mode === 'failure' ? "Response.json({error:{code:'fixture-failed'}},{status:503})" : 'new Response(null,{status:204})'};
 }
 throw Error('unexpected offline fixture route');
};`,
  );
  writeFileSync(
    join(root, 'greatping/plugins/pi.json'),
    JSON.stringify({
      version: 1,
      launcher: { command: process.execPath, args: ['--import', preload, cli] },
      finished: true,
      alerts: ['questions', 'permissions', 'tool-input'],
    }),
  );
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  try {
    await action({ records });
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
}

for (const mode of ['success', 'failure'])
  test(`native cancellation waits for real delayed CLI creation and withdrawal (${mode})`, async (t) =>
    runtimeFixture(t, mode, async ({ records }) => {
      const controller = new AbortController();
      let complete = false;
      const operation = mcp(
        'pi',
        'tools/call',
        {
          name: 'ask_user',
          arguments: {
            question: 'Offline synthetic cancellation check',
            timeoutSeconds: 10,
          },
        },
        { signal: controller.signal },
      );
      const rejected = assert.rejects(
        operation.finally(() => {
          complete = true;
        }),
        mode === 'success' ? /request was cancelled\.$/ : /withdrawal could not be confirmed/,
      );
      for (let i = 0; i < 200 && !records().some((r) => r.event === 'creating'); i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        records().some((r) => r.event === 'creating'),
        'real CLI began question creation',
      );
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.equal(complete, false, 'CLI must stay alive while the request ID is still unknown');
      await rejected;
      assert.deepEqual(
        records().map((r) => r.event),
        ['creating', 'created', 'cancelling', 'cancel-complete'],
      );
    }));

test('native cancellation ignores acknowledgement for another request and bounds runtime failure recovery', async (t) =>
  fixture(t, async ({ root, records }) => {
    writeFileSync(
      join(root, 'cli.mjs'),
      `import {appendFileSync} from 'node:fs';import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{
 const p=JSON.parse(line);
 if(p.method==='initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{capabilities:{experimental:{'greatping/cancellation':{version:1,timeoutMs:250}}}}}));
 if(p.method==='tools/call') appendFileSync(${JSON.stringify(join(root, 'events.ndjson'))},line+'\\n');
 if(p.method==='notifications/cancelled') console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/greatping/cancellation',params:{requestId:999,confirmed:true}}));
});`,
    );
    const controller = new AbortController();
    const operation = mcp(
      'pi',
      'tools/call',
      { name: 'ask_user', arguments: { question: 'fixture', timeoutSeconds: 10 } },
      { signal: controller.signal },
    );
    const rejected = assert.rejects(operation, /withdrawal could not be confirmed/);
    for (let i = 0; i < 200 && !records().length; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(records().length, 1);
    controller.abort();
    await rejected;
  }));

/** Loads the built Pi package beside a stand-in for the host's pi-ai module. */
async function loadPi(root) {
  const dir = join(root, 'pi-package');
  const { cpSync } = await import('node:fs');
  cpSync(new URL('../plugins/pi/greatping', import.meta.url), dir, { recursive: true });
  const stub = join(dir, 'node_modules/@earendil-works/pi-ai');
  mkdirSync(stub, { recursive: true });
  writeFileSync(
    join(stub, 'package.json'),
    '{"name":"@earendil-works/pi-ai","type":"module","main":"index.js"}',
  );
  writeFileSync(join(stub, 'index.js'), 'export const Type = { Unsafe: (schema) => schema };\n');
  writeFileSync(
    join(root, 'cli.mjs'),
    `${readFileSync(join(root, 'cli.mjs'), 'utf8').replace(
      "if (p.method==='tools/call')",
      "if (p.method==='tools/list') console.log(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{tools:[]}}));\n    if (p.method==='tools/call')",
    )}`,
  );
  const { pathToFileURL } = await import('node:url');
  const module = await import(`${pathToFileURL(join(dir, 'index.js')).href}?${Math.random()}`);
  const handlers = new Map();
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    registerTool: () => {},
  };
  await module.default(pi);
  let session = 'pi-session';
  const ctx = { cwd: '/project', sessionManager: { getSessionId: () => session } };
  const emit = async (name, event = {}) => {
    await handlers.get(name)?.(event, ctx);
    await pause(20);
  };
  return { emit, handlers, setSession: (id) => (session = id) };
}

test('Pi 1.x maps dialog kinds, waits out instant answers and honours aborts', async (t) =>
  fixture(t, async ({ root, records }) => {
    delete globalThis[Symbol.for('greatping.pi.nested')];
    delete process.env.GREATPING_PI_PARENT;
    const { emit } = await loadPi(root);
    assert.equal(
      process.env.GREATPING_PI_PARENT,
      String(process.pid),
      'children of this Pi are marked',
    );
    await emit('agent_start');
    for (const kind of ['confirm', 'select', 'custom']) {
      await emit('ui_prompt_start', { reason: 'ui_prompt', kind, title: 'private title' });
      await pause(PROMPT_WAIT);
      await emit('ui_prompt_end', { reason: 'ui_prompt', kind });
    }
    // Answered at once (an extension that decides itself): no alert.
    await emit('ui_prompt_start', { reason: 'ui_prompt', kind: 'confirm' });
    await emit('ui_prompt_end', { reason: 'ui_prompt', kind: 'confirm' });
    await emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await emit('agent_settled', { aborted: false });
    // An aborted response is not a finished one.
    await emit('agent_start');
    await emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await emit('agent_settled', { aborted: true });
    // A reload keeps the session; leaving it for another ends its thread.
    await emit('session_shutdown', { reason: 'new' });
    const seen = records().map((r) => [r.hook_event_name, r.reason].filter(Boolean));
    assert.deepEqual(seen, [
      ['Started'],
      ['PromptOpen', 'permission'],
      ['PromptClose'],
      ['PromptOpen', 'question'],
      ['PromptClose'],
      ['PromptOpen', 'input'],
      ['PromptClose'],
      ['Finished'],
      ['Started'],
      ['SessionEnd'],
      ['SessionEnd'],
    ]);
    assert.equal(JSON.stringify(records()).includes('private'), false);
  }));

test('Pi started inside a Pi agent leaves alerts to its parent, across reloads', async (t) =>
  fixture(t, async ({ root, records }) => {
    delete globalThis[Symbol.for('greatping.pi.nested')];
    // A running parent Pi (any live process other than this one).
    process.env.GREATPING_PI_PARENT = String(process.ppid);
    try {
      let pi = await loadPi(root);
      await pi.emit('agent_start');
      await pi.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
      await pi.emit('agent_settled', { aborted: false });
      await pi.emit('session_shutdown', { reason: 'new' });
      pi = await loadPi(root);
      await pi.emit('agent_start');
      await pi.emit('agent_settled', { aborted: false });
      await pi.emit('session_shutdown', { reason: 'quit' });
      assert.deepEqual(records(), []);
    } finally {
      delete globalThis[Symbol.for('greatping.pi.nested')];
      delete process.env.GREATPING_PI_PARENT;
    }
  }));

test('Pi reload keeps the session and an idle quit of an unused session closes nothing', async (t) =>
  fixture(t, async ({ root, records }) => {
    delete globalThis[Symbol.for('greatping.pi.nested')];
    delete globalThis[Symbol.for('greatping.pi.used')];
    delete process.env.GREATPING_PI_PARENT;
    const pi = await loadPi(root);
    await pi.emit('agent_start');
    await pi.emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await pi.emit('agent_settled', { aborted: false });
    await pi.emit('session_shutdown', { reason: 'reload' });
    // The reloaded extension still knows the session ran a turn.
    const reloaded = await loadPi(root);
    await reloaded.emit('session_shutdown', { reason: 'new' });
    // Quitting after a turn (`pi -p`) is an exit, not the user leaving.
    const quit = await loadPi(root);
    await quit.emit('agent_start');
    await quit.emit('agent_settled', { aborted: true });
    await quit.emit('session_shutdown', { reason: 'quit' });
    const idle = await loadPi(root);
    await idle.emit('session_shutdown', { reason: 'quit' });
    assert.deepEqual(
      records().map((r) => r.hook_event_name),
      ['Started', 'Finished', 'SessionEnd', 'Started', 'SessionEnd', 'SessionExit'],
    );
    delete process.env.GREATPING_PI_PARENT;
  }));

test('Pi closes overlapping dialogs one at a time and finishes only when none is open', async (t) =>
  fixture(t, async ({ root, records }) => {
    delete globalThis[Symbol.for('greatping.pi.nested')];
    delete process.env.GREATPING_PI_PARENT;
    const { emit } = await loadPi(root);
    await emit('agent_start');
    // A second dialog asks while the first waits: the second's end must not
    // forget the first, and the turn is not finished meanwhile.
    await emit('ui_prompt_start', { reason: 'ui_prompt', kind: 'confirm' });
    await emit('ui_prompt_start', { reason: 'ui_prompt', kind: 'select' });
    await pause(PROMPT_WAIT);
    const opens = () => records().filter((r) => r.hook_event_name === 'PromptOpen');
    for (let i = 0; i < 100 && opens().length < 2; i++) await pause(20);
    const opened = opens();
    assert.deepEqual(
      opened.map((r) => r.reason),
      ['permission', 'question'],
    );
    await emit('ui_prompt_end', { reason: 'ui_prompt', kind: 'select' });
    await emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await emit('agent_settled', { aborted: false });
    await pause(200);
    assert.equal(
      records().some((r) => r.hook_event_name === 'Finished'),
      false,
      'a dialog is still open',
    );
    await emit('ui_prompt_end', { reason: 'ui_prompt', kind: 'confirm' });
    const closings = () => records().filter((r) => r.hook_event_name === 'PromptClose');
    for (let i = 0; i < 100 && closings().length < 2; i++) await pause(20);
    const closed = closings();
    assert.deepEqual(
      closed.map((r) => r.correlation),
      [opened[1].correlation, opened[0].correlation],
      'newest first, each its own',
    );
    await emit('agent_start');
    await emit('message_end', { message: { role: 'assistant', stopReason: 'stop' } });
    await emit('agent_settled', { aborted: false });
    const finished = () => records().filter((r) => r.hook_event_name === 'Finished');
    for (let i = 0; i < 100 && finished().length < 1; i++) await pause(20);
    assert.equal(finished().length, 1);
  }));

test('OpenCode 1.x forgets the oldest sessions, never one that is working, and looks them up again', async (t) =>
  fixture(t, async ({ records }) => {
    const before = process.env.KILOCODE_VERSION;
    process.env.KILOCODE_VERSION = '7.9.2';
    t.after(() => {
      if (before === undefined) delete process.env.KILOCODE_VERSION;
      else process.env.KILOCODE_VERSION = before;
    });
    const lookups = [];
    const plugin = Kilo.server({
      directory: '/project',
      client: {
        session: {
          get: async ({ path }) => {
            lookups.push(path.id);
            return { data: {} };
          },
        },
      },
    });
    const emit = (type, properties) => plugin.event({ event: { type, properties } });
    // A working session first, then far more sessions than are remembered.
    await emit('session.created', { info: { id: 'working' } });
    await emit('session.status', { sessionID: 'working', status: { type: 'busy' } });
    for (let n = 0; n < 5000; n++) await emit('session.created', { info: { id: `s${n}` } });
    lookups.length = 0;
    // Known: no lookup. Forgotten (the oldest): looked up once, then known again.
    await emit('session.status', { sessionID: 's4999', status: { type: 'busy' } });
    await emit('session.status', { sessionID: 's0', status: { type: 'busy' } });
    await emit('session.status', { sessionID: 'working', status: { type: 'busy' } });
    assert.deepEqual(lookups, ['s0']);
    await plugin.dispose();
    assert.ok(records().some((r) => r.session_id === 's0' && r.hook_event_name === 'Started'));
  }));

test('the probe of a native runtime never keeps its host running, and its answer is written whole', async (t) =>
  fixture(t, async ({ root }) => {
    const cli = join(root, 'cli.mjs');
    writeFileSync(
      cli,
      `if (process.argv.includes('adapter-capabilities')) await new Promise(() => {});
else for await (const c of process.stdin);`,
    );
    const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout');
    const before = timeouts().length;
    const queue = events('pi');
    // The deadline that stops a hung probe is not what holds the process open.
    assert.equal(timeouts().length, before);
    await queue.close();
  }));

test('the DeepSeek browser script reads the page once after a burst of changes, not on every frame', async () => {
  const source = readFileSync(
    new URL('../plugins/deepseek-harness/greatping/browser.js', import.meta.url),
    'utf8',
  );
  let reads = 0;
  let changed;
  const none = () => {};
  const context = vm.createContext({
    document: {
      documentElement: {},
      visibilityState: 'visible',
      querySelectorAll: () => {
        reads++;
        return [];
      },
      addEventListener: none,
    },
    window: { addEventListener: none },
    crypto: { randomUUID: () => 'tab' },
    fetch: async () => ({}),
    AbortSignal,
    Date,
    setTimeout,
    setInterval: () => 0,
    // Frames come at once here: whatever waits is the script's own doing.
    requestAnimationFrame: (callback) => setImmediate(callback),
    MutationObserver: class {
      constructor(callback) {
        changed = callback;
      }
      observe() {}
    },
  });
  vm.runInContext(source, context);
  await pause(400);
  const first = reads;
  assert.ok(first >= 1, 'it reads the page when it starts');
  // Streamed output changes the page constantly.
  for (let n = 0; n < 500; n++) changed([]);
  await pause(60);
  assert.equal(reads, first, 'nothing is read while the changes keep coming');
  await pause(400);
  assert.equal(reads, first + 1, 'one read follows the burst');
});
