import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nativeErrorSteps } from '../events';
import type { HostProfile } from './types';

export function kiloHome(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'kilo');
}

export const kilo = {
  id: 'kilo',
  alertHost: 'kilo',
  name: 'Kilo CLI',
  aliases: [],
  command: 'kilo',
  traces: () => (existsSync(kiloHome()) ? kiloHome() : undefined),
  native: {
    engine: 'kilo',
    // Kilo releases often; its plugin API is OpenCode 1.x's.
    versions: 'major',
    registration: { kind: 'module', path: () => join(kiloHome(), 'plugins', 'greatping.js') },
    events: ['Started', 'Finished', 'Error', 'PromptOpen', 'PromptClose', 'SessionEnd'],
    bundledTools: true,
    userSkill: true,
  },
  steps: (input, options) =>
    input.hook_event_name === 'PromptOpen' &&
    input.reason !== 'question' &&
    input.reason !== 'permission'
      ? []
      : nativeErrorSteps(input, options),
  session: (input) => input.session_id,
  cwd: (input) => input.cwd,
  detached: false,
  signals: {
    permission: { event: 'PromptOpen' },
    question: { event: 'PromptOpen' },
    finished: { event: 'Finished', gate: 'finished' },
    error: { event: 'Error' },
  },
  skillDir: () => join(homedir(), '.kilo', 'skills', 'greatping'),
  activation: 'restart Kilo CLI to load the GreatPing adapter',
  mcpClient: (name) => name === 'kilo',
} satisfies HostProfile;
