import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { SHARED_REDIS_CLIENT } from '../../../shared/shared.constants.js';
import { ARCHIVAL_RESULT_KEY, type ArchivalResult } from '../../services/partitionArchival.service.js';
import type { HealthProbe, ProbeResult } from './healthProbe.interface.js';

/** The archiving runs every day. */
const MAX_AGE_MS = 3 * 24 * 60 * 60_000;

/**
 * Whether the old partitions go. One that stays grows the database, and data stays
 * longer than its retention, with nothing else to show for it. (svc-945-01)
 */
@Injectable()
export class PartitionArchivalProbe implements HealthProbe {
  readonly id = 'partition-archival';
  readonly kind = 'service' as const;
  readonly displayName = 'Partition archiving';

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  async probe(): Promise<ProbeResult> {
    let stored: string | null;
    try {
      stored = await this.redis.get(ARCHIVAL_RESULT_KEY);
    } catch {
      // The Redis probes report that. It says nothing about the partitions.
      return { status: 'unknown' };
    }
    if (!stored) return { status: 'unknown' };

    const { at, overdue } = JSON.parse(stored) as ArchivalResult;
    if (Date.now() - Date.parse(at) > MAX_AGE_MS) return { status: 'down', errorSummary: `has not finished since ${at}` };
    if (overdue.length > 0) return { status: 'down', errorSummary: `${overdue.length} overdue: ${overdue.join(', ')}`.slice(0, 200), detail: { overdue } };
    return { status: 'up' };
  }
}
