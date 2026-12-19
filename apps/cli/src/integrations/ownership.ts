import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { configDir, confirmConfigLock, withConfigLock } from '../config';
import { PROFILE_HOST_IDS } from './hosts/ids';

const hostSchema = z.enum([
  'claude',
  'codex',
  'gemini',
  'qwen',
  'copilot',
  'antigravity',
  'opencode',
  'pi',
  'cursor',
  ...PROFILE_HOST_IDS,
]);
const assetSchema = z.object({
  kind: z.enum(['hooks', 'mcp', 'skill', 'backup', 'skills', 'adapter', 'adapter-entry']),
  path: z.string(),
  host: hostSchema.optional(),
  /**
   * A skill copy several agents installed into (QWEN_HOME and COPILOT_HOME
   * pointing at one folder): every one of them, `host` being the last.
   */
  hosts: z.array(hostSchema).optional(),
  fingerprint: z.string().optional(),
  /** For an owned block in a shared script, not for the script as a whole. */
  scriptBlock: z.object({ createdFile: z.boolean(), finished: z.boolean() }).optional(),
  /** The OpenCode release series last confirmed against this executable. */
  hostVersion: z
    .object({ path: z.string(), mtimeMs: z.number(), size: z.number(), major: z.number().int() })
    .optional(),
  launcher: z.object({ command: z.string(), args: z.array(z.string()) }).optional(),
  /** Structural entries only the strict JSON hook installer introduced. */
  hookContainers: z.array(z.array(z.string())).optional(),
  hookEnabled: z.literal(true).optional(),
  /** Structural entries only the nested JSON MCP installer introduced. */
  mcpContainers: z.array(z.array(z.string())).optional(),
});
export type OwnedAsset = z.infer<typeof assetSchema>;

/** The agents recorded as having installed an asset: `hosts`, or its one `host`. */
export function installersOf(
  asset: OwnedAsset | undefined,
): Array<NonNullable<OwnedAsset['host']>> {
  return asset?.hosts ?? (asset?.host ? [asset.host] : []);
}
const schema = z.object({ version: z.literal(1), assets: z.array(assetSchema) });
export const ownershipPath = () => join(configDir(), 'installation.json');

/** A corrupt journal must never silently grant ownership or permit deletion. */
export function ownedAssets(): OwnedAsset[] {
  if (!existsSync(ownershipPath())) return [];
  // Never the parser's or the schema's message: they quote the file.
  const parsed = schema.safeParse(
    (() => {
      try {
        return JSON.parse(readFileSync(ownershipPath(), 'utf8')) as unknown;
      } catch {
        return undefined;
      }
    })(),
  );
  if (!parsed.success) throw new Error(`${ownershipPath()} cannot be read.`);
  return parsed.data.assets;
}
/**
 * Changes the journal under the cross-process lock, re-reading it inside:
 * two setups running at once must not each publish their own snapshot and
 * drop the other's entries, which would turn its files into foreign ones.
 */
function update(change: (assets: OwnedAsset[]) => OwnedAsset[]): void {
  withConfigLock(
    () => {
      const current = ownedAssets();
      const assets = change(current);
      // The same list back: nothing to write (and no journal created).
      if (assets === current) return;
      const temp = `${ownershipPath()}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, `${JSON.stringify({ version: 1, assets }, null, 2)}\n`, {
          mode: 0o600,
        });
        confirmConfigLock();
        renameSync(temp, ownershipPath());
      } finally {
        rmSync(temp, { force: true });
      }
    },
    5000,
    'The GreatPing installation journal is busy. Retry the command.',
  );
}
export function recordAsset(asset: OwnedAsset): void {
  update((assets) => [
    ...assets.filter((a) => a.kind !== asset.kind || a.path !== asset.path),
    asset,
  ]);
}
/**
 * Replaces the entry for `kind` and `path` with what `change` makes of the
 * entry as it is under the lock, so an entry another process changed since
 * this one read the journal (another agent recorded as an installer of a
 * shared skill copy) is not lost. Undefined leaves the journal as it is.
 */
export function changeAsset(
  kind: OwnedAsset['kind'],
  path: string,
  change: (current: OwnedAsset | undefined) => OwnedAsset | undefined,
): void {
  update((assets) => {
    const next = change(assets.find((asset) => asset.kind === kind && asset.path === path));
    return next
      ? [...assets.filter((asset) => asset.kind !== kind || asset.path !== path), next]
      : assets;
  });
}
export function forgetAsset(kind: OwnedAsset['kind'], path: string): void {
  if (!existsSync(ownershipPath())) return;
  update((assets) => assets.filter((asset) => asset.kind !== kind || asset.path !== path));
}

/** Hash the entire owned tree, including links without following them. */
export function fingerprint(path: string): string {
  const digest = createHash('sha256');
  const walk = (file: string, relative: string) => {
    const info = lstatSync(file);
    digest.update(`${relative}\0`);
    if (info.isSymbolicLink()) digest.update(`link\0${readlinkSync(file)}`);
    else if (info.isDirectory()) {
      digest.update('dir\0');
      for (const name of readdirSync(file).sort()) walk(join(file, name), `${relative}/${name}`);
    } else if (info.isFile()) digest.update(readFileSync(file));
    else throw new Error(`Unsupported file type: ${file}`);
  };
  walk(path, '');
  return digest.digest('hex');
}
