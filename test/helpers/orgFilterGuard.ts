import { existsSync } from 'node:fs';
import { getDataSourceToken } from '@nestjs/typeorm';
import { TestingModule } from '@nestjs/testing';
import type { DataSource, QueryRunner } from 'typeorm';
import { installMissingOrgFilterGuard } from '../../src/assist/guards/missing-org-filter.guard.js';

/** `at name (/path/file.ts:1:2)`, also as a URL. */
const FRAME = /(?:file:\/\/)?([\\/][^()]*?[\\/](src|test)[\\/][^()]*?\.[cm]?[jt]s):\d+:\d+\)?$/;
const known = new Map<string, boolean>();

/** TypeORM is not published with its sources, and its source map puts them into the `src` of svc. */
function exists(file: string): boolean {
  if (!known.has(file)) known.set(file, existsSync(file));
  return known.get(file)!;
}

/** Whether the nearest caller outside of the libraries is a spec, a helper of the specs or a migration, and not svc. */
export function isFromSpec(stack: string): boolean {
  for (const line of stack.split('\n')) {
    const [, file, folder] = FRAME.exec(line) ?? [];
    if (!file || /node_modules|orgFilterGuard|missing-org-filter/.test(file) || !exists(file)) continue;
    return folder === 'test' || /[\\/]src[\\/]migrations[\\/]/.test(file);
  }
  return false;
}

function callStack(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  return stack;
}

/** The guard for the statements of svc. Those of the specs prepare and read rows of any organization. */
function guard(dataSource: DataSource): void {
  installMissingOrgFilterGuard(dataSource);
  const create = dataSource.createQueryRunner.bind(dataSource);
  dataSource.createQueryRunner = (mode) => {
    const runner = create(mode);
    const query = runner.query.bind(runner) as (sql: string, ...rest: unknown[]) => Promise<unknown>;
    runner.query = ((sql: string, ...rest: unknown[]) => query(isFromSpec(callStack()) ? `/* @cross-org: a spec */ ${sql}` : sql, ...rest)) as QueryRunner['query'];
    return runner;
  };
}

/**
 * Puts the guard of main.ts on every app that a spec builds: a statement of svc without its organization fails
 * on a developer's machine and in staging, and so it must fail here (svc-1018-01).
 */
export function guardEveryApp(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the module as `this` below
  const create = TestingModule.prototype.createNestApplication as (this: TestingModule, ...args: unknown[]) => unknown;
  TestingModule.prototype.createNestApplication = function (this: TestingModule, ...args: unknown[]) {
    for (const token of [getDataSourceToken(), getDataSourceToken('read')]) {
      let dataSource: DataSource;
      try {
        dataSource = this.get<DataSource>(token, { strict: false });
      } catch {
        continue; // an app without a database
      }
      guard(dataSource);
    }
    return create.apply(this, args);
  } as typeof TestingModule.prototype.createNestApplication;
}
