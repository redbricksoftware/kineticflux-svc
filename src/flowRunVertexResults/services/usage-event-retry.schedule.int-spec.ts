import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Flow, FlowRun, FlowRunVertexResult, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../entities.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { DroppedLlmUsageService } from './droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from './flowRunVertexResult.service.js';
import { UsageEventRetrySchedule } from './usage-event-retry.schedule.js';

/** The SQL of the sweep on Postgres, with the guard that main.ts installs everywhere but in production (svc-950-01). */
describe('UsageEventRetrySchedule.sweep with the org-filter guard armed (real DB)', () => {
  let ds: DataSource;
  let organizationId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    ds = await new DataSource({ type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entities: ENTITIES }).initialize();
    installMissingOrgFilterGuard(ds);
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'usage-sweep', slug: `usage-sweep-${randomUUID()}` }));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'usage-sweep' }));
    flowRunId = randomUUID();
    await ds.getRepository(FlowRun).save({
      flowRunId,
      organizationId,
      flowId,
      status: RunStatusENUM.SUCCEEDED,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      triggeredBy: RunTriggerENUM.API,
      attempt: 1,
      maxRetries: 0,
      autoRetry: false,
      inputs: {},
      flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    });
    for (const [vertexId, seq, hours] of [
      ['recent', 11, 2],
      ['too-old', 12, 30],
    ]) {
      await ds.query(
        `INSERT INTO "flow_run_vertex_results" ("flowRunId", "organizationId", "vertexId", "componentId", "status", "inputTokens", "outputTokens", "modelSlug", "providerSlug", "eventSeq", "appliedEventSeqs", "recordCount", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'anthropic.agent', 'BUILT', 5, 6, 'a-model', 'anthropic', $4::bigint, ARRAY[$4::bigint], 1, now() - $5 * interval '1 hour', now() - $5 * interval '1 hour')`,
        [flowRunId, organizationId, vertexId, seq, hours],
      );
    }
  });
  afterAll(async () => {
    for (const table of ['flow_run_vertex_results', 'flow_runs', 'flows', 'organizations']) await ds.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  it('bills the recent row and keeps a record of the one that is too old, both with their flow', async () => {
    const usageEventId = randomUUID();
    const recordUsageAdmin = jest.fn().mockResolvedValue({ id: usageEventId });
    const insertRejection = jest.fn().mockResolvedValue(true);
    const sweep = new UsageEventRetrySchedule(
      ds.getRepository(FlowRunVertexResult),
      { recordUsageAdmin } as unknown as TokenSvcClientService,
      { insertRejection, resolveBilled: jest.fn().mockResolvedValue(undefined) } as unknown as DroppedLlmUsageService,
      { parkEventSeq: jest.fn().mockResolvedValue(undefined) } as unknown as FlowRunVertexResultService,
    );
    await sweep.sweep();

    const ours = { metadata: expect.objectContaining({ flowRunId, flowId }) as unknown };
    expect(recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ orgId: organizationId, ...ours }));
    expect(insertRejection).toHaveBeenCalledWith(expect.objectContaining({ organizationId, vertexId: 'too-old', submissionBody: expect.objectContaining(ours) as unknown }));
    expect(await ds.getRepository(FlowRunVertexResult).findOneByOrFail({ organizationId, flowRunId, vertexId: 'recent' })).toMatchObject({ usageEventId });
  });
});
