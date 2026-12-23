import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM } from '@kineticflux/shared-dto';

export interface SecretAccessLogEntry {
  organizationId: string | null;
  secretRefId?: string;
  actorType: SecretAccessActorTypeENUM;
  actorId: string;
  action: SecretAccessActionENUM;
  source: SecretAccessSourceENUM;
  ipAddress?: string;
  succeeded: boolean;
  errorReason?: string;
  ts: Date;
}

@Injectable()
export class SecretAccessLogService {
  private readonly logger = new Logger(SecretAccessLogService.name);

  constructor(
    @InjectRepository(SecretAccessLog)
    private readonly repo: Repository<SecretAccessLog>,
  ) {}

  async record(entry: SecretAccessLogEntry): Promise<void> {
    // SVC-SEC-012 residual (theme M6): previously a fire-and-forget
    // `void insert().catch()`, so the audit row could be lost with only an
    // ASYNCHRONOUS ERROR log AFTER the originating Vault op had already returned —
    // a pod crash in that window drops the row silently. Now AWAITED with try/catch,
    // matching the reliable DEK_UNWRAP audit in SecretRefService.resolve: the insert
    // is attempted before the caller returns (execute() awaits recordAccess) and a
    // failure is surfaced at ERROR — but it NEVER throws, so an audit-sink hiccup can
    // never fail the Vault operation itself. (Bounded retry / a durable outbox remains
    // the deeper SVC-SEC-012 fix; this closes the silent-async-drop gap.)
    try {
      await this.repo.insert({
        // null = platform-level operation; coerce to undefined so TypeORM omits
        // the column and Postgres writes NULL (the column is nullable).
        organizationId: entry.organizationId ?? undefined,
        secretRefId: entry.secretRefId,
        actorType: entry.actorType,
        actorId: entry.actorId,
        action: entry.action,
        source: entry.source,
        ipAddress: entry.ipAddress,
        succeeded: entry.succeeded,
        errorReason: entry.errorReason,
        createdAt: entry.ts,
      });
    } catch (err) {
      // Audit-trail loss is a compliance gap worth alerting on (svc-32-F1). Include
      // structured fields so log aggregators can alert on repeated failures. Never
      // rethrow — the Vault operation's outcome must not hinge on the audit sink.
      this.logger.error('SecretAccessLog insert failed — audit entry dropped', {
        message: (err as Error).message,
        action: entry.action,
        actorType: entry.actorType,
        succeeded: entry.succeeded,
      });
    }
  }

  async pruneOlderThan(days: number): Promise<number> {
    // 0 or less would delete the whole log.
    if (!Number.isFinite(days) || days <= 0) throw new Error(`The retention must be a positive number of days, got ${days}.`);
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Cross-org by design: TTL prune sweeps every org's secret access logs.
    // The `@cross-org:` marker opts this DELETE out of the MissingOrgFilter guard.
    const r = await this.repo.createQueryBuilder().delete().from(SecretAccessLog).comment('@cross-org: TTL prune across all orgs').where('"createdAt" < :cutoff', { cutoff }).execute();
    return r.affected ?? 0;
  }
}
