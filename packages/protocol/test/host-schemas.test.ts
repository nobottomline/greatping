import { describe, expect, it } from 'vitest';
import {
  alertSource,
  BASELINE_HOSTS,
  cancelByKeyBodySchema,
  createRequestBodySchema,
  hostIdSchema,
  hostIntegrationSchema,
  isBaselineHost,
  NATIVE_HOSTS,
  reportMachineBodySchema,
  resolveRequestBodySchema,
  silenceAlertBodySchema,
  silenceableReason,
} from '../src';

const base = {
  id: 'codex',
  hooks: 'ok',
  finished: true,
  mcp: true,
  skill: true,
  lastHookAt: 1_700_000_000_000,
};

describe('host reports', () => {
  it('accepts a report from a CLI that predates the detail fields', () => {
    expect(hostIntegrationSchema.parse(base)).toEqual(base);
  });

  it('keeps the detail fields', () => {
    const detailed = {
      ...base,
      integration: 'hooks',
      coverage: { question: 'on', finished: 'on', permission: 'unsupported' },
      mcpState: 'ok',
      disabled: false,
      installed: false,
      lastAlert: { at: 1_700_000_000_000, outcome: 'failed', problem: 'timeout' },
    };
    const parsed = hostIntegrationSchema.parse(detailed);
    expect(parsed.integration).toBe('hooks');
    expect(parsed.coverage).toMatchObject(detailed.coverage);
    expect(parsed.lastAlert).toEqual(detailed.lastAlert);
    expect(parsed.installed).toBe(false);
  });

  it('drops only a field whose value a later CLI added', () => {
    const parsed = hostIntegrationSchema.parse({
      ...base,
      integration: 'extension',
      coverage: { question: 'on', finished: 'sometimes' },
      lastAlert: { at: 1, outcome: 'failed', problem: 'quota' },
    });
    expect(parsed.integration).toBeUndefined();
    expect(parsed.coverage?.question).toBe('on');
    expect(parsed.coverage?.finished).toBeUndefined();
    expect(parsed.lastAlert).toBeUndefined();
    expect(parsed.hooks).toBe('ok');
  });

  it('still refuses a report whose required fields are wrong', () => {
    expect(hostIntegrationSchema.safeParse({ ...base, hooks: 'maybe' }).success).toBe(false);
  });

  it('carries available hosts in the machine report', () => {
    const body = reportMachineBodySchema.parse({ hosts: [base], availableHosts: ['gemini-cli'] });
    expect(body.availableHosts).toEqual(['gemini-cli']);
  });

  it('requires host slugs in structured reports without changing legacy labels', () => {
    expect(hostIntegrationSchema.safeParse({ ...base, id: 'not valid' }).success).toBe(false);
    expect(reportMachineBodySchema.safeParse({ availableHosts: ['bad_id'] }).success).toBe(false);
    expect(reportMachineBodySchema.parse({ integrations: ['Legacy label'] }).integrations).toEqual([
      'Legacy label',
    ]);
  });
});

describe('silenced alerts', () => {
  it('accepts valid slugs except cli and other', () => {
    expect(NATIVE_HOSTS).not.toContain('cli');
    expect(NATIVE_HOSTS).not.toContain('other');
    expect(NATIVE_HOSTS).toContain('codex');
    for (const host of ['cli', 'other', 'not_valid']) {
      expect(
        silenceAlertBodySchema.safeParse({ host, reason: 'finished', silenced: true }).success,
      ).toBe(false);
    }
    for (const host of ['unknown', 'constructor'])
      expect(silenceAlertBodySchema.parse({ host, reason: 'finished', silenced: true }).host).toBe(
        host,
      );
  });

  it('silences error together with finished', () => {
    expect(silenceableReason('error')).toBe('finished');
    expect(silenceableReason('permission')).toBe('permission');
    expect(
      silenceAlertBodySchema.safeParse({ host: 'codex', reason: 'error', silenced: true }).success,
    ).toBe(false);
  });
});

describe('open host ids', () => {
  it('keeps the historical baseline separate from names and wire slugs', () => {
    expect(BASELINE_HOSTS).toEqual([
      'claude-code',
      'codex',
      'cursor',
      'opencode',
      'pi',
      'gemini-cli',
      'cli',
      'other',
    ]);
    for (const host of BASELINE_HOSTS) expect(isBaselineHost(host)).toBe(true);
    for (const host of ['qwen-code', 'copilot', 'antigravity', 'devin', 'constructor'])
      expect(isBaselineHost(host)).toBe(false);
  });

  it('validates the same ASCII slugs in create and resolve', () => {
    for (const host of ['future-agent', 'constructor', 'a0', `a${'-'.repeat(31)}`]) {
      expect(hostIdSchema.parse(host)).toBe(host);
      const source = { host, thread: 'thread-0001', correlation: 'prompt-0001' };
      expect(
        createRequestBodySchema.parse({ ...source, kind: 'attention', reason: 'input' }).host,
      ).toBe(host);
      expect(resolveRequestBodySchema.parse(source).host).toBe(host);
    }
    for (const host of [
      '',
      'a',
      '1host',
      '-host',
      'Host',
      'a_b',
      'aé',
      'host\n',
      `a${'0'.repeat(32)}`,
    ])
      expect(hostIdSchema.safeParse(host).success).toBe(false);
  });

  it('uses the generic name for unknown or inherited keys', () => {
    for (const host of ['future-agent', 'constructor', '__proto__', 'toString'])
      expect(alertSource({ host, machineName: 'Mac' })).toBe('Agent');
  });
});

describe('ask idempotency schemas', () => {
  it('accepts an opaque idempotencyKey on cancel-by-key and rejects invalid ones', () => {
    expect(cancelByKeyBodySchema.parse({ idempotencyKey: 'ask-key-0001' })).toEqual({
      idempotencyKey: 'ask-key-0001',
    });
    for (const bad of ['', 'short', 'has:colon', 'has space', 'x'.repeat(65)]) {
      expect(cancelByKeyBodySchema.safeParse({ idempotencyKey: bad }).success).toBe(false);
    }
    expect(
      cancelByKeyBodySchema.safeParse({ idempotencyKey: 'ask-key-0001', extra: true }).success,
    ).toBe(false);
  });

  it('rejects idempotencyKey on attention alerts', () => {
    expect(
      createRequestBodySchema.safeParse({
        kind: 'attention',
        host: 'codex',
        reason: 'permission',
        thread: 'thread-0001',
        correlation: 'prompt-0001',
        idempotencyKey: 'ask-key-0001',
      }).success,
    ).toBe(false);
  });
});

describe('resolve strictBefore schema', () => {
  it('accepts strictBefore with before and rejects strictBefore without before', () => {
    expect(
      resolveRequestBodySchema.parse({
        host: 'codex',
        thread: 'thread-0001',
        before: 1000,
        strictBefore: true,
      }),
    ).toMatchObject({ before: 1000, strictBefore: true });
    expect(
      resolveRequestBodySchema.parse({
        host: 'codex',
        thread: 'thread-0001',
        strictBefore: false,
      }),
    ).toMatchObject({ strictBefore: false });
    expect(
      resolveRequestBodySchema.safeParse({
        host: 'codex',
        thread: 'thread-0001',
        strictBefore: true,
      }).success,
    ).toBe(false);
    expect(
      resolveRequestBodySchema.safeParse({
        host: 'codex',
        thread: 'thread-0001',
        before: 1000,
        strictBefore: 'yes',
      }).success,
    ).toBe(false);
  });
});
