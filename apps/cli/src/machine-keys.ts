import { generateKeys, type MemberKeys, toBase64Url } from '@greatping/protocol/crypto';
import type { Config } from './config';
import { randomBytes } from './keys';

/** A new computer's secret keys, for saving, and the public half that devices vouch for. */
export function newMachineKeys(): { secret: NonNullable<Config['keys']>; public: MemberKeys } {
  const keys = generateKeys(randomBytes);
  return {
    secret: { sign: toBase64Url(keys.secret.sign), enc: toBase64Url(keys.secret.enc) },
    public: keys.public,
  };
}
