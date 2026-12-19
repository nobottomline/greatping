# @greatping/protocol

Request and response types, Zod schemas, limits and code helpers shared by the GreatPing CLI, service and apps. It is the wire contract between them, so the CLI validates what it sends with the same schemas the service applies.

The package is not published on its own: it exports TypeScript source and is bundled into the `greatping` CLI at build time.

```ts
import { createRequestBodySchema, LIMITS, type PingRequest } from '@greatping/protocol';
```

Programs that must start fast import the constants from `@greatping/protocol/constants`: limits, header names, host ids and the service origin, in a file that imports nothing. The package root also loads Zod and the cryptography.

```ts
import { LIMITS, SERVICE_ORIGIN } from '@greatping/protocol/constants';
```

```bash
pnpm -F @greatping/protocol typecheck
pnpm -F @greatping/protocol test
```
