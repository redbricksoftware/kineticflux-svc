import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, In, IsNull, MoreThan, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

/**
 * Internal create input for `AlertService.create`. Not exposed via REST — every
 * producer is server-side. See spec §4.2.
 */
export interface CreateAlertInput {
  organizationId: string;
  kind: AlertKindENUM;
  severity: AlertSeverityENUM;
  title: string;
  body?: string | null;
  /**
   * A line below `body` that must not be lost. When the alert is merged, it is added to the lines that are there; when
   * they are too many, another row begins. The same line is not added twice.
   */
  entry?: string;
  source: AlertSourceENUM;
  sourceId?: string | null;
  impact?: Record<string, unknown>;
  /** Skip merge/debounce, always insert. */
  forceNew?: boolean;
  /** Override merge window (default 5min). 0 disables merging. */
  debounceMs?: number;
  /**
   * At most one row for this org, kind, source and `sourceId`, also when it is long
   * resolved. For producers that may report the same thing again at any time.
   */
  once?: boolean;
  /** When this is a recovery alert, the kind of the incident to look up and link. */
  recoversKind?: AlertKindENUM;
}

/** 5 minutes — spec §11 Q1. Producers can override per call. */
export const ALERT_DEFAULT_DEBOUNCE_MS = 5 * 60 * 1000;

/** Text of one alert with an `entry`, before another row begins. */
const MAX_ENTRIES_CHARS = 10_000;

/**
 * Single funnel through which all `Alert` rows are written. Centralises:
 *   - debounce/merge (§4.3)
 *   - recovery linking (§4.4)
 *   - event emission (§6.8)
 *   - skip-when-no-incident for recovery alerts (§11 Q4)
 */
@Injectable()
export class AlertService {
  private readonly log = new Logger(AlertService.name);

  constructor(
    @InjectRepository(Alert) private readonly alertsRepo: Repository<Alert>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
  ) {}

  /**
   * Create or merge an alert.
   *
   * Returns the row if one was created or merged; returns `null` in the
   * "recovery with no incident" case (per spec §11 Q4) — the success is
   * uneventful and we don't want a "recovered" alert for nothing — and when
   * `once` is set and the row exists.
   */
  async create(input: CreateAlertInput): Promise<Alert | null> {
    // Recovery path: every open incident of the source ends with this one recovery. A
    // failure that comes back after the merge window opens another row, and one that
    // stays open would be reported as recovered by the next success again. (svc-004-01)
    const { recoversKind } = input;
    if (recoversKind) {
      return this.ds.transaction(async (em) => {
        await this.serialize(em, { ...input, kind: recoversKind });
        const incidents = await this.findOpenIncidents(em, input.organizationId, recoversKind, input.sourceId ?? null);
        if (!incidents.length) {
          this.log.debug(`recovery alert with no matching incident — kind=${input.kind} sourceId=${input.sourceId ?? 'null'}; skipping insert`);
          return null;
        }
        return this.insertRecoveryAndResolve(em, input, incidents);
      });
    }

    if (input.once) {
      const { organizationId, kind, source, sourceId } = input;
      if (!sourceId) throw new Error('AlertService.create: `once` needs a sourceId');
      return this.ds.transaction(async (em) => {
        await this.serialize(em, input);
        if (await em.getRepository(Alert).existsBy({ organizationId, kind, source, sourceId })) return null;
        return this.insertFreshWithEm(em, input);
      });
    }

    // Non-recovery path: maybe merge into a recent matching row.
    const debounceMs = input.debounceMs ?? ALERT_DEFAULT_DEBOUNCE_MS;
    if (!input.forceNew && debounceMs > 0) {
      return this.ds.transaction(async (em) => {
        await this.serialize(em, input);
        const existing = await this.findMergeCandidate(em, input, debounceMs);
        if (existing && (input.entry === undefined || hasEntry(existing.body, input.entry) || (existing.body ?? '').length + input.entry.length <= MAX_ENTRIES_CHARS)) {
          return this.mergeIntoWithEm(em, existing, input);
        }
        return this.insertFreshWithEm(em, input);
      });
    }

    return this.insertFresh(input);
  }

  /** Whether an alert made with `once` is there. */
  exists({ organizationId, kind, source, sourceId }: { organizationId: string; kind: AlertKindENUM; source: AlertSourceENUM; sourceId: string }): Promise<boolean> {
    return this.alertsRepo.existsBy({ organizationId, kind, source, sourceId });
  }

  // ─── internals ────────────────────────────────────────────────────────────

