#!/usr/bin/env node
// DSH Web against an OpenAI-compatible localhost fixture and a recording
// transport for the real GreatPing CLI. No provider account or push service.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { qualifiedVersion } from '../plugins/deepseek-harness/greatping/index.js';
import { cli, recordingLauncher } from './native-host-fixture.mjs';

const { DSH_BIN, DSH_PLAYWRIGHT, DSH_BROWSER, DSH_CAPTURE_FILE, DSH_DEBUG_FIXTURE } = process.env;
assert(
  DSH_BIN && DSH_PLAYWRIGHT,
  'Set DSH_BIN to npm dsh and DSH_PLAYWRIGHT to playwright-core/index.mjs.',
);
const dsh = resolve(DSH_BIN);
const { chromium } = await import(pathToFileURL(resolve(DSH_PLAYWRIGHT)).href);
const temporary = mkdtempSync(join(tmpdir(), 'greatping-dsh-'));
const home = join(temporary, 'home');
const dshHome = join(home, '.dsh');
const workspace = join(temporary, 'project');
const documents = join(home, 'Documents');
const config = join(home, '.config');
const gp = join(config, 'greatping');
const auditFile = join(temporary, 'audit.ndjson');
const cancelFile = join(temporary, 'cancel');
const fixtureKey = 'fixture-only-local-model';
const textMarker = 'dsh-private-prompt-marker';
const markerPattern = /fixture-(finish|error|allow|deny|cancel|quick|headless|disabled|background)/;
const allowTool = Promise.withResolvers();
const fixtureFile = join(
  documents,
  'deepseek-harness',
  'default-workspace',
  'fixture-private-file',
);
const calls = [];
const events = [];
const requests = [];
const children = new Set();
let browser;
let web;
let page;

