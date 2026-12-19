import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  AckProjectCommandsBody,
  Answer,
  Envelope,
  ProjectCommandBatch,
} from '@greatping/protocol';
import type {
  EnvelopeMeta,
  EnvelopePayload,
  Manifest,
  SecretKeys,
} from '@greatping/protocol/crypto';
import { ApiError, api, takeCommandsWaiting } from './api';
import { UsageError } from './commands/usage';
import { type Config, configDir, loadConfig, samePairing } from './config';
import { applyProjectCommand, recentProjects } from './identity';
import { claimStamp, withProjectCommandLock } from './integrations/state';
import { followManifest, randomBytes } from './keys';
import { ensurePrivateStateDirectory } from './private-state';

/**
 * End-to-end content on the computer (docs/e2e-encryption.md): what it sends
 * is sealed to the devices of its verified manifest and signed with its key;
 * what it receives is accepted only if a device of that manifest signed it.
 * Nothing falls back to plaintext.
 */

/** Hooks follow the manifest at most this often; explicit commands always do. */
const HOOK_MANIFEST_INTERVAL_MS = 5 * 60 * 1000;

const REPAIR = 'Run greatping logout, then greatping login to pair this computer again.';

/**
 * The cryptography is loaded when something is sealed or opened: a hook that
 * sends nothing (most events) never needs it.
 */
const cryptography = () => import('@greatping/protocol/crypto');

async function secrets(config: Config): Promise<SecretKeys> {
  if (!config.keys)
    throw new UsageError(null, 'This computer has no keys for encrypted alerts.', REPAIR);
  const { fromBase64Url } = await cryptography();
  return { sign: fromBase64Url(config.keys.sign), enc: fromBase64Url(config.keys.enc) };
}

/**
 * The newest manifest this computer verified. Explicit commands follow it on
 * every call and send nothing when the service cannot be asked, so content is
 * not sealed to a device removed in a version this computer has not seen;
 * hooks, which carry at most a project label, follow it every few minutes on
 * a best-effort basis.
 */
async function manifestFor(
  config: Config,
  fresh: boolean,
  signal?: AbortSignal,
): Promise<Manifest> {
  if (!config.manifest)
    throw new UsageError(
      null,
      'This computer was paired with an earlier version of GreatPing, so nothing was sent.',
      REPAIR,
    );
  if (fresh || claimStamp('manifest', HOOK_MANIFEST_INTERVAL_MS)) {
    const state = await followManifest(config, signal);
    if (state.status === 'removed')
      throw new UsageError(null, 'This computer was removed from your GreatPing account.', REPAIR);
    if (state.status === 'invalid')
      throw new UsageError(
        null,
        'The account history could not be verified, so nothing was sent.',
        `${REPAIR} If this repeats, contact support.`,
      );
    if (state.status === 'unchecked' && fresh)
      throw new Error(
        "Could not check your account's current devices with GreatPing, so nothing was sent. Check the connection and try again.",
      );
  }
  const manifest = currentManifest(config);
  if (!manifest)
    throw new UsageError(null, 'Local pairing has no verified account history.', REPAIR);
  return manifest;
}

/** Never combine an old operation's secret keys with a new local pairing. */
function currentManifest(config: Config): Manifest | undefined {
  // The caller loaded this pairing already (its folder's access repaired on
  // Windows when a command did); only a comparison is read here.
  const current = loadConfig({ protect: false });
  if (!samePairing(config, current))
    throw new UsageError(null, 'Local pairing changed, so nothing was sent.', 'Retry the command.');
  return current.manifest;
}

const accountOf = (manifest: Manifest) => manifest.account;

/** Seals a request's content to every device of the account. */
export async function sealRequest(
  config: Config,
  meta: EnvelopeMeta['request'],
  payload: EnvelopePayload['request'],
  options: { fresh: boolean; signal?: AbortSignal | undefined },
): Promise<Envelope> {
  const manifest = await manifestFor(config, options.fresh, options.signal);
  const { recipientsFor, sealEnvelope } = await cryptography();
  return sealEnvelope({
    purpose: 'request',
    accountId: accountOf(manifest),
    sender: { id: config.machineId as string, secret: await secrets(config) },
    manifest,
    recipients: recipientsFor('request', manifest),
    meta,
    payload,
    now: Date.now(),
    random: randomBytes,
  });
}

