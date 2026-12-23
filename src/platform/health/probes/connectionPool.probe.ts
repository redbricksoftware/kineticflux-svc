import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { Pool } from 'pg';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

interface PoolStats {
  active: number;
  idle: number;
  total: number;
  waiting: number;
}

/**
 * TypeORM's PostgresDriver holds the live `pg.Pool` on `.master`, but the base
 * `Driver` interface doesn't declare it. Narrow structurally to read the pool
 * counters without an `any` escape hatch.
 */
function getMasterPool(ds: DataSource): Pool | null {
  const master: unknown = (ds.driver as { master?: unknown }).master;
  if (master && typeof (master as Pool).totalCount === 'number') {
    return master as Pool;
  }
  return null;
}

@Injectable()
export class ConnectionPoolProbe implements HealthProbe {
  readonly id = 'connection-pool';
  readonly kind = 'store' as const;
  readonly displayName = 'Connection Pool';

  constructor(
    @InjectDataSource() private readonly writerDs: DataSource,
    @InjectDataSource('read') private readonly readDs: DataSource,
  ) {}

  // Reading pool counters is synchronous; we keep the Promise<ProbeResult>
  // return type to satisfy the HealthProbe contract but don't mark the method
  // async (there is nothing to await).
  probe(): Promise<ProbeResult> {
    try {
      const writerPool = getMasterPool(this.writerDs);
      const readPool = getMasterPool(this.readDs);

      // Return unknown (not up) when the pg.Pool object isn't yet accessible —
      // e.g. during startup. A null pool falsely reads as 0% utilization which
      // would produce a spurious down→up transition.
      if (!writerPool || !readPool) {
        return Promise.resolve({ status: 'unknown', errorSummary: 'connection pool not yet initialized' });
      }

      const writer = this.poolStats(writerPool);
      const read = this.poolStats(readPool);

      // Use waiting connections as the degraded signal: a non-zero wait queue
      // means queries are actually blocked waiting for a free slot, which is
      // the real sign of exhaustion. Utilization % alone is misleading on
      // small pools (max=5) where high-but-not-exhausted is normal.
      const degraded = writer.waiting > 0 || read.waiting > 0;

      return Promise.resolve({
        status: degraded ? 'down' : 'up',
        detail: { writer, read },
        ...(degraded ? { errorSummary: `Connection pool exhausted: writer waiting=${writer.waiting} read waiting=${read.waiting}` } : {}),
      });
    } catch (err) {
      return Promise.resolve({ status: 'unknown', errorSummary: cleanAndCut((err as Error).message, 200) });
    }
  }

  private poolStats(pool: Pool): PoolStats {
    return {
      active: pool.totalCount - pool.idleCount,
      idle: pool.idleCount,
      total: pool.totalCount,
      waiting: pool.waitingCount,
    };
  }
}
