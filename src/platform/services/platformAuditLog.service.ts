import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { PlatformAuditLog, PlatformAuditLogDTO } from '@kineticflux/shared-dto';
import type { PlatformAuditActorRole } from '@kineticflux/shared-dto/platform/platformAuditLog.entity';
import { getImpersonationContext } from '../helpers/impersonationContext.als.js';

// ── Pagination cursor helpers ─────────────────────────────────────────────────
// Composite (createdAt, id) keyset cursor. Matches the pattern already used by
// platformImpersonation.service.ts — encodes as base64url JSON for opaqueness.

interface AuditCursorPayload {
  t: string; // createdAt as Postgres writes it, with microseconds
  i: string; // row id (UUID)
}

function isAuditCursorPayload(v: unknown): v is AuditCursorPayload {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).t === 'string' && typeof (v as Record<string, unknown>).i === 'string';
}

function encodeAuditCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt, i: id })).toString('base64url');
}

function decodeAuditCursor(cursor: string): AuditCursorPayload | null {
  try {
    const obj: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return isAuditCursorPayload(obj) ? obj : null;
  } catch {
    return null;
  }
}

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
      // A JS Date has no microseconds, and the rows after the cursor would be skipped. (svc-086-01)
      .addSelect('CAST(a.createdAt AS text)', 'cursorAt')
      .orderBy('a.createdAt', 'DESC')
      .addOrderBy('a.id', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      // Composite (createdAt, id) keyset cursor prevents silent row skipping when
      // two audit rows share the same createdAt millisecond — matches the same
      // pattern already used by platformImpersonation.service.ts:listHistory.
      const decoded = decodeAuditCursor(input.cursor);
      if (decoded) {
        qb.andWhere('(a.createdAt, a.id) < (:cAt::timestamptz, :cId)', { cAt: decoded.t, cId: decoded.i });
      }
    }
    if (input.actorUserId) qb.andWhere('a.actorUserId = :uid', { uid: input.actorUserId });
    if (input.targetOrgId) qb.andWhere('a.targetOrgId = :tid', { tid: input.targetOrgId });
    if (input.action) qb.andWhere('a.action = :action', { action: input.action });
    if (input.impersonationSessionId) {
      qb.andWhere('a.impersonationSessionId = :sid', { sid: input.impersonationSessionId });
    }

    const { entities: rows, raw } = await qb.getRawAndEntities<{ cursorAt: string }>();
    const hasMore = rows.length > input.limit;
    const page = hasMore ? rows.slice(0, input.limit) : rows;
    const items = page.map((r) => ({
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
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeAuditCursor(raw[page.length - 1].cursorAt, last.id) : null;
    return { items, nextCursor };
  }
}