/** Thrown when an answer does not verify; the question is withdrawn. */
export class UnverifiedAnswerError extends Error {
  constructor(readonly reason: string) {
    super('The answer could not be verified, so it was not accepted.');
  }
}

/**
 * Opens an answer to this computer's question: sealed by a device of the
 * account, for this very question, and one of the choices or allowed text.
 */
export async function verifyAnswer(
  config: Config,
  question: { envelope: Envelope; choices: string[]; allowText: boolean },
  answerEnvelope: Envelope | null,
): Promise<Answer> {
  if (!answerEnvelope) throw new UnverifiedAnswerError('missing');
  let manifest = currentManifest(config);
  if (!manifest) throw new UnverifiedAnswerError('no_manifest');
  // An answer from a device linked after the question needs the newer manifest.
  if (answerEnvelope.manifest > manifest.version) manifest = await manifestFor(config, true);
  let answer: EnvelopePayload['answer'];
  const { EnvelopeError, openEnvelope } = await cryptography();
  try {
    answer = openEnvelope({
      envelope: answerEnvelope,
      accountId: accountOf(manifest),
      me: { id: config.machineId as string, encSecrets: [(await secrets(config)).enc] },
      manifest,
      expect: { purpose: 'answer', meta: { kind: 'ask' }, ref: question.envelope.id },
    }).payload;
  } catch (error) {
    throw new UnverifiedAnswerError(error instanceof EnvelopeError ? error.code : 'invalid');
  }
  if (answer.choice !== undefined && !question.choices.includes(answer.choice))
    throw new UnverifiedAnswerError('not_a_choice');
  if (answer.text !== undefined && !question.allowText) throw new UnverifiedAnswerError('no_text');
  return answer.choice !== undefined ? { choice: answer.choice } : { text: answer.text as string };
}

/**
 * The manifest a caller followed a moment ago (`followManifest` saved it), so
 * one report seals to and names the same version without asking again.
 */
function followedManifest(config: Config): Manifest {
  const manifest = currentManifest(config);
  if (!manifest)
    throw new UsageError(null, 'Local pairing has no verified account history.', REPAIR);
  return manifest;
}

/**
 * The `projects` envelope of this computer's recent projects, sealed to the
 * manifest the report just followed.
 */
export async function sealProjects(config: Config): Promise<Envelope> {
  const projects = recentProjects();
  const manifest = followedManifest(config);
  const { recipientsFor, sealEnvelope } = await cryptography();
  return sealEnvelope({
    purpose: 'projects',
    accountId: accountOf(manifest),
    sender: { id: config.machineId as string, secret: await secrets(config) },
    manifest,
    recipients: recipientsFor('projects', manifest),
    meta: {},
    payload: { projects },
    now: Date.now(),
    random: randomBytes,
  });
}

const spoolDir = () => join(configDir(), 'project-commands');
const commandQueue = '/machine/me/project-commands';
const batchName = /^\d{16}-[\w-]+\.json$/;

/** Even after a successful ack the computer may have stopped before applying the batch. */
export async function applyWaitingCommands(config: Config): Promise<void> {
  try {
    if (takeCommandsWaiting() || readdirSync(spoolDir()).some((name) => batchName.test(name)))
      await syncProjectCommands(config);
  } catch {
    // Project changes must never fail an alert. The next alert or report retries.
  }
}

