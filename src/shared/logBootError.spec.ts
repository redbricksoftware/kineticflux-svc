import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { QueryFailedError } from 'typeorm';
import { logBootError } from './logBootError.js';

function logged(error: unknown): { text: string; line: { level: string; msg: string; error: Record<string, unknown> } } {
  let text = '';
  logBootError('fatal', 'FATAL boot error', error, new Writable({ write: (chunk: Buffer, _, done) => ((text += chunk.toString()), done()) }));
  return { text, line: JSON.parse(text) as ReturnType<typeof logged>['line'] };
}

describe('what is logged when svc does not start (svc-1012-01)', () => {
  it('a failed migration: code, SQL, constraint and stack, not the values', () => {
    const fromPg = Object.assign(new Error('duplicate key value violates unique constraint "UQ_users"'), { code: '23505', constraint: 'UQ_users', table: 'users', detail: 'Key (email)=(jane@acme.test) already exists.', where: 'jane@acme.test' });
    const { text, line } = logged(new QueryFailedError('INSERT INTO "users" VALUES ($1, $2)', ['jane@acme.test', 'hunter2-hash'], fromPg));
    expect(line).toMatchObject({ level: 'fatal', msg: 'FATAL boot error', error: { type: 'QueryFailedError', code: '23505', constraint: 'UQ_users', table: 'users', query: 'INSERT INTO "users" VALUES ($1, $2)' } });
    expect(line.error.stack).toContain('logBootError.spec');
    expect(text).not.toMatch(/jane@acme|hunter2/);
  });

  it('a refused login at Redis: the command, not what it was given, also as a cause or one of several', () => {
    const refused = Object.assign(new Error('WRONGPASS invalid username-password pair or user is disabled.'), { command: { name: 'auth', args: ['default', 'pw-of-redis'] } });
    for (const error of [refused, new Error('no Redis', { cause: refused }), new AggregateError([refused], 'all failed')]) {
      const { text } = logged(error);
      expect(text).toContain('"command":"auth"');
      expect(text).toContain('WRONGPASS');
      expect(text).not.toContain('pw-of-redis');
    }
  });

  it('an address with a password in the text, and what is no Error', () => {
    expect(logged(new Error('cannot use postgres://svc:pg-Pass-w0rd@db.internal/kf')).text).not.toContain('pg-Pass-w0rd');
    expect(logged('stopped').line.error).toEqual({ message: 'stopped' });
    expect(logged({ password: 'pw-1' }).text).not.toContain('pw-1');
  });

  it('an error that is its own cause ends', () => {
    const error = new Error('round');
    error.cause = error;
    expect(logged(error).text).toContain('round');
  });

  it.each(['main.ts', 'tracing.ts'])('%s prints no error as it is', (file) => {
    const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
    expect(source).toContain('logBootError(');
    expect(source).not.toMatch(/console\.\w+\([^)]*\berr/);
  });
});
