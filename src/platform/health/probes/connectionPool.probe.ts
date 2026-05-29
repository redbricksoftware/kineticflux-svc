import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

interface PoolStats {
  active: number;
  idle: number;
  total: number;
  waiting: number;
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

  async probe(): Promise<ProbeResult> {
    try {
      const writer = this.getPoolStats(this.writerDs);
      const read = this.getPoolStats(this.readDs);

      const writerUtil = writer.total > 0 ? writer.active / writer.total : 0;
      const readUtil = read.total > 0 ? read.active / read.total : 0;
      const degraded = writerUtil > 0.8 || readUtil > 0.8;

      return {
        status: degraded ? 'down' : 'up',
        detail: { writer, read },
        ...(degraded
          ? { errorSummary: `Pool utilization high: writer=${Math.round(writerUtil * 100)}% read=${Math.round(readUtil * 100)}%` }
          : {}),
      };
    } catch (err) {
      return { status: 'unknown', errorSummary: (err as Error).message.slice(0, 200) };
    }
  }

  private getPoolStats(ds: DataSource): PoolStats {
    const pool = (ds.driver as any).master;
    if (!pool || typeof pool.totalCount !== 'number') {
      return { active: 0, idle: 0, total: 0, waiting: 0 };
    }
    return {
      active: pool.totalCount - pool.idleCount,
      idle: pool.idleCount,
      total: pool.totalCount,
      waiting: pool.waitingCount,
    };
  }
}
