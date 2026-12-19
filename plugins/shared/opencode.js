import { opencodeV1 } from './opencode-v1.mjs';
import { setup } from './opencode-v2.mjs';

// One entry serves both plugin systems sharing the same config directory.
export default { id: 'greatping', server: (ctx) => opencodeV1(ctx, { host: 'opencode' }), setup };
