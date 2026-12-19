import { lstatSync, rmdirSync } from 'node:fs';

/**
 * Removes the folder only while it is empty. rmdir refuses a folder that is
 * not, so a file another process (a new `greatping login`) wrote since the
 * check is never deleted with it.
 */
export function removeEmptyDirectory(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return;
  try {
    rmdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw error;
  }
}
