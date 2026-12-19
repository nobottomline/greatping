import { z } from 'zod';

/** Wire id, independent of the catalog of agents this version knows by name. */
export const hostIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);

export const silenceableHostIdSchema = hostIdSchema.refine(
  (id) => id !== 'cli' && id !== 'other',
  'this host cannot be silenced',
);
