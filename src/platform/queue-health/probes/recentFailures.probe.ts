// svc/src/platform/queue-health/probes/recentFailures.probe.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowRun, Organization } from '@kineticflux/shared-dto';
import type { RecentFailureRowDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';
import { withPlatformContext } from '../../helpers/withPlatformContext';

type RawRow = { flowRunId: string; orgName: string; flowName: string; errorClass: string | null; failedAt: Date };

@Injectable()
export class RecentFailuresProbe {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>) {}

  async probe(): Promise<RecentFailureRowDTO[]> {
    const rows = await withPlatformContext(
      { actorUserId: '__queue_health__', actorRole: 'PLATFORM_ADMIN' },
      async () =>
        this.runs
          .createQueryBuilder('r')
          .innerJoin(Flow, 'f', 'f.flowId = r.flowId')
          .innerJoin(Organization, 'o', 'o.organizationId = r.organizationId')
          .select('r.flowRunId', 'flowRunId')
          .addSelect('o.name', 'orgName')
          .addSelect('f.name', 'flowName')
          .addSelect(`r.error->>'class'`, 'errorClass')
          .addSelect(`COALESCE(r."finishedAt", r."updatedDate")`, 'failedAt')
          .where(`r.status = 'FAILED'`)
          .orderBy(`COALESCE(r."finishedAt", r."updatedDate")`, 'DESC')
          .limit(10)
          .getRawMany<RawRow>(),
    );
    return rows.slice(0, 10).map((r) => ({
      flowRunId: r.flowRunId,
      orgName: r.orgName,
      flowName: r.flowName,
      errorClass: r.errorClass ?? null,
      failedAt: r.failedAt.toISOString(),
    }));
  }
}
