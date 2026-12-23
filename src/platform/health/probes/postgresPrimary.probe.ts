import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { QueryConfig } from 'pg';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { PROBE_QUERY_TIMEOUT_MS, getMasterPool } from './pgProbeQueryTimeout.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class PostgresPrimaryProbe implements HealthProbe {
  readonly id = 'postgres-primary';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (primary)';
  // svc-qa-p2: dedicated max:1 pool (app.module.ts 'health-primary'), NOT the
  // shared app writer pool — isolates probe pressure from real write traffic
  // (BUG-QA-5 / SVC-PERF-056 closed the leaked-connection failure mode; this
  // closes the remaining pool-slot-contention one).
  constructor(@InjectDataSource('health-primary') private readonly ds: DataSource) {}
  async probe(): Promise<ProbeResult> {
    try {
      const pool = getMasterPool(this.ds);
      if (!pool) {
        // Pool not yet accessible (e.g. mid-boot) — fall back to the plain
        // TypeORM query rather than reporting a false 'down'. No query_timeout
        // available on this path, but it is a narrow, transient boot window.
        await this.ds.query('SELECT 1');
        return { status: 'up' };
      }
      const queryConfig: QueryConfig & { query_timeout: number } = { text: 'SELECT 1', query_timeout: PROBE_QUERY_TIMEOUT_MS };
      await pool.query(queryConfig);
      return { status: 'up' };
    } catch (err) {
      return { status: 'down', errorSummary: cleanAndCut((err as Error).message, 200) };
    }
  }
}
