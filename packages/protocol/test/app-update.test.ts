import { describe, expect, it } from 'vitest';
import {
  appUpdateFor,
  formatAppClient,
  formatAppUpdate,
  parseAppClient,
  parseAppUpdate,
  parseBuild,
} from '../src';

describe('store updates', () => {
  it('reads only plain build numbers', () => {
    expect(parseBuild('57')).toBe(57);
    for (const bad of [
      undefined,
      null,
      '',
      '0',
      '057',
      '-1',
      '1.0',
      ' 57',
      '57 ',
      '1e3',
      '99999999999',
    ])
      expect(parseBuild(bad)).toBeNull();
  });

  it('reads back the client it formats', () => {
    expect(formatAppClient('ios', 57)).toBe('app/ios/57');
    expect(parseAppClient('app/ios/57')).toEqual({ platform: 'ios', build: 57 });
    expect(parseAppClient('app/android/1')).toEqual({ platform: 'android', build: 1 });
    for (const other of [
      undefined,
      '',
      'cli/0.6.0',
      'demo/1',
      'app/web/3',
      'app/ios/',
      'app/ios/0',
      'APP/ios/5',
    ])
      expect(parseAppClient(other)).toBeNull();
  });

  it('reads back the update it formats', () => {
    const update = { level: 'required', build: 72 } as const;
    expect(formatAppUpdate(update)).toBe('required; build=72');
    expect(parseAppUpdate(formatAppUpdate(update))).toEqual(update);
    for (const other of [
      undefined,
      '',
      'required',
      'soon; build=72',
      'recommended; build=0',
      'recommended;build=72',
    ])
      expect(parseAppUpdate(other)).toBeNull();
  });

  it('tells each build what it needs', () => {
    const thresholds = { recommended: 70, required: 60 };
    expect(appUpdateFor(59, thresholds)).toEqual({ level: 'required', build: 70 });
    expect(appUpdateFor(60, thresholds)).toEqual({ level: 'recommended', build: 70 });
    expect(appUpdateFor(70, thresholds)).toBeNull();
    expect(appUpdateFor(80, thresholds)).toBeNull();
    expect(appUpdateFor(59, { required: 60 })).toEqual({ level: 'required', build: 60 });
    expect(appUpdateFor(59, { recommended: 60 })).toEqual({ level: 'recommended', build: 60 });
    // A recommendation below the requirement never lowers the target.
    expect(appUpdateFor(40, { recommended: 50, required: 60 })).toEqual({
      level: 'required',
      build: 60,
    });
    expect(appUpdateFor(1, {})).toBeNull();
    expect(appUpdateFor(1, { recommended: null, required: null })).toBeNull();
  });
});
