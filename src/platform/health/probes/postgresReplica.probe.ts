import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { QueryConfig } from 'pg';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { PROBE_QUERY_TIMEOUT_MS, getMasterPool } from './pgProbeQueryTimeout.js';

@Injectable()
export class PostgresReplicaProbe implements HealthProbe {
  readonly id = 'postgres-replica';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (replica)';
  constructor(@InjectDataSource('read') private readonly ds: DataSource) {}
  async probe(): Promise<ProbeResult> {
    try {
      // 'read' is its own independent DataSource (see app.module.ts), not a
      // TypeORM replication.slaves entry — its driver's `.master` is the
      // read-pool's own pg.Pool, same shape as the primary probe.
      const pool = getMasterPool(this.ds);
      if (!pool) {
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
