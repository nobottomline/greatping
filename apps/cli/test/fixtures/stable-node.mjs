import { copyFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

export function stableNode(home) {
  const windows = process.platform === 'win32';
  const path = join(home, windows ? 'node.exe' : 'node');
  // Keep the saved command independent of the version directory on CI.
  if (windows) copyFileSync(process.execPath, path);
  else symlinkSync(process.execPath, path);
  return path;
}
