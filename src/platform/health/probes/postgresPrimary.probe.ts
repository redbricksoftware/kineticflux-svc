import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

@Injectable()
export class PostgresPrimaryProbe implements HealthProbe {
  readonly id = 'postgres-primary';
  readonly kind = 'store' as const;
  readonly displayName = 'Postgres (primary)';
  constructor(@InjectDataSource() private readonly ds: DataSource) {}
  async probe(): Promise<ProbeResult> {
    try {
      await this.ds.query('SELECT 1');
      return { status: 'up' };
    } catch (err) {
      return { status: 'down', errorSummary: (err as Error).message.slice(0, 200) };
    }
  }
}
