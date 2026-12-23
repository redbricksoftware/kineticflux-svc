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

  // svc-055-05: 200 rows that can never be sent, or that token-svc cannot take now, stood before all newer ones for 24 hours.
  describe('with more rows than one sweep takes', () => {
    const add = (prefix: string, count: number, minutesAgo: number, columns: { model?: string | null; recordCount?: number } = {}): Promise<unknown> =>
      ds.query(
        `INSERT INTO "flow_run_vertex_results" ("flowRunId", "organizationId", "vertexId", "componentId", "status", "inputTokens", "outputTokens", "modelSlug", "providerSlug", "eventSeq", "appliedEventSeqs", "recordCount", "createdAt", "updatedAt")
         SELECT $1, $2, $3 || i, 'anthropic.agent', 'BUILT', 5, 6, $6, 'anthropic', i, ARRAY[i::bigint], $7, now() - $5 * interval '1 minute', now() - $5 * interval '1 minute' FROM generate_series(1, $4::int) i`,
        [flowRunId, organizationId, prefix, count, minutesAgo, columns.model === undefined ? 'a-model' : columns.model, columns.recordCount ?? 1],
      );
    const sweepWith = (recordUsageAdmin: jest.Mock): UsageEventRetrySchedule =>
      new UsageEventRetrySchedule(
        ds.getRepository(FlowRunVertexResult),
        { recordUsageAdmin } as unknown as TokenSvcClientService,
        { insertRejection: jest.fn().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) } as unknown as DroppedLlmUsageService,
        { parkEventSeq: jest.fn().mockResolvedValue(undefined) } as unknown as FlowRunVertexResultService,
      );
    const vertexOf = (body: unknown): string => (body as { metadata: { vertexId: string } }).metadata.vertexId;
    afterEach(() => ds.query(`DELETE FROM "flow_run_vertex_results" WHERE "organizationId" = $1`, [organizationId]));

    it('leaves out those that cannot be sent', async () => {
      await add('no-model-', 100, 120, { model: null });
      await add('sum-', 100, 110, { recordCount: 2 });
      await add('good-', 1, 60);
      const recordUsageAdmin = jest.fn().mockResolvedValue({ id: randomUUID() });
      await sweepWith(recordUsageAdmin).sweep();
      expect(recordUsageAdmin.mock.calls.map(([body]) => vertexOf(body))).toEqual(['good-1']);
    });

    it('goes on after those that token-svc did not take, and comes back to them', async () => {
      // One statement, so that all have the same time to the microsecond.
      await add('stuck-', 200, 120);
      await add('good-', 1, 60);
      const recordUsageAdmin = jest.fn((body: unknown) => (vertexOf(body).startsWith('stuck-') ? Promise.reject(new Error('503')) : Promise.resolve({ id: randomUUID() })));
      const schedule = sweepWith(recordUsageAdmin);
      const sweep = async (): Promise<string[]> => {
        recordUsageAdmin.mockClear();
        await schedule.sweep();
        return recordUsageAdmin.mock.calls.map(([body]) => vertexOf(body));
      };
      expect(new Set(await sweep()).size).toBe(200);
      expect(await sweep()).toEqual(['good-1']);
      expect(new Set(await sweep()).size).toBe(200);
    });
  });

  it('has an index for its rows (svc-055-04)', async () => {
    const [plan] = (await ds.transaction(async (em) => {
      await em.query('SET LOCAL enable_seqscan = off');
      return em.query(
        `EXPLAIN (FORMAT JSON) /* @cross-org: test */ SELECT 1 FROM "flow_run_vertex_results" WHERE "usageEventId" IS NULL AND ("inputTokens" + "outputTokens") > 0 AND "createdAt" > now() - interval '24 hours' ORDER BY "createdAt", "flowRunVertexResultId" LIMIT 200`,
      );
    })) as unknown[];
    expect(JSON.stringify(plan)).toContain('usage_retry');
    expect(JSON.stringify(plan)).not.toContain('"Sort"');
  });
});
