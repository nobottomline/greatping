import { opencodeV1 } from './opencode-v1.mjs';
import manifest from './package.json' with { type: 'json' };
import { atLeast, isRelease } from './semver.mjs';

export default {
  id: 'greatping',
  server(ctx) {
    // Kilo sets this build version in its plugin process (including its TUI
    // worker). It also leaks to child shells, so never use it for attribution.
    // The qualified release or a later release of its major version, as
    // setup checks (native-adapters.ts); anything else loads nothing.
    const version = process.env.KILOCODE_VERSION ?? '';
    const required = manifest.engines.kilo;
    if (
      !isRelease(version) ||
      !atLeast(version, required) ||
      version.split('.')[0] !== required.split('.')[0]
    )
      return {};
    return opencodeV1(ctx, { host: 'kilo', reportErrors: true, userSkill: true });
  },
};
