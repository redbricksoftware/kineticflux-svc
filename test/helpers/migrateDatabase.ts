import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** Runs svc's own `migration:run` against the database that `env` (DB_*) names. */
export async function migrateDatabase(env: Record<string, string>): Promise<void> {
  await promisify(execFile)('npm', ['run', 'migration:run'], {
    // Jest runs this file from the repository root in every tier.
    cwd: process.cwd().endsWith('test') ? join(process.cwd(), '..') : process.cwd(),
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}
