/**
 * SchedulePollerService — skeleton for future SCHEDULE-kind trigger firing.
 *
 * The SCHEDULE trigger kind (TriggerKindENUM.SCHEDULE) exists in the enum and
 * migration but the full scheduling infrastructure (nextFireAt column, cron
 * expression on Trigger, BullMQ repeatable jobs) has not been built yet.
 *
 * This file is a pre-wire placeholder that:
 *   1. Establishes the QueryBuilder shape the future picker will use.
 *   2. Ensures `flow.deletedDate IS NULL` is in the query from day one (per the
 *      flow soft-delete spec §5 — "the pick query joins flows and filters
 *      flow.deletedDate IS NULL").
 *
 * When the scheduler is fully implemented, extend this service with the
 * nextFireAt lookup and the BullMQ enqueue logic. Do NOT remove the
 * `flow.deletedDate IS NULL` join condition.
 *
 * NOTE (W3 code-review): this service is registered in TriggersModule as a
 * provider so the Nest DI container can inject it when the full implementation
 * lands.  It has no callers today; removing it from the module would make it
 * invisible to new contributors and risk the querybuilder shape drifting.
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';

export interface DueTriggerRow {
  triggerId: string;
  flowId: string;
  organizationId: string;
}

@Injectable()
export class SchedulePollerService {
  constructor(@InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>) {}

  /**
   * Returns SCHEDULE-kind triggers whose flow is NOT soft-deleted and which
   * are enabled.
   *
   * NOTE: When the full scheduler is built, this method should also filter by
   * `nextFireAt <= NOW()` and `kind = SCHEDULE` using a nextFireAt column on
   * Trigger. The `flow.deletedDate IS NULL` join is pre-wired here so it cannot
   * be accidentally omitted during that future implementation.
   *
   * The query intentionally uses a leftJoin + andWhere so it compiles today
   * without a nextFireAt column. Replace with the full query once the column
   * migration lands.
   */
  async pickDueScheduleTriggers(): Promise<DueTriggerRow[]> {
    const rows = await this.triggersRead
      .createQueryBuilder('trigger')
      .innerJoin(Flow, 'flow', 'flow.flowId = trigger.flowId AND flow.deletedDate IS NULL')
      .where('trigger.kind = :kind', { kind: TriggerKindENUM.SCHEDULE })
      .andWhere('trigger.enabled = true')
      .select(['trigger.triggerId', 'trigger.flowId', 'trigger.organizationId'])
      .getRawMany<{ trigger_triggerId: string; trigger_flowId: string; trigger_organizationId: string }>();

    return rows.map((r) => ({
      triggerId: r.trigger_triggerId,
      flowId: r.trigger_flowId,
      organizationId: r.trigger_organizationId,
    }));
  }
}
