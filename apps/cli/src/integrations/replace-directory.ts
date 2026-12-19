import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, renameSync, rmSync } from 'node:fs';

/**
 * Puts a copy of `source` at `path` whole: copied beside it first, then swapped
 * in, so a host that starts meanwhile (or a failed copy) never sees half an
 * adapter, and files an older version had and this one does not are gone.
 */
export function replaceDirectory(source: string, path: string): void {
  const token = randomUUID();
  const next = `${path}.${token}.new`;
  const old = `${path}.${token}.old`;
  let installed = false;
  let preserveOld = false;
  try {
    // A filter keeps Node on its JavaScript copy: Node 22's native directory
    // copy silently copies nothing on Windows when the path has non-ASCII characters.
    cpSync(source, next, { recursive: true, filter: () => true });
    const replaced = Boolean(lstatSync(path, { throwIfNoEntry: false }));
    if (replaced) renameSync(path, old);
    try {
      renameSync(next, path);
      installed = true;
    } catch (error) {
      // Restore the previous adapter; if rollback also fails, never delete it.
      if (replaced) {
        try {
          renameSync(old, path);
        } catch (rollbackError) {
          preserveOld = true;
          throw new Error(
            `Could not install adapter at ${path} (${error instanceof Error ? error.message : String(error)}), and restoring the previous copy failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}). Previous copy remains at ${old}.`,
          );
        }
      }
      throw error;
    }
  } finally {
    rmSync(next, { recursive: true, force: true });
    if (installed && !preserveOld) rmSync(old, { recursive: true, force: true });
  }
}
