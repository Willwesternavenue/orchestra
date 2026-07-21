import { readFileSync } from 'node:fs';
import { OrchestratorError } from '../domain/errors.js';
import type { CommandDefinition, CommandPolicy } from '../types.js';

export function loadCommandPolicy(path: string): CommandPolicy {
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Command policy is not valid JSON: ${(error as Error).message}`);
  }
  if (raw?.schema_version !== '0.1' || typeof raw?.commands !== 'object' || raw.commands === null) {
    throw new OrchestratorError('COMMAND_NOT_ALLOWED', 'Command policy schema is invalid');
  }
  for (const [id, def] of Object.entries<any>(raw.commands)) {
    const valid =
      typeof def?.executable === 'string' && def.executable.length > 0 &&
      Array.isArray(def?.fixed_args) && def.fixed_args.every((a: unknown) => typeof a === 'string') &&
      def?.allow_extra_args === false &&
      typeof def?.timeout_seconds === 'number' && def.timeout_seconds > 0 &&
      typeof def?.network === 'boolean' &&
      typeof def?.mutates_files === 'boolean';
    if (!valid) {
      throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Command definition is invalid: ${id}`);
    }
  }
  return raw as CommandPolicy;
}

export function resolveCommand(policy: CommandPolicy, commandId: string): CommandDefinition {
  const def = policy.commands[commandId];
  if (!def) throw new OrchestratorError('COMMAND_NOT_ALLOWED', `Command is not in policy: ${commandId}`);
  return def;
}
