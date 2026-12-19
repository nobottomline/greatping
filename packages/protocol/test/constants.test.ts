import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as root from '../src';
import * as constants from '../src/constants';

describe('the constants subpath', () => {
  it('is declared in the package exports', () => {
    const { exports } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(exports['./constants']).toBe('./src/constants.ts');
  });

  // A hook starts a process per event: whatever imports this file must not
  // get zod or the cryptography with it.
  it('imports nothing at all', () => {
    const source = readFileSync(new URL('../src/constants.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/^\s*(?:import|export)\b[^;]*\bfrom\s/m);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });

  it('is what the package root re-exports', () => {
    const exported = new Map(Object.entries(root));
    for (const [name, value] of Object.entries(constants))
      expect(exported.get(name), name).toBe(value);
  });

  it('carries the wire names a hook sends', () => {
    expect(constants.SERVICE_ORIGIN).toBe('https://api.greatping.com');
    expect(constants.HOSTS_READY_HEADER).toBe('x-greatping-hosts-ready');
    expect(constants.HOST_NOT_READY_CODE).toBe('host_not_ready');
    expect(constants.PROJECT_COMMANDS_HEADER).toBe('x-greatping-project-commands');
    expect(constants.PROJECT_LABELS_HEADER).toBe('x-greatping-project-labels');
    expect(constants.isBaselineHost('claude-code')).toBe(true);
  });
});
