import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Organization, PlatformEventLog, PlatformEventLogDTO, PlatformEventLogListDTO, User } from '@kineticflux/shared-dto';
import { redactEvent, applySizeCap } from './platformEventLogRedaction';
import { PlatformEventLogStream } from './platformEventLogStream';
import { decodeCursor, encodeCursor, ListInput, validateListInput } from './platformEventLogQuery';
import { getImpersonationContext } from '../helpers/impersonationContext.als';

export interface RecordInput {
  eventName: string;
  organizationId: string | null;
  actorUserId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

@Injectable()
export class PlatformEventLogService {
  private readonly logger = new Logger(PlatformEventLogService.name);

  constructor(
    @InjectRepository(PlatformEventLog) private readonly writer: Repository<PlatformEventLog>,
    @InjectRepository(PlatformEventLog, 'read') private readonly reader: Repository<PlatformEventLog>,
    private readonly stream: PlatformEventLogStream,
  ) {}

  async record(input: RecordInput): Promise<void> {
    try {
      const { payload: redacted, status } = redactEvent(input.eventName, input.payload);
      const capped = applySizeCap(redacted);

      const impCtx = getImpersonationContext();
      const row = this.writer.create({
        eventName: input.eventName,
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        payload: capped,
        redactionStatus: status,
        occurredAt: input.occurredAt,
        impersonationSessionId: impCtx?.sessionId ?? null,
      });
      const saved = await this.writer.save(row);

      // Push to SSE stream after persist (best-effort).
      try {
        this.stream.push(this.toDTO(saved));
      } catch (err) {
        this.logger.warn('platform_event_log stream push failed', err);
      }
    } catch (err) {
      this.logger.error('platform_event_log persist failed', err);
      // INTENTIONAL: swallow. Event log is observability, not auditability.
    }
  }

  toDTO(row: PlatformEventLog): PlatformEventLogDTO {
    return {
      id: row.id,
      occurredAt: row.occurredAt.toISOString(),
      eventName: row.eventName,
      organizationId: row.organizationId,
      organization: null,       // joined-in by the read endpoint (Task 14), not here
      actorUserId: row.actorUserId,
      actor: null,              // joined-in by the read endpoint (Task 14), not here
      redactionStatus: row.redactionStatus,
      payload: row.payload,
      impersonationSessionId: row.impersonationSessionId ?? null,
    };
  }

  async listEvents(input: ListInput, now: Date = new Date()): Promise<PlatformEventLogListDTO> {
    validateListInput(input, now);

    const limit = Math.min(input.limit ?? 50, 200);
    const since = input.since ? new Date(input.since) : new Date(now.getTime() - 24 * 3600_000);
    const until = input.until ? new Date(input.until) : now;
    const cursor = decodeCursor(input.cursor);
    const statuses = input.redactionStatus
      ? input.redactionStatus.split(',').map((s) => s.trim())
      : null;

    const qb = this.reader.createQueryBuilder('pel')
      .where('pel.occurredAt >= :since AND pel.occurredAt <= :until', { since, until });

    if (input.eventName) {
      if (input.eventName.endsWith('*')) {
        qb.andWhere('pel.eventName LIKE :ev', { ev: input.eventName.slice(0, -1) + '%' });
      } else {
        qb.andWhere('pel.eventName = :ev', { ev: input.eventName });
      }
    }
    if (input.organizationId) qb.andWhere('pel.organizationId = :oid', { oid: input.organizationId });
    if (input.actorUserId)    qb.andWhere('pel.actorUserId = :aid',   { aid: input.actorUserId });
    if (statuses)             qb.andWhere('pel.redactionStatus IN (:...statuses)', { statuses });
    if (cursor) {
      qb.andWhere('(pel.occurredAt, pel.id) < (:cOccurredAt, :cId)', {
        cOccurredAt: cursor.occurredAt, cId: cursor.id,
      });
    }

    qb.orderBy('pel.occurredAt', 'DESC').addOrderBy('pel.id', 'DESC').limit(limit + 1);

    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    // Batched org + actor join.
    const orgIds = [...new Set(page.map((r) => r.organizationId).filter(Boolean) as string[])];
    const actorIds = [...new Set(page.map((r) => r.actorUserId).filter(Boolean) as string[])];

    const [orgs, actors] = await Promise.all([
      orgIds.length
        ? this.reader.manager.find(Organization, { where: { organizationId: In(orgIds) } as any })
        : Promise.resolve([] as Organization[]),
      actorIds.length
        ? this.reader.manager.find(User, { where: { userId: In(actorIds) } as any })
        : Promise.resolve([] as User[]),
    ]);

    const orgMap = new Map(orgs.map((o: any) => [o.organizationId, { name: o.name, externalOrgId: o.externalOrgId ?? null }]));
    const actorMap = new Map(actors.map((u: any) => [u.userId, { email: u.emailOrUserName, fullName: u.name }]));

    const items = page.map((r) => ({
      ...this.toDTO(r),
      organization: r.organizationId ? orgMap.get(r.organizationId) ?? null : null,
      actor:        r.actorUserId    ? actorMap.get(r.actorUserId) ?? null  : null,
    }));

    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.occurredAt, last.id) : null;

    return { items, nextCursor };
  }
}
