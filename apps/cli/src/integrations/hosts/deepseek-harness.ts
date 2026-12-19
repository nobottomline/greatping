import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nativeErrorSteps } from '../events';
import type { HostProfile } from './types';

export const deepseekHarness = {
  id: 'deepseek-harness',
  alertHost: 'deepseek-harness',
  name: 'DeepSeek Harness',
  aliases: ['deepseek'],
  command: 'dsh',
  traces: () => {
    const path = process.env.DSH_HOME || join(homedir(), '.dsh');
    return existsSync(path) ? path : undefined;
  },
  native: {
    engine: 'dsh',
    // A public preview with announced breaking changes.
    versions: 'exact',
    npm: { name: '@deepseek-ai/dsh', entry: 'lib/bin.js' },
    registration: {
      kind: 'overlay',
      file: 'cordis.patch.yml',
      pluginId: 'greatping-preview',
      launch: ['dsh', 'web', '--patch'],
    },
    events: ['Started', 'Finished', 'Error', 'PromptOpen', 'PromptClose', 'SessionEnd'],
    optIn: true,
  },
  steps: (input, options) =>
    input.hook_event_name === 'PromptOpen' && input.reason !== 'permission'
      ? []
      : nativeErrorSteps(input, options),
  session: (input) => input.session_id,
  detached: false,
  signals: {
    permission: { event: 'PromptOpen' },
    finished: { event: 'Finished', gate: 'finished' },
    error: { event: 'Error' },
  },
  activation: 'start the local Web profile with the GreatPing overlay and open a foreground tab',
} satisfies HostProfile;
