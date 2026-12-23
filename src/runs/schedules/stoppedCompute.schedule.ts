import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { metrics } from '@opentelemetry/api';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const LOCK = 'stopped-compute:watch-leader';
const LOCK_TTL_MS = 10 * 60_000;

/**
 * The organizations whose free compute that ended because our worker was stopped is more than the allowance
 * for losses, both of the last 30 days. The allowance is read as in the trigger of AddComputeLossAllowance,
 * and the condition on the runs is that of its index.
 */
export const STOPPED_OVER_ALLOWANCE_SQL = `/* @cross-org: watches the stops of all organizations */
  SELECT s."organizationId", s."stops", (s."ms" / 60000)::int AS "minutes", a."minutes"::int AS "allowance"
    FROM (SELECT r."organizationId", count(*)::int AS "stops", sum((e ->> 'ms')::bigint) AS "ms"
            FROM "flow_runs" r, jsonb_array_elements(r."computeAttempts") e
           WHERE r."computeAttempts" @> '[{"lost": true}]' AND r."enqueuedAt" > now() - interval '90 days'
             AND e @> '{"stopped": true, "free": true}'
             AND (e ->> 'seen')::bigint > extract(epoch FROM now() - interval '30 days') * 1000
           GROUP BY r."organizationId") s,
         (SELECT COALESCE((SELECT "value"::bigint FROM "platform_settings" WHERE "key" = 'compute_loss_allowance_minutes' AND "value" ~ '^\\s*\\d{1,9}\\s*$'), 600) AS "minutes") a
   WHERE s."ms" > a."minutes" * 60000
   ORDER BY s."ms" DESC`;

interface StoppedOverAllowance {
  organizationId: string;
  stops: number;
  minutes: number;
  allowance: number;
}

/**
 * Nobody pays for an attempt that ended because we stopped its worker, however many there are (D117). A flow
 * could bring that about on purpose, by blocking its worker until the platform replaces it. So once a day
 * this says which organizations have more of it than the allowance for other losses. It charges nothing.
 */
@Injectable()
export class StoppedComputeSchedule {
  private readonly log = new Logger(StoppedComputeSchedule.name);
  private readonly over = metrics.getMeter('kf-svc').createCounter('kf.flow_compute.stopped_over_allowance_total', {
    description: 'Organizations whose free compute of stopped workers is above the loss allowance, counted once a day each',
  });

  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsRead: Repository<FlowRun>,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_5AM, { name: 'stopped-compute-watch' })
  async watch(): Promise<void> {
    try {
      // Not released at the end, so that a server whose clock is behind does not say it again.
      if (!(await this.leaderLock.acquire(LOCK, LOCK_TTL_MS))) return;
      for (const { organizationId, stops, minutes, allowance } of await this.runsRead.query<StoppedOverAllowance[]>(STOPPED_OVER_ALLOWANCE_SQL)) {
        this.over.add(1);
        this.log.warn(`stopped-compute org=${organizationId}: ${minutes} free minutes in ${stops} attempts whose worker was stopped, in 30 days; the allowance for losses is ${allowance}`);
      }
    } catch (err) {
      this.log.error(`the compute of stopped workers could not be looked at: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  }
}
