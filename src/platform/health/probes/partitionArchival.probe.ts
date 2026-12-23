import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from '../../../shared/shared.constants.js';
import { readArchivalResult } from '../../services/partitionArchival.service.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

/** The archiving runs every day. */
const MAX_AGE_MS = 3 * 24 * 60 * 60_000;

/** Whether the archiving of old partitions runs. What it had to leave is for PartitionsOverdueProbe. (svc-945-01) */
@Injectable()
export class PartitionArchivalProbe implements HealthProbe {
  readonly id = 'partition-archival';
  readonly kind = 'service' as const;
  readonly displayName = 'Partition archiving';

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async probe(): Promise<ProbeResult> {
    const result = await readArchivalResult(this.redis);
    if (!result) return { status: 'unknown' };
    if (Date.now() - Date.parse(result.at) > MAX_AGE_MS) return { status: 'down', errorSummary: `has not finished since ${result.at}` };
    return { status: 'up' };
  }
}

/**
 * Whether the old partitions go. One that stays grows the database, and data stays
 * longer than its retention, with nothing else to show for it. One customer's locked
 * bucket can keep this down for years, so it is apart from the probe above, and
 * `kf_partitions_overdue` counts them. (svc-950-05)
 */
@Injectable()
export class PartitionsOverdueProbe implements HealthProbe {
  readonly id = 'partitions-overdue';
  readonly kind = 'service' as const;
  readonly displayName = 'Overdue partitions';

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async probe(): Promise<ProbeResult> {
    const result = await readArchivalResult(this.redis);
    if (!result) return { status: 'unknown' };
    const { overdue } = result;
    if (overdue.length > 0) return { status: 'down', errorSummary: `${overdue.length} overdue: ${overdue.join(', ')}`.slice(0, 200), detail: { overdue } };
    return { status: 'up' };
  }
}
