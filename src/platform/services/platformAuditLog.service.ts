import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { PlatformAuditLog, PlatformAuditLogDTO } from '@kineticflux/shared-dto';
import type { PlatformAuditActorRole } from '@kineticflux/shared-dto/dist/platform/platformAuditLog.entity';
import { getImpersonationContext } from '../helpers/impersonationContext.als';

export interface AuditPlatformActionInput {
  actorUserId: string;
  actorRole: PlatformAuditActorRole;
  action: string;
  targetOrgId?: string | null;
  targetResourceType?: string | null;
  targetResourceId?: string | null;
  metadata?: Record<string, unknown> | null;
  impersonationSessionId?: string | null;
}

export interface ListAuditLogInput {
  limit: number;
  cursor?: string | null;
  actorUserId?: string;
  targetOrgId?: string;
  action?: string;
  impersonationSessionId?: string;
}

@Injectable()
export class PlatformAuditLogService {
  constructor(
    @InjectRepository(PlatformAuditLog)
    private readonly writeRepo: Repository<PlatformAuditLog>,
    @InjectRepository(PlatformAuditLog, 'read')
    private readonly readRepo: Repository<PlatformAuditLog>,
  ) {}

  async auditPlatformAction(input: AuditPlatformActionInput, manager?: EntityManager): Promise<void> {
    const impCtx = getImpersonationContext();
    const impersonationSessionId = input.impersonationSessionId !== undefined ? input.impersonationSessionId : (impCtx?.sessionId ?? null);

    const row: Partial<PlatformAuditLog> = {
      actorUserId: input.actorUserId,
      actorRole: input.actorRole,
      action: input.action,
      targetOrgId: input.targetOrgId ?? null,
      targetResourceType: input.targetResourceType ?? null,
      targetResourceId: input.targetResourceId ?? null,
      metadata: input.metadata ?? null,
      impersonationSessionId,
    };
    if (manager) {
      await manager.save(PlatformAuditLog, row);
    } else {
      await this.writeRepo.save(row);
    }
  }

  async listAuditLog(input: ListAuditLogInput): Promise<{ items: PlatformAuditLogDTO[]; nextCursor: string | null }> {
    const qb = this.readRepo
      .createQueryBuilder('a')
      .orderBy('a.createdAt', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      qb.andWhere('a.createdAt < :cursor', { cursor: new Date(input.cursor) });
    }
    if (input.actorUserId) qb.andWhere('a.actorUserId = :uid', { uid: input.actorUserId });
    if (input.targetOrgId) qb.andWhere('a.targetOrgId = :tid', { tid: input.targetOrgId });
    if (input.action) qb.andWhere('a.action = :action', { action: input.action });
    if (input.impersonationSessionId) {
      qb.andWhere('a.impersonationSessionId = :sid', { sid: input.impersonationSessionId });
    }

    const rows = await qb.getMany();
    const hasMore = rows.length > input.limit;
    const items = (hasMore ? rows.slice(0, input.limit) : rows).map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      actorUserId: r.actorUserId,
      actorRole: r.actorRole,
      action: r.action,
      targetOrgId: r.targetOrgId,
      targetResourceType: r.targetResourceType,
      targetResourceId: r.targetResourceId,
      metadata: r.metadata,
      impersonationSessionId: r.impersonationSessionId ?? null,
    }));
    const nextCursor = hasMore ? items[items.length - 1].createdAt : null;
    return { items, nextCursor };
  }
}
