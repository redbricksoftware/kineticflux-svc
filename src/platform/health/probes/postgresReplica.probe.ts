import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { QueryConfig } from 'pg';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { PROBE_QUERY_TIMEOUT_MS, getMasterPool } from './pgProbeQueryTimeout.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

@Injectable()
export class PostgresReplicaProbe implements HealthProbe {
  readonly id = 'postgres-replica';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (replica)';
  // svc-qa-p2: dedicated max:1 pool (app.module.ts 'health-replica'), NOT the
  // shared app read pool — isolates probe pressure from real read traffic.
  // Same DB_READ_* target as the app read pool, just a second physical
  // connection so probe checkouts can never compete with it for a slot.
  constructor(@InjectDataSource('health-replica') private readonly ds: DataSource) {}
  async probe(): Promise<ProbeResult> {
    try {
      // 'health-replica' is its own independent DataSource (see app.module.ts),
      // not a TypeORM replication.slaves entry — its driver's `.master` is its
      // own pg.Pool, same shape as the primary probe.
      const pool = getMasterPool(this.ds);
      if (!pool) {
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