  /**
   * One at a time per organization, kind, source and `sourceId`, until the end of the
   * transaction. A lock on the row would not do: before the first alert there is none,
   * and two calls would both insert. (svc-004-02)
   */
  private async serialize(em: EntityManager, { organizationId, kind, source, sourceId }: Pick<CreateAlertInput, 'organizationId' | 'kind' | 'source' | 'sourceId'>): Promise<void> {
    await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))`, [['alert', organizationId, kind, source, sourceId ?? ''].join('\u001F')]);
  }

  /** Locks the row too: the list can acknowledge or resolve it meanwhile. */
  private async findMergeCandidate(em: EntityManager, input: CreateAlertInput, debounceMs: number): Promise<Alert | null> {
    const since = new Date(Date.now() - debounceMs);
    return em.getRepository(Alert).findOne({
      where: {
        organizationId: input.organizationId,
        kind: input.kind,
        source: input.source,
        // sourceId may be null for system-wide alerts; match strictly.
        sourceId: input.sourceId ?? IsNull(),
        resolvedAt: IsNull(),
        createdAt: MoreThan(since),
      },
      order: { createdAt: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /** Newest first. */
  private async findOpenIncidents(em: EntityManager, organizationId: string, incidentKind: AlertKindENUM, sourceId: string | null): Promise<Alert[]> {
    return em.getRepository(Alert).find({
      where: {
        organizationId,
        kind: incidentKind,
        sourceId: sourceId ?? IsNull(),
        resolvedAt: IsNull(),
      },
      order: { createdAt: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async insertFreshWithEm(em: EntityManager, input: CreateAlertInput): Promise<Alert> {
    const repo = em.getRepository(Alert);
    const now = new Date();
    const incomingImpact = input.impact ?? {};
    const impact: Record<string, unknown> = {
      ...incomingImpact,
      count: incomingImpact.count ?? 1,
      firstSeenAt: incomingImpact.firstSeenAt ?? now.toISOString(),
      lastSeenAt: incomingImpact.lastSeenAt ?? now.toISOString(),
    };

    const row = await repo.save(
      repo.create({
        organizationId: input.organizationId,
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        body: input.entry === undefined ? (input.body ?? null) : `${input.body ?? ''}\n${input.entry}`,
        source: input.source,
        sourceId: input.sourceId ?? null,
        impact,
        ackBy: null,
        ackAt: null,
        resolvedAt: null,
        relatedAlertId: null,
      }),
    );

    await this.events.sendMessage('alert.created', {
      alertId: row.alertId,
      organizationId: row.organizationId,
      kind: row.kind,
      severity: row.severity,
      source: row.source,
      sourceId: row.sourceId,
    });

    return row;
  }

  private async insertFresh(input: CreateAlertInput): Promise<Alert> {
    return this.insertFreshWithEm(this.ds.manager, input);
  }

  private async mergeIntoWithEm(em: EntityManager, existing: Alert, input: CreateAlertInput): Promise<Alert> {
    const repo = em.getRepository(Alert);
    const now = new Date();
    const prevImpact = existing.impact ?? {};
    const newImpact = input.impact ?? {};
    const prevCount = typeof prevImpact.count === 'number' ? prevImpact.count : 1;
    const incrCount = (newImpact.count as number | undefined) ?? 1;

    // Sum any numeric counters the producer carries; latest-wins for everything else.
    // Per spec §4.3: title/body refresh to latest values so copy can grow with volume.
    const mergedImpact: Record<string, unknown> = {
      ...prevImpact,
      ...newImpact,
      count: prevCount + incrCount,
      firstSeenAt: prevImpact.firstSeenAt ?? existing.createdAt.toISOString(),
      lastSeenAt: now.toISOString(),
    };
    if (typeof prevImpact.runsAffected === 'number' && typeof newImpact.runsAffected === 'number') {
      mergedImpact.runsAffected = prevImpact.runsAffected + newImpact.runsAffected;
    }

    existing.title = input.title;
    if (input.entry !== undefined) {
      if (!hasEntry(existing.body, input.entry)) existing.body = `${existing.body ?? ''}\n${input.entry}`;
    } else if (input.body !== undefined) existing.body = input.body;
    existing.severity = input.severity;
    existing.impact = mergedImpact;
    // ackAt deliberately preserved on merge (spec §11 Q5).

    const saved = await repo.save(existing);

    await this.events.sendMessage('alert.merged', {
      alertId: saved.alertId,
      organizationId: saved.organizationId,
      kind: saved.kind,
      severity: saved.severity,
      source: saved.source,
      sourceId: saved.sourceId,
      count: mergedImpact.count,
    });

    return saved;
  }

  private async mergeInto(existing: Alert, input: CreateAlertInput): Promise<Alert> {
    return this.mergeIntoWithEm(this.ds.manager, existing, input);
  }

  /** Links to the newest of `incidents`, and resolves them all. */
  private async insertRecoveryAndResolve(em: EntityManager, input: CreateAlertInput, incidents: Alert[]): Promise<Alert> {
    const repo = em.getRepository(Alert);
    const now = new Date();
    const incomingImpact = input.impact ?? {};
    const impact: Record<string, unknown> = {
      ...incomingImpact,
      count: 1,
      firstSeenAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
    };

    const recovery = await repo.save(
      repo.create({
        organizationId: input.organizationId,
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        body: input.body ?? null,
        source: input.source,
        sourceId: input.sourceId ?? null,
        impact,
        ackBy: null,
        ackAt: null,
        resolvedAt: null,
        relatedAlertId: incidents[0].alertId,
      }),
    );

    // ackAt deliberately untouched (resolution and
    // acknowledgement are independent — spec §4.4).
    await repo.update({ alertId: In(incidents.map((incident) => incident.alertId)), organizationId: input.organizationId }, { resolvedAt: recovery.createdAt });

    await this.events.sendMessage('alert.created', {
      alertId: recovery.alertId,
      organizationId: recovery.organizationId,
      kind: recovery.kind,
      severity: recovery.severity,
      source: recovery.source,
      sourceId: recovery.sourceId,
      relatedAlertId: incidents[0].alertId,
    });
    for (const incident of incidents) {
      await this.events.sendMessage('alert.resolved', {
        alertId: incident.alertId,
        organizationId: incident.organizationId,
        kind: incident.kind,
        via: 'RECOVERY',
        recoveryAlertId: recovery.alertId,
      });
    }

    return recovery;
  }
}

const hasEntry = (body: string | null, entry: string): boolean => (body ?? '').split('\n').includes(entry);
