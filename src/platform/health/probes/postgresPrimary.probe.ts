import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { QueryConfig } from 'pg';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { PROBE_QUERY_TIMEOUT_MS, getMasterPool } from './pgProbeQueryTimeout.js';

@Injectable()
export class PostgresPrimaryProbe implements HealthProbe {
  readonly id = 'postgres-primary';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (primary)';
  constructor(@InjectDataSource() private readonly ds: DataSource) {}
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
      return { status: 'down', errorSummary: (err as Error).message.slice(0, 200) };
    }
  }
}
