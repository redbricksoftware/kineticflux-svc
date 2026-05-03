import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM } from '@kineticflux/shared-dto';

export interface SecretAccessLogEntry {
  organizationId: string;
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
        organizationId: entry.organizationId,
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
    const r = await this.repo.delete({ createdAt: LessThan(cutoff) });
    return r.affected ?? 0;
  }
}
