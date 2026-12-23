import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { KFLogger } from '@kineticflux/logger';
import { QueryFailedError } from 'typeorm';

describe('what is logged when svc does not start (svc-1012-01)', () => {
  let text: string;
  let logger: KFLogger;
  const failed = (err: unknown) => logger.error('FATAL boot error', { err });
  const line = () => JSON.parse(text.trim().split('\n').at(-1)!) as { level: string; msg: string; err: Record<string, unknown> };
  beforeEach(() => {
    text = '';
    logger = new KFLogger({ service: 'svc', destination: new Writable({ write: (chunk: Buffer, _, done) => ((text += chunk.toString()), done()) }) });
  });

  const query = () => {
    const driver = Object.assign(new Error('duplicate key value violates unique constraint "UQ_users"'), {
      severity: 'ERROR',
      code: '23505',
      constraint: 'UQ_users',
      table: 'users',
      detail: 'Key (email)=(HIDE-1) already exists.',
      where: 'COPY users, line 1, column email: "HIDE-2"',
    });
    return new QueryFailedError('INSERT INTO "users" VALUES ($1)', ['HIDE-3'], driver);
  };
  const redis = () => Object.assign(new Error('WRONGPASS invalid username-password pair'), { command: { name: 'auth', args: ['HIDE-4'] } });

  it('a failed migration: code, SQL, constraint and stack, not the values', () => {
    failed(query());
    expect(line().msg).toBe('FATAL boot error');
    expect(line().err).toMatchObject({ type: 'QueryFailedError', code: '23505', constraint: 'UQ_users', table: 'users', query: 'INSERT INTO "users" VALUES ($1)' });
    expect(line().err.stack).toContain('bootErrors.spec');
    expect(text).not.toContain('HIDE');
  });

  it('a refused login at Redis: the command, not what it was given, and nothing that is not known', () => {
    failed(redis());
    expect(line().err).toMatchObject({ message: 'WRONGPASS invalid username-password pair', command: { name: 'auth' } });
    failed(Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input: 'redis://:HIDE-5@h' }));
    expect(line().err).toMatchObject({ type: 'TypeError', code: 'ERR_INVALID_URL' });
    failed({ password: 'HIDE-6' });
    expect(text).not.toContain('HIDE');
  });

  it('the same for what is inside of an error, and one that is its own cause ends', () => {
    failed(new Error('outer', { cause: query() }));
    failed(new AggregateError([redis()], 'all failed'));
    expect(text).toContain('WRONGPASS');
    const round = new Error('round');
    round.cause = round;
    failed(round);
    expect(text).not.toContain('HIDE');
  });

  it('what Nest prints when a provider fails', async () => {
    class Failing {}
    const useFactory = () => {
      throw query();
    };
    Module({ providers: [{ provide: 'x', useFactory }] })(Failing);
    await expect(NestFactory.create(Failing, { logger, abortOnError: false })).rejects.toThrow('duplicate key');
    expect(line().err).toMatchObject({ type: 'QueryFailedError', code: '23505' });
    expect(text).not.toContain('HIDE');
  });

  it('main.ts and tracing.ts print no error as it is, and Nest starts with this logger', () => {
    const [main, tracing] = ['main.ts', 'tracing.ts'].map((file) => readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8'));
    for (const source of [main, tracing]) expect(source).not.toMatch(/console\.\w+\([^)]*\berr/);
    expect(main).toMatch(/NestFactory\.create\(AppModule, \{[^}]*logger,/);
    expect(main).toContain("logger.error('FATAL boot error', { err })");
    expect(tracing).toContain("telemetry disabled', { err })");
  });
});