const env = {
  // Do not inherit provider keys, external proxies, CLI settings or NODE_OPTIONS.
  PATH: '/usr/bin:/bin',
  HOME: home,
  USERPROFILE: home,
  TMPDIR: temporary,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  DSH_HOME: dshHome,
  DSH_AGENTS_HOME: join(home, '.agents'),
  DSH_TELEMETRY_DISABLED: '1',
  DSH_PERMISSION_MODE: 'read-only',
  FIXTURE_MODEL_KEY: fixtureKey,
  NODE_USE_ENV_PROXY: '1',
  HTTP_PROXY: 'http://127.0.0.1:9',
  HTTPS_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost',
  CI: '1',
  NO_COLOR: '1',
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(test, label, timeout = 15000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = await test();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function start(args, extra = {}) {
  const child = spawn(process.execPath, [dsh, ...args], {
    env: { ...env, ...extra },
    cwd: workspace,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  children.add(child);
  child.once('close', () => children.delete(child));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout = (stdout + chunk).slice(-65536);
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-65536);
  });
  return {
    child,
    closed,
    stdout: () => stdout,
    diagnostic: () =>
      (stdout + stderr).replace(/\btoken=[^\s&]+/g, 'token=[fixture token]').slice(-8192),
  };
}

async function webUrl(host) {
  return until(
    () => {
      if (host.child.exitCode !== null) throw new Error(host.diagnostic());
      return /https?:\/\/127\.0\.0\.1:\d+\/[^\s]*token=[^\s]+/.exec(host.stdout())?.[0];
    },
    'the local DSH Web entry URL',
    45000,
  ).catch((error) => {
    throw new Error(`${error.message}\n${host.diagnostic()}`);
  });
}

function stream(res, model, delta, finish) {
  const frame = (choices, extra = {}) =>
    `data: ${JSON.stringify({
      id: 'fixture',
      model,
      created: 1,
      object: 'chat.completion.chunk',
      choices,
      ...extra,
    })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(frame([{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }]));
  res.write(frame([{ index: 0, delta: {}, finish_reason: finish }]));
  res.write(frame([], { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  res.end('data: [DONE]\n\n');
}
const fixture = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    assert.equal(req.headers.authorization, `Bearer ${fixtureKey}`);
    const messages = body.messages;
    const last = messages.findLastIndex(
      (message) => message.role === 'user' && markerPattern.test(JSON.stringify(message.content)),
    );
    const marker = markerPattern.exec(JSON.stringify(messages[last]?.content))?.[1];
    requests.push(marker);
    if (marker === 'error') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: textMarker, type: 'invalid_request_error' } }));
      return;
    }
    if (
      ['allow', 'deny', 'cancel', 'quick', 'headless'].includes(marker) &&
      !messages.slice(last + 1).some((message) => message.role === 'tool')
    ) {
      assert(body.tools.some((tool) => tool.function.name === 'bash'));
      if (marker === 'allow') await allowTool.promise;
      stream(
        res,
        body.model,
        {
          tool_calls: [
            {
              index: 0,
              id: `fixture-${marker}`,
              type: 'function',
              function: {
                name: 'bash',
                arguments: JSON.stringify({
                  command: "printf '%s' fixture > fixture-private-file",
                  description: textMarker,
                  sandbox_permissions: 'workspace-write',
                  justification: textMarker,
                }),
              },
            },
          ],
        },
        'tool_calls',
      );
    } else {
      stream(res, body.model, { content: `fixture complete ${marker}` }, 'stop');
    }
  } catch {
    res.writeHead(500).end();
  }
});
const auditPlugin = `
  import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
  export const inject = ['agents'];
  export function apply(ctx) {
    let awaitingApproval;
    const cancelFile = ${JSON.stringify(cancelFile)};
    const write = (session, type, data) =>
      appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify({
        session: { id: session.id, header: { origin: session.header.origin } }, type, data,
      }) + '\\n');
    ctx.on('session/event', (session, event) => {
      const { type, data } = event;
      if (type === 'turn/start') write(session, type, { turn: data.turn });
      if (type === 'turn/end') write(session, type, { turn: data.turn, reason: { kind: data.reason.kind } });
      if (type === 'approval/asked') {
        awaitingApproval = session.id;
        write(session, type, { id: data.id });
      }
      if (type === 'approval/decided') {
        awaitingApproval = undefined;
        write(session, type, { id: data.id, outcome: data.outcome });
      }
    }, { global: true });
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') write(agent.session, 'agent/status', { status });
    }, { global: true });
    // The approval card replaces the composer's Stop button in this release.
    // Drive the real Agent cancel operation from the fixture only.
    const timer = setInterval(() => {
      if (!awaitingApproval || !existsSync(cancelFile)) return;
      unlinkSync(cancelFile);
      ctx.agents.get(awaitingApproval)?.cancel({ kind: 'user' });
    }, 50);
    timer.unref();
    ctx.effect(() => () => clearInterval(timer));
  }
