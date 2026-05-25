import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

const PARENT_TABLES = ['flow_runs', 'flow_run_vertex_results', 'run_artifact'] as const;

@Injectable()
export class PartitionArchivalService {
  private readonly logger = new Logger(PartitionArchivalService.name);
  private readonly retentionMonths = Number(process.env.PARTITION_RETENTION_MONTHS ?? 6);

  constructor(private readonly dataSource: DataSource) {}

  @Cron('0 2 1 * *') // 1st of each month at 2am
  async archiveOldPartitions(): Promise<void> {
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    try {
      for (const table of PARENT_TABLES) {
        const partitions = await qr.query(
          `
          SELECT inhrelid::regclass::text AS partition_name
          FROM pg_inherits
          WHERE inhparent = $1::regclass
        `,
          [`"${table}"`],
        );

        const cutoff = new Date();
        cutoff.setMonth(cutoff.getMonth() - this.retentionMonths);

        for (const row of partitions) {
          const name: string = row.partition_name;
          // Skip default partition
          if (name.endsWith('_default')) continue;
          // Extract YYYY and MM from partition name pattern: {table}_y{YYYY}m{MM}
          const match = name.match(/_y(\d{4})m(\d{2})$/);
          if (!match) continue;
          const partDate = new Date(Number(match[1]), Number(match[2]) - 1, 1);
          if (partDate >= cutoff) continue;

          this.logger.log(`Archiving partition ${name} (older than ${this.retentionMonths} months)`);
          await qr.query(`ALTER TABLE "${table}" DETACH PARTITION ${name}`);
          await qr.query(`DROP TABLE ${name}`);
          this.logger.log(`Dropped partition ${name}`);
        }
      }
    } finally {
      await qr.release();
    }
  }
}
