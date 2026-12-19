import process from 'node:process';
import { windowsShellCommand } from '../../../../plugins/shared/windows-command.mjs';

/** A host command string; Windows transports argv outside cmd's parser. */
export function shellCommand(parts: string[]): string {
  if (process.platform === 'win32') return windowsShellCommand(parts);
  return parts
    .map((part) => (/^[\w./:@%+=,-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`))
    .join(' ');
}

/** A shell-string observer that stays silent and returns no decision if its launcher fails. */
export function silentShellCommand(parts: string[]): string {
  const command = shellCommand(parts);
  return process.platform === 'win32'
    ? `${command} >NUL 2>&1 & exit /b 0`
    : `${command} >/dev/null 2>&1 || true`;
}

/** The invocation inside an exact silent observer command. */
export function silentInvocation(command: string): string | null {
  const suffix =
    process.platform === 'win32' ? ' >NUL 2>&1 & exit /b 0' : ' >/dev/null 2>&1 || true';
  return command.endsWith(suffix) ? command.slice(0, -suffix.length) : null;
}
