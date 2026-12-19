import { describe, expect, it } from 'vitest';
import { registerDeviceBodySchema, updateDeviceBodySchema } from '../src/index';

const device = { name: 'Phone', platform: 'ios' } as const;

describe('device push tokens', () => {
  it.each(['ExponentPushToken[abcdefghijklmnopqrstuv]', 'ExpoPushToken[AbC-123_xyz]'])(
    'accepts the Expo token %s',
    (pushToken) => {
      expect(registerDeviceBodySchema.safeParse({ ...device, pushToken }).success).toBe(true);
      expect(updateDeviceBodySchema.safeParse({ pushToken }).success).toBe(true);
    },
  );

  it.each([
    '',
    'x'.repeat(256 * 1024),
    `ExponentPushToken[${'a'.repeat(200)}]`,
    'ExponentPushToken[]',
    'ExponentPushToken[a]b]',
    'ExponentPushToken[a b]',
    'f0e1d2c3b4a5968778695a4b3c2d1e0f',
  ])('refuses anything else (%#)', (pushToken) => {
    expect(registerDeviceBodySchema.safeParse({ ...device, pushToken }).success).toBe(false);
    expect(updateDeviceBodySchema.safeParse({ pushToken }).success).toBe(false);
  });

  it('keeps the token optional, and clearable on update', () => {
    expect(registerDeviceBodySchema.safeParse(device).success).toBe(true);
    expect(updateDeviceBodySchema.safeParse({ pushToken: null }).success).toBe(true);
    expect(registerDeviceBodySchema.safeParse({ ...device, pushToken: null }).success).toBe(false);
  });
});
