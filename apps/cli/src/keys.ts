import type { ManifestsResponse } from '@greatping/protocol';
import { LIMITS } from '@greatping/protocol/constants';
import type { Manifest } from '@greatping/protocol/crypto';
import { ApiError, api } from './api';
import { type Config, isPaired, updateConfig } from './config';

/**
 * This computer's keys and its view of the account manifest
 * (docs/device-keys.md). The computer never signs manifest versions; it only
 * verifies them, so a server cannot make it trust a key no device of the
 * account vouched for.
 */

export const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));

export type ManifestState =
  | { status: 'none' }
  | { status: 'current'; version: number }
  /** The service could not be asked; the pinned version may be out of date. */
  | { status: 'unchecked'; version: number }
  | { status: 'removed'; version: number }
  | { status: 'invalid'; version: number; reason: string };

/**
 * Follows the account manifest from the pinned version: every newer version
 * must verify against the one before. Saves the newest verified version.
 * A failed request keeps the pinned version and says so (`unchecked`):
 * callers that seal content decide whether it is fresh enough.
 */
export async function followManifest(config: Config, signal?: AbortSignal): Promise<ManifestState> {
  if (!isPaired(config) || !config.manifest) return { status: 'none' };
  const pinned = config.manifest;
  const pageSignal = () =>
    signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000);
  const fetchPage = async (after: number): Promise<ManifestsResponse> =>
    api<ManifestsResponse>(
      config,
      'GET',
      `/manifests?after=${after}&limit=${LIMITS.manifestPageMax}`,
      {
        signal: pageSignal(),
      },
    );
  let first: ManifestsResponse;
  try {
    first = await fetchPage(pinned.version);
  } catch (error) {
    if (signal?.aborted || (error instanceof ApiError && error.status === 401)) throw error;
    return pinned.members.some((m) => m.id === config.machineId)
      ? { status: 'unchecked', version: pinned.version }
      : { status: 'removed', version: pinned.version };
  }
  // Nothing newer than what is pinned: nothing to verify or save, so no
  // crypto is loaded and the pairing's lock is not taken.
  if (first.manifests.length === 0) {
    if (first.hasMore) {
      return {
        status: 'invalid',
        version: pinned.version,
        reason: 'manifest page reported more versions without advancing',
      };
    }
    return stateOf(config.machineId, pinned);
  }
  // Loaded here: a hook that finds no new version never verifies anything.
  const { manifestHash, verifyNext } = await import('@greatping/protocol/crypto');
  let latest = pinned;
  // Keep only each verified version's hash so multi-page catch-up checks
  // concurrent config updates without retaining every full manifest in memory.
  const verifiedHashes = new Map<number, string>([[pinned.version, manifestHash(pinned)]]);
  let page: ManifestsResponse = first;
  while (true) {
    const newer = page.manifests as Manifest[];
    if (newer.length === 0) {
      if (page.hasMore) {
        return {
          status: 'invalid',
          version: latest.version,
          reason: 'manifest page reported more versions without advancing',
        };
      }
      break;
    }
    for (const version of newer) {
      try {
        verifyNext(latest, version, Date.now());
      } catch (error) {
        return {
          status: 'invalid',
          version: latest.version,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      latest = version;
      verifiedHashes.set(latest.version, manifestHash(latest));
    }
    if (!page.hasMore) break;
    try {
      page = await fetchPage(latest.version);
    } catch (error) {
      if (signal?.aborted || (error instanceof ApiError && error.status === 401)) throw error;
      // Persist whatever prefix verified cleanly before the network failed,
      // then report unchecked because newer versions remain on the server.
      const savedPrefix = saveVerifiedManifest(config, latest, verifiedHashes, manifestHash);
      return savedPrefix.members.some((m) => m.id === config.machineId)
        ? { status: 'unchecked', version: savedPrefix.version }
        : { status: 'removed', version: savedPrefix.version };
    }
  }
  const saved = saveVerifiedManifest(config, latest, verifiedHashes, manifestHash);
  return stateOf(config.machineId, saved);
}

function saveVerifiedManifest(
  config: Config,
  latest: Manifest,
  verifiedHashes: ReadonlyMap<number, string>,
  hashOf: (manifest: Manifest) => string,
): Manifest {
  const saved = updateConfig(config, (current) => {
    const currentManifest = current.manifest;
    if (!currentManifest) throw new Error('Local pairing has no verified account history.');
    if (currentManifest.version >= latest.version) return undefined;
    const expectedHash = verifiedHashes.get(currentManifest.version);
    if (!expectedHash || expectedHash !== hashOf(currentManifest))
      throw new Error('Concurrent account history does not match the verified chain.');
    return { ...current, manifest: latest };
  });
  return saved.manifest as Manifest;
}

function stateOf(machineId: string, manifest: Manifest): ManifestState {
  return manifest.members.some((m) => m.id === machineId)
    ? { status: 'current', version: manifest.version }
    : { status: 'removed', version: manifest.version };
}

/** Replays a saved final confirmation; only an acknowledgement clears it. */
export async function confirmPendingCeremony(config: Config, signal?: AbortSignal): Promise<void> {
  const tag = config.pendingCeremonyTag;
  if (!tag || !isPaired(config)) return;
  await api(config, 'POST', '/machine/me/ceremony', {
    body: { tag },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000),
  });
  signal?.throwIfAborted();
  updateConfig(config, (current) => {
    if (!current.pendingCeremonyTag) return undefined;
    if (current.pendingCeremonyTag !== tag)
      throw new Error('Local pairing changed while confirming. Run greatping login again.');
    const { pendingCeremonyTag: _tag, ...saved } = current;
    return saved;
  });
  delete config.pendingCeremonyTag;
}