`;

// Redact IDs deterministically, retaining the real event vocabulary and pairings.
function normalize(records) {
  const id = (value) => {
    const h = createHash('sha256').update(value).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  return records.map(({ session, type, data }) => ({
    session: { ...session, id: `session-${id(session.id)}` },
    type,
    data: data.id ? { ...data, id: id(data.id) } : data,
  }));
}

try {
  for (const dir of [home, workspace, documents]) mkdirSync(dir, { recursive: true });
  const launcher = recordingLauncher(temporary, config, env, { dsh });
  function invoke(args, expected = 0) {
    const child = spawnSync(launcher.command, [cli, ...args], {
      env,
      cwd: workspace,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(child.status, expected, child.stderr || child.stdout);
    return child;
  }
  const launch = invoke(['setup', 'deepseek', '--yes']);
  assert.match(launch.stderr, /dsh web --patch/);
  invoke(['setup', 'deepseek-harness', '--yes']);
  const registered = join(gp, 'adapters', 'deepseek-harness', 'cordis.patch.yml');
  const status = JSON.parse(invoke(['status', '--json'], 1).stdout);
  const integration = status.integrations.find(({ id }) => id === 'deepseek-harness');
  assert.deepEqual(integration.coverage, {
    question: 'unsupported',
    permission: 'on',
    input: 'unsupported',
    finished: 'on',
    error: 'on',
  });
  assert.equal(integration.mcp, false);
  assert.equal(integration.skill, false);
  const installedOverlay = readFileSync(registered, 'utf8');
  const baseline = launcher.hooks().length;
  launcher.pair();
  const refreshHooks = () => {
    const records = launcher.hooks().slice(baseline);
    events.splice(0, events.length, ...records.filter((record) => record.event));
    calls.splice(0, calls.length, ...records.filter((record) => record.probe));
  };
  const version = spawnSync(process.execPath, [dsh, '--version'], {
    env,
    cwd: workspace,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), qualifiedVersion);
  await new Promise((done) => fixture.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${fixture.address().port}`;
  const audit = join(temporary, 'audit.mjs');
  writeFileSync(audit, auditPlugin);
  const observed = () =>
    readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const patch = join(temporary, 'cordis.patch.yml');
  writeFileSync(
    patch,
    [
      '- id: session-title-llm',
      '  disabled: true',
      '- id: llm-pi-ai',
      '  config:',
      `    providers: ${JSON.stringify({
        fixture: {
          api: 'openai-completions',
          baseURL: `${endpoint}/v1`,
          apiKeyEnv: 'FIXTURE_MODEL_KEY',
          models: [{ id: 'fixture-model' }],
        },
      })}`,
      '- id: agent-default-model',
      '  config: { provider: fixture, model: fixture-model }',
      // DSH asks macOS for the real Documents folder even with HOME overridden.
      '- id: workspace-controller',
      `  config: { documentsDirectory: ${JSON.stringify(documents)} }`,
      '- insert:',
      `    - { id: fixture-audit, name: ${JSON.stringify(pathToFileURL(audit).href)} }`,
      installedOverlay,
    ].join('\n'),
  );

  const webArgs = ['web', '--patch', patch, '--no-open', '--port', '0'];
  web = start(webArgs);
  const url = await webUrl(web);
  browser = await chromium.launch({
    ...(DSH_BROWSER ? { executablePath: resolve(DSH_BROWSER) } : {}),
    env: {
      ...env,
      // Browser instrumentation must not use the real Chrome profile.
      CHROME_LOG_FILE: join(temporary, 'browser.log'),
    },
    args: ['--proxy-server=http://127.0.0.1:9'],
  });
  page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: 'en-US' });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) =>
    errors.push(error.message.replace(/token=[^\s&]+/g, 'token=[fixture token]')),
  );
  let views = 0;
  page.on('response', (response) => {
    if (
      new URL(response.url()).pathname === '/_greatping/preview/view' &&
      response.status() === 204
    )
      views++;
  });
  await page.goto(url);
  await page
    .getByRole('dialog', { name: 'Preview Notice' })
    .getByRole('button', { name: 'Continue' })
    .click();
  const composer = page.locator('[data-composer-input][contenteditable="true"]').last();
  await composer.waitFor({ timeout: 15000 });
  await until(() => views, 'the browser observer and owner-only route');
  await until(() => {
    refreshHooks();
    return calls.length;
  }, 'the native CLI capability probe');
  const panel = page.locator('[data-approval-key]');
  const received = (start, kind) => {
    refreshHooks();
    return events.slice(start).find(({ event }) => event.hook_event_name === kind);
  };
  async function submit(marker) {
    refreshHooks();
    const start = events.length;
    await composer.fill(`fixture-${marker} ${textMarker}`);
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await until(() => requests.includes(marker), `the model request for ${marker}`);
    return start;
  }

  let startAt = await submit('finish');
  await until(() => received(startAt, 'Finished'), 'successful idle turn');
  assert.deepEqual(
    events.slice(startAt).map(({ event }) => event.hook_event_name),
    ['Started', 'Finished'],
  );
  startAt = await submit('error');
  await until(() => received(startAt, 'Error'), 'failed turn');
  assert.deepEqual(
    events.slice(startAt).map(({ event }) => event.hook_event_name),
    ['Started', 'Error'],
  );
  for (const decision of ['allow', 'deny', 'cancel', 'quick']) {
    startAt = await submit(decision);
    if (decision === 'allow') {
      await page.getByRole('button', { name: 'Account menu', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
      await settings.waitFor();
      allowTool.resolve();
      await panel.waitFor({ state: 'attached' });
      await sleep(1800);
      assert(!received(startAt, 'PromptOpen'), 'an approval behind Settings must not alert');
      await settings.getByRole('button', { name: 'Close', exact: true }).click();
    }
    await panel.waitFor({ timeout: 15000 });
    if (decision !== 'quick')
      await until(() => received(startAt, 'PromptOpen'), `the displayed approval for ${decision}`);
    if (decision === 'allow') await panel.getByRole('button', { name: 'Allow once' }).click();
    else if (decision === 'cancel') writeFileSync(cancelFile, '');
    else await panel.getByRole('button', { name: 'Reject', exact: true }).click();
    await panel.waitFor({ state: 'hidden', timeout: 15000 });
    await until(
      () => received(startAt, decision === 'cancel' ? 'SessionEnd' : 'Finished'),
      `end of ${decision}`,
    );
    const segment = events.slice(startAt).map(({ event }) => event);
    const open = segment.filter((event) => event.hook_event_name === 'PromptOpen');
    const close = segment.filter((event) => event.hook_event_name === 'PromptClose');
    assert.equal(open.length, decision === 'quick' ? 0 : 1);
    assert.equal(close.length, open.length);
    if (open.length) {
      assert.equal(open[0].reason, 'permission');
      assert.equal(close[0].correlation, open[0].correlation);
      assert(open[0].at < close[0].at);
    }
    if (decision === 'allow') {
      assert.equal(readFileSync(fixtureFile, 'utf8'), 'fixture');
      rmSync(fixtureFile);
    } else assert.throws(() => readFileSync(fixtureFile), { code: 'ENOENT' });
  }

  // A background turn in a previously watched session must stay silent
  // immediately. Drive visibility deterministically because focus changes
  // across new targets vary in headless Chromium.
  const beforeBackground = events.length;
  const backgroundRecordStart = observed().length;
  await composer.fill(`fixture-background ${textMarker}`);
  await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/_greatping/preview/view' &&
        response.request().headers()['x-greatping-visible'] === '0' &&
        response.status() === 204,
    ),
    page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    }),
  ]);
  await page
    .getByRole('button', { name: 'Send message', exact: true })
    .evaluate((button) => button.click());
  await page.getByText('fixture complete background', { exact: true }).waitFor();
  await until(
    () =>
      observed()
        .slice(backgroundRecordStart)
        .some(({ type }) => type === 'agent/status'),
    'background turn to settle',
  );
  refreshHooks();
  assert.equal(events.length, beforeBackground, 'the hidden tab must not qualify a turn');
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  });

  const beforeHeadless = events.length;
  const headless = start([
    'headless',
    '--patch',
    patch,
    '--approval-policy',
    'never',
    'fixture-headless',
  ]);
  await until(() => headless.child.exitCode !== null, 'headless exit', 45000);
  const [headlessCode] = await headless.closed;
  assert.equal(headlessCode, 0, headless.diagnostic());
  assert.match(headless.stdout(), /fixture complete headless/);
  refreshHooks();
  assert.equal(events.length, beforeHeadless, 'headless execution must not alert');

  const records = observed();
  assert(
    records.some(
      ({ type, data, session }) =>
        type === 'approval/decided' &&
        data.outcome === 'rejected' &&
        !events.some(({ event }) => event.session_id === session.id),
    ),
  );
  let previousAt = 0;
  for (const { args, event } of events) {
    assert.deepEqual(args.slice(0, 3), ['hook', 'deepseek-harness', '--finished']);
    assert.match(event.session_id, /^session-[a-f0-9-]{36}$/);
    assert(Number.isSafeInteger(event.at));
    assert(event.at > previousAt, 'the serialized hook queue must preserve event order');
    previousAt = event.at;
    const keys = ['at', 'hook_event_name', 'session_id'];
    if (event.hook_event_name.startsWith('Prompt')) keys.push('correlation');
    if (event.hook_event_name === 'PromptOpen') keys.push('reason');
    assert.deepEqual(
      Object.keys(event).sort(),
      keys.sort(),
      'only normalized metadata may leave the adapter',
    );
  }
  assert(!JSON.stringify(events).includes(textMarker));
  assert(!JSON.stringify(events).includes(workspace));

  const writes = () => launcher.calls().filter(({ path }) => path === '/v1/requests');
  await until(() => writes().length === 8, 'registered CLI create requests');
  assert.deepEqual(
    writes().map(({ body }) => body.reason),
    [
      'finished',
      'error',
      'permission',
      'finished',
      'permission',
      'finished',
      'permission',
      'finished',
    ],
  );
  const closes = launcher.calls().filter(({ path }) => path.endsWith('/resolve'));
  assert(
    launcher
      .calls()
      .every(
        ({ path, body, unexpected }) =>
          !unexpected && (path === '/v1/machine/me' || body?.host === 'deepseek-harness'),
      ),
  );
  for (const { body } of writes().filter(({ body }) => body.reason === 'permission'))
    assert(
      closes.some(
        ({ body: close }) =>
          close.thread === body.thread &&
          close.correlation === body.correlation &&
          close.before > body.at,
      ),
    );
  assert(!JSON.stringify(launcher.calls()).includes(textMarker));
  assert(!JSON.stringify(launcher.calls()).includes(workspace));
  web.child.kill('SIGTERM');
  await until(() => web.child.exitCode !== null, 'Web shutdown');
  const beforeDisabled = { views, probes: calls.length, hooks: events.length };
  web = start(webArgs, { GREATPING_DISABLE: '1' });
  await page.goto(await webUrl(web));
  const notice = page.getByRole('dialog', { name: 'Preview Notice' });
  await Promise.race([notice.waitFor(), composer.waitFor()]);
  if (await notice.isVisible()) await notice.getByRole('button', { name: 'Continue' }).click();
  await submit('disabled');
  await page.getByText('fixture complete disabled', { exact: true }).waitFor();
  refreshHooks();
  assert.deepEqual({ views, probes: calls.length, hooks: events.length }, beforeDisabled);
  web.child.kill('SIGTERM');
  await until(() => web.child.exitCode !== null, 'disabled Web shutdown');
  invoke(['setup', 'deepseek', '--remove', '--yes']);
  assert.throws(() => readFileSync(registered), { code: 'ENOENT' });
  assert.deepEqual(errors, []);
  if (DSH_CAPTURE_FILE) {
    const watched = new Set(events.map(({ event }) => event.session_id));
    writeFileSync(
      resolve(DSH_CAPTURE_FILE),
      `${JSON.stringify(normalize(records.filter((record) => watched.has(record.session.id))), null, 2)}\n`,
    );
  }
  console.log(
    `Qualified dsh ${qualifiedVersion} Web: finished, error, allow, deny, cancel, covered card, quick reply, hidden tab, headless and disabled silence.`,
  );
} catch (error) {
  if (DSH_DEBUG_FIXTURE) {
    console.error(web?.diagnostic());
    console.error(
      'Fixture model and hook events',
      requests,
      events.map(({ event }) => event.hook_event_name),
    );
    console.error(
      await page
        ?.locator('body')
        .ariaSnapshot()
        .catch(() => 'No fixture snapshot'),
    );
  }
  if (error.stack?.includes('token='))
    throw new Error(error.message.replace(/token=[^\s&]+/g, 'token=[fixture token]'));
  throw error;
} finally {
  allowTool.resolve();
  await browser?.close();
  for (const child of children) child.kill('SIGTERM');
  const deadline = Date.now() + 10000;
  while (children.size && Date.now() < deadline) await sleep(50);
  for (const child of children) child.kill('SIGKILL');
  fixture.closeAllConnections();
  await new Promise((done) => fixture.close(done));
  rmSync(temporary, { recursive: true, force: true });
}
