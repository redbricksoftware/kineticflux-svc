import type { Writable } from 'node:stream';
import { createLogger } from '@kineticflux/logger';
import { redactSecretsFromText } from '../assist/tools/mutation/secret-pattern-detector.js';

/** What says where and why something failed. Not the bind parameters of a statement or its `detail`, which quotes the row, nor the arguments of a Redis command. */
const TOLD = ['code', 'errno', 'syscall', 'address', 'port', 'query', 'schema', 'table', 'column', 'constraint', 'severity', 'routine'];
const MAX_DEPTH = 5;

type Told = Record<string, unknown>;

export function describeError(error: unknown, depth = 0): Told {
  if (typeof error === 'string') return { message: redactSecretsFromText(error) };
  if (!(error instanceof Error)) return { message: `not an Error but ${error === null ? 'null' : typeof error}` };
  const from = error as unknown as Told;
  const told: Told = { type: error.name, message: redactSecretsFromText(error.message), stack: redactSecretsFromText(error.stack ?? '') };
  for (const key of TOLD) {
    const value = from[key];
    if (typeof value === 'string') told[key] = redactSecretsFromText(value);
    else if (typeof value === 'number') told[key] = value;
  }
  const command = (from.command as { name?: unknown } | undefined)?.name;
  if (typeof command === 'string') told.command = command;
  if (depth < MAX_DEPTH) {
    if (error.cause !== undefined) told.cause = describeError(error.cause, depth + 1);
    if (Array.isArray(from.errors)) told.errors = from.errors.slice(0, MAX_DEPTH).map((e) => describeError(e, depth + 1));
  }
  return told;
}

/**
 * Logs an error of a time when there is no app yet, and svc may exit at once (svc-1012-01). To stderr, which
 * is written before the process ends; the output for a developer goes through a thread and would be lost.
 */
export function logBootError(level: 'warn' | 'fatal', message: string, error: unknown, destination: Writable = process.stderr): void {
  createLogger({ service: 'svc', destination })[level](message, { error: describeError(error) });
}
