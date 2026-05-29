// svc/src/platform/cost-usage-rollup/probes/runnerCompute.probe.ts
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';
import type { RunnerComputeRow } from '../helpers/mergeOrgRows.js';

interface RawRow {
  organizationId: string;
  compute_24h: string | null;
  compute_7d: string | null;
}

@Injectable()
export class RunnerComputeProbe {
  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly repo: Repository<FlowRunVertexResult>,
  ) {}

  async probe(): Promise<RunnerComputeRow[]> {
    const rows = (await withPlatformContext(
      { actorUserId: '__cost_usage_rollup__', actorRole: 'PLATFORM_ADMIN' },
      async () =>
        this.repo.query(
          `SELECT "organizationId",
                  SUM("durationMs") FILTER (WHERE "createdAt" >= now() - interval '24 hours') AS compute_24h,
                  SUM("durationMs") FILTER (WHERE "createdAt" >= now() - interval '7 days')   AS compute_7d
           FROM flow_run_vertex_results
           WHERE "createdAt" >= now() - interval '7 days'
             AND "durationMs" IS NOT NULL
           GROUP BY "organizationId"`,
        ),
    )) as RawRow[];

    return rows.map((r) => ({
      organizationId: r.organizationId,
      computeMs24h: r.compute_24h ?? '0',
      computeMs7d: r.compute_7d ?? '0',
    }));
  }
}
