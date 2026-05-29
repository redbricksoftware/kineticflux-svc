import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Alert, AlertRowDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ListAlertsQueryDTO } from '../dto/listAlerts.dto.js';

const DEFAULT_SINCE_MS = 60 * 60 * 1000; // last hour
const DEFAULT_LIMIT = 50;

/**
 * Read-side queries for `Alert`. Always uses the read replica.
 *
 * Cross-org reads return 404 (NotFoundException), never 403 — per
 * `processes/conventions/rbac-and-roles.md` we never leak existence.
 */
@Injectable()
export class AlertsQueryService {
  constructor(@InjectRepository(Alert, 'read') private readonly alertsReadRepo: Repository<Alert>) {}

  async list(organizationId: string, q: ListAlertsQueryDTO): Promise<AlertRowDTO[]> {
    const qb = this.alertsReadRepo.createQueryBuilder('alert');
    qb.andWhere('alert.organizationId = :orgId', { orgId: organizationId });

    const since = q.since ? new Date(q.since) : new Date(Date.now() - DEFAULT_SINCE_MS);
    qb.andWhere('alert.createdAt >= :since', { since });
    if (q.until) {
      qb.andWhere('alert.createdAt <= :until', { until: new Date(q.until) });
    }

    if (q.severity?.length) {
      qb.andWhere('alert.severity IN (:...severity)', { severity: q.severity });
    }
    if (q.source?.length) {
      qb.andWhere('alert.source IN (:...source)', { source: q.source });
    }
    if (q.kind?.length) {
      qb.andWhere('alert.kind IN (:...kind)', { kind: q.kind });
    }

    const ackOnly = q.ackOnly ?? 'unacked';
    if (ackOnly === 'unacked') qb.andWhere('alert.ackAt IS NULL');
    else if (ackOnly === 'acked') qb.andWhere('alert.ackAt IS NOT NULL');

    const resolved = q.resolved ?? 'unresolved';
    if (resolved === 'unresolved') qb.andWhere('alert.resolvedAt IS NULL');
    else if (resolved === 'resolved') qb.andWhere('alert.resolvedAt IS NOT NULL');

    qb.orderBy('alert.createdAt', 'DESC');
    qb.take(q.limit ?? DEFAULT_LIMIT);

    const rows = await qb.getMany();
    return rows.map((r) => this.toDTO(r));
  }

  async get(organizationId: string, alertId: string): Promise<AlertRowDTO> {
    const row = await this.alertsReadRepo.findOne({ where: { alertId, organizationId } });
    if (!row) throw new NotFoundException(`Alert not found: ${alertId}`);
    return this.toDTO(row);
  }

  /** Exposed for the SSE controller (Phase 2) to seed snapshots. */
  toDTO(row: Alert): AlertRowDTO {
    const createdAt = row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt);
    return {
      alertId: row.alertId,
      organizationId: row.organizationId,
      kind: row.kind,
      severity: row.severity,
      title: row.title,
      body: row.body,
      source: row.source,
      sourceId: row.sourceId,
      impact: row.impact ?? {},
      ackedAt: row.ackAt ? (row.ackAt instanceof Date ? row.ackAt.toISOString() : new Date(row.ackAt).toISOString()) : null,
      ackedByUserId: row.ackBy,
      resolvedAt: row.resolvedAt ? (row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : new Date(row.resolvedAt).toISOString()) : null,
      relatedAlertId: row.relatedAlertId,
      createdAt: createdAt.toISOString(),
      ageMs: Math.max(0, Date.now() - createdAt.getTime()),
    };
  }
}
