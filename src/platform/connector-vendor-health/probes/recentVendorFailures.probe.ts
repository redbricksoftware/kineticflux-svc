import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRunVertexResult, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { VendorFailureRowDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';
import { BUILT_IN_NAMESPACES } from '../builtInNamespaces.const.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

type RawRow = {
  flowRunVertexResultId: string;
  organizationId: string;
  organizationName: string | null;
  flowId: string | null;
  flowName: string | null;
  flowRunId: string | null;
  vendor: string;
  componentId: string;
  status: VertexResultStatusENUM;
  errorCode: string | null;
  errorType: string | null;
  errorMessage: string | null;
  createdAt: Date;
};

@Injectable()
export class RecentVendorFailuresProbe {
  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly repo: Repository<FlowRunVertexResult>,
  ) {}

  async probe(): Promise<VendorFailureRowDTO[]> {
    const rows = await withPlatformContext({ actorUserId: '__connector_vendor_health__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.repo.query<RawRow[]>(
        `SELECT r."flowRunVertexResultId",
                  r."organizationId",
                  o."name"               AS "organizationName",
                  r."flowRunId",
                  fr."flowId"            AS "flowId",
                  f."name"               AS "flowName",
                  r."vendor",
                  r."componentId",
                  r."status",
                  r."error" ->> 'code'      AS "errorCode",
                  r."error" ->> 'errorType' AS "errorType",
                  r."error" ->> 'message'   AS "errorMessage",
                  r."createdAt"
           FROM flow_run_vertex_results r
           LEFT JOIN organizations o ON o."organizationId" = r."organizationId"
           -- Not the steps of template tests; they stay when the run of the test is deleted (svc-1024-03)
           JOIN flow_runs fr         ON fr."flowRunId"     = r."flowRunId" AND fr."triggeredBy" <> 'TEMPLATE_TEST'
           LEFT JOIN flows f         ON f."flowId"         = fr."flowId"
           WHERE r."vendor" <> ALL($1) -- which leaves a NULL out as well
             AND r."status" IN ('FAILED', 'FAILED_HANDLED', 'TIMED_OUT')
             AND r."createdAt" > now() - interval '7 days'
           ORDER BY r."createdAt" DESC
           LIMIT 50`,
        [BUILT_IN_NAMESPACES],
      ),
    );

    return rows.map((r) => ({
      flowRunVertexResultId: r.flowRunVertexResultId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      flowId: r.flowId,
      flowName: r.flowName,
      flowRunId: r.flowRunId,
      vendor: r.vendor,
      componentId: r.componentId,
      status: r.status,
      errorCode: r.errorCode,
      errorType: r.errorType,
      // A raw error.message can have stack traces, data of users and credentials in it.
      errorMessage: typeof r.errorMessage === 'string' ? cleanAndCut(r.errorMessage, 500) : r.errorMessage,
      createdAt: new Date(r.createdAt).toISOString(),
    }));
  }
}
