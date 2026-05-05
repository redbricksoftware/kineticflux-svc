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
        this.logger.warn(`SecretAccessLog insert failed: ${(err as Error).message}`);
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
