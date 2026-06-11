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

  record(entry: SecretAccessLogEntry): void {
    // svc-32-F1 (direction): the audit write is intentionally async / fire-and-
    // forget so it does not block the originating Vault operation.  A DB failure
    // is logged at ERROR level (not warn) so it is visible in alerting pipelines.
    // A future improvement should retry failed entries or push them to a durable
    // buffer; for now we surface the failure clearly rather than silently swallowing
    // it.
    void this.repo
      .insert({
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
      })
      .catch((err) => {
        // Elevated from warn → error: audit-trail loss is a compliance gap worth
        // alerting on (svc-32-F1).  Include structured fields so log aggregators
        // can alert on repeated failures.
        this.logger.error('SecretAccessLog insert failed — audit entry dropped', {
          message: (err as Error).message,
          action: entry.action,
          actorType: entry.actorType,
          succeeded: entry.succeeded,
        });
      });
  }

  async pruneOlderThan(days: number): Promise<number> {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    // Cross-org by design: TTL prune sweeps every org's secret access logs.
    // The `@cross-org:` marker opts this DELETE out of the MissingOrgFilter guard.
    const r = await this.repo.createQueryBuilder().delete().from(SecretAccessLog).comment('@cross-org: TTL prune across all orgs').where('"createdAt" < :cutoff', { cutoff }).execute();
    return r.affected ?? 0;
  }
}