function flushDirectory(directory: string): void {
  // Node cannot open a directory handle for fsync on Windows. The file itself
  // is flushed before the same-directory rename on every platform.
  if (process.platform === 'win32') return;
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Keep the legacy sealed array format so a later CLI can finish an interrupted sync. */
function spool(commands: Envelope[]): string {
  ensurePrivateStateDirectory(configDir());
  mkdirSync(spoolDir(), { recursive: true, mode: 0o700 });
  const name = `${String(Date.now()).padStart(16, '0')}-${randomUUID()}.json`;
  const path = join(spoolDir(), name);
  const temporary = `${path}.part`;
  try {
    writeFileSync(temporary, JSON.stringify(commands), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temporary, path);
    flushDirectory(spoolDir());
    flushDirectory(configDir());
    return path;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Drain older batches before reading the queue. A failed read, manifest
 * refresh or settings write stops the drain, so later commands cannot pass
 * an earlier one and retries cannot accumulate copies of the same batch.
 */
async function* commandBatches(config: Config, signal: AbortSignal) {
  let names: string[] = [];
  try {
    names = readdirSync(spoolDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const name of names.sort()) {
    signal.throwIfAborted();
    const path = join(spoolDir(), name);
    // Only this drainer creates .part files. An interrupted write was never acknowledged.
    if (name.endsWith('.part') && batchName.test(name.slice(0, -5))) rmSync(path, { force: true });
    if (!batchName.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return;
    }
    let commands: unknown;
    try {
      commands = JSON.parse(text);
    } catch {
      // Unrecoverable local corruption. A transient read error above keeps the file.
    }
    if (Array.isArray(commands) && commands.length) {
      yield commands as Envelope[];
      // Also fence a retry where the earlier save succeeded but its directory
      // flush failed. Replay protection can skip the write on this pass.
      flushDirectory(configDir());
    }
    rmSync(path, { force: true });
  }

  signal.throwIfAborted();
  let response: ProjectCommandBatch;
  try {
    response = await api<ProjectCommandBatch>(config, 'GET', commandQueue, {
      signal,
      updateLocalSettings: false,
    });
  } catch (error) {
    // Before this route existed, /take would delete the only copy before delivery.
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
  if (Array.isArray(response.commands) && response.commands.length === 0) return;
  const { projectCommandBatchSchema } = await import('@greatping/protocol');
  const batch = projectCommandBatchSchema.safeParse(response);
  if (!batch.success) throw new Error('Invalid project command batch.');
  signal.throwIfAborted();
  followedManifest(config);
  const commands = batch.data.commands.map((row) => row.envelope);
  const path = spool(commands);
  // If either the request or its response is lost, the file stays. A second
  // delivery has the same signed ids and the settings reject those replays.
  const body: AckProjectCommandsBody = { ids: batch.data.commands.map((row) => row.id) };
  await api(config, 'POST', `${commandQueue}/ack`, { body, signal });
  yield commands;
  flushDirectory(configDir());
  rmSync(path, { force: true });
}

/** Competing hooks skip this sync. All network steps share one deadline. */
export async function syncProjectCommands(
  config: Config,
  signal = AbortSignal.timeout(3000),
): Promise<number> {
  return (await withProjectCommandLock(() => drainProjectCommands(config, signal))) ?? 0;
}

async function drainProjectCommands(config: Config, signal: AbortSignal): Promise<number> {
  await manifestFor(config, true, signal);
  let applied = 0;
  for await (const commands of commandBatches(config, signal)) {
    let manifest = followedManifest(config);
    let refreshed = false;
    const { openEnvelope } = await cryptography();
    const { enc } = await secrets(config);
    // In the server's order. Device clocks differ, so the signed times do
    // not order commands of different devices; applyProjectCommand refuses
    // replays and lets a late command only hide.
    for (const envelope of commands) {
      signal.throwIfAborted();
      // From a device linked after the manifest was checked: follow it once
      // more. If that cannot be done now, the batch stays for the next sync;
      // once followed, a version still ahead names no real manifest.
      if (envelope?.manifest > manifest.version && !refreshed) {
        refreshed = true;
        try {
          manifest = await manifestFor(config, true, signal);
        } catch {
          return applied;
        }
      }
      let opened: ReturnType<typeof openEnvelope<'project'>>;
      try {
        opened = openEnvelope({
          envelope,
          accountId: accountOf(manifest),
          me: { id: config.machineId as string, encSecrets: [enc] },
          manifest,
          expect: { purpose: 'project' },
        });
      } catch {
        // Not from a device of the account: ignored.
        continue;
      }
      const { meta, id, at, sender } = opened.envelope;
      // A local failure stops here; the batch stays for the next sync, where
      // commands already applied are refused as replays.
      if (applyProjectCommand(meta.projectKey as string, opened.payload, { id, at, sender }))
        applied++;
    }
  }
  return applied;
}
