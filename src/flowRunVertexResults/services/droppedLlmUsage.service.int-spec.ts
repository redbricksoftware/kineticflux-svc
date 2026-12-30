import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';

/**
 * Real-Postgres proof that `DroppedLlmUsageService.insertMany`'s idempotent
 * bulk insert is backed by the ACTUAL unique constraint
 * (`uq_dropped_llm_usage_run_vertex_seq` on `(flowRunId, vertexId, dropSeq)`),
 * not just a mocked repo. Run via `npm run test:int`.
 */
describe('DroppedLlmUsageService — insertMany idempotency (real DB)', () => {
  let moduleRef: TestingModule;
  let repo: Repository<DroppedLlmUsageRecord>;
  let flowRunRepo: Repository<FlowRun>;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let svc: DroppedLlmUsageService;
  let orgId: string;
  let runId: string;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux_svc_test',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([DroppedLlmUsageRecord, FlowRun, Organization, Flow]),
      ],
    }).compile();

    repo = moduleRef.get(getRepositoryToken(DroppedLlmUsageRecord));
    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    // Single test DB, no separate read replica here — the same repo instance
    // stands in for both the write and 'read' injection points (matches
    // tier-org-config.service.int-spec.ts's identical convention).
    svc = new DroppedLlmUsageService(repo, repo, flowRunRepo, new KFEventEmitterV2(new EventEmitter2()), { recordUsageAdmin: jest.fn() } as unknown as TokenSvcClientService, {} as unknown as UsageMetersService);

    // Install the dev-only org-filter guard on the (single) DataSource —
    // exactly what app boot does in dev/CI/staging (src/main.ts). This is
    // the regression guard for the aggregate() cross-org query below: without
    // it, a missing organizationId predicate on a tenant-scoped table would
    // silently pass here but throw in real dev/staging.
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(() => {
    orgId = randomUUID();
    runId = randomUUID();
  });

  afterEach(async () => {
    // Org-scope the cleanup: dropped_llm_usage_records is a TENANT_SCOPED table,
    // so the installed missing-org-filter guard rejects a flowRunId-only predicate.
    await repo.delete({ flowRunId: runId, organizationId: orgId });
  });

  it('inserts records and is idempotent on redelivery', async () => {
    const recs: DroppedLlmUsageWireDTO[] = [
      { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 10, outputTokens: 2, occurredAt: new Date().toISOString() },
      { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 1, reason: 'missing-provider-or-model', inputTokens: 3, outputTokens: 1, occurredAt: new Date().toISOString() },
    ];

    expect(await svc.insertMany(orgId, runId, recs)).toBe(2);
    expect(await svc.insertMany(orgId, runId, recs)).toBe(0);
    expect(await repo.count({ where: { flowRunId: runId, organizationId: orgId } })).toBe(2);
  });

  it('insertMany with a mixed batch (one already-seen + one new) inserts only the new record', async () => {
    const seen: DroppedLlmUsageWireDTO = {
      vertexId: 'v1',
      componentType: 'llm-extract',
      dropSeq: 0,
      reason: 'missing-provider-or-model',
      inputTokens: 10,
      outputTokens: 2,
      occurredAt: new Date().toISOString(),
    };
    expect(await svc.insertMany(orgId, runId, [seen])).toBe(1);

    const mixed: DroppedLlmUsageWireDTO[] = [
      seen, // already-seen -> orIgnore no-ops this one
      { vertexId: 'v2', componentType: 'llm-extract', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 4, outputTokens: 1, occurredAt: new Date().toISOString() },
    ];
    expect(await svc.insertMany(orgId, runId, mixed)).toBe(1);
    expect(await repo.count({ where: { flowRunId: runId, organizationId: orgId } })).toBe(2);
  });

  it('resolveBilled() settles only the open record of that key and organization (svc-090-01)', async () => {
    const body = { orgId, occurredAt: new Date().toISOString() };
    const keys = [`${runId}:v1:1`, `${runId}:v1:2`];
    for (const idempotencyKey of keys) await svc.insertRejection({ organizationId: orgId, flowRunId: runId, vertexId: 'v1', idempotencyKey, reason: 'retry_exhausted', submissionBody: body as UsageRecord });

    await svc.resolveBilled(randomUUID(), keys[0], 'other-org');
    await svc.resolveBilled(orgId, keys[0], 'event-1');
    await svc.resolveBilled(orgId, keys[0], 'event-2');

    const rows = await repo.find({ where: { flowRunId: runId, organizationId: orgId }, order: { idempotencyKey: 'ASC' } });
    expect(rows.map((r) => [r.resolvedUsageEventId, r.resolvedAt !== null])).toEqual([
      ['event-1', true],
      [null, false],
    ]);
  });

  /**
   * Real-DB org + flow + flow_run parent rows for the aggregate() join below.
   * aggregate() leftJoins FlowRun (a TENANT_SCOPED table per the org-filter
   * guard), so we need real matching rows to exercise that join and to prove
   * the flowId grouping resolves correctly (not just a NULL fallback).
   */
  async function seedOrgFlowRun(): Promise<{ orgId: string; flowId: string; flowRunId: string }> {
    const org = await orgRepo.save(orgRepo.create({ name: 'metering-org', slug: `metering-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: 'metering-flow', isActive: true }));
    // Targeted raw INSERT, not flowRunRepo.save/create: naming only the
    // columns this test actually needs keeps it resilient to schema drift on
    // flow_runs' many nullable attribution columns (rootFlowRunId,
    // parentFlowRunId, mcpServerId, etc.) — a blanket .save()/.create() maps
    // every entity column into the INSERT and would need updating each time
    // one of those gets added or renamed.
    const [{ flowRunId }] = await flowRunRepo.manager.query<Array<{ flowRunId: string }>>(
      `INSERT INTO flow_runs ("organizationId", "flowId", status, "triggeredBy", "priorityTier", attempt, "maxRetries", "autoRetry", inputs, "flowSnapshot")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING "flowRunId"`,
      [org.organizationId, flow.flowId, RunStatusENUM.SUCCEEDED, RunTriggerENUM.API, RunPriorityTierENUM.DEFAULT, 1, 3, true, JSON.stringify({}), JSON.stringify({ nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } })],
    );
    return { orgId: org.organizationId, flowId: flow.flowId, flowRunId };
  }

  async function teardownOrgFlowRun(ids: { orgId: string; flowId: string; flowRunId: string }): Promise<void> {
    await repo.delete({ flowRunId: ids.flowRunId, organizationId: ids.orgId });
    await flowRunRepo.delete({ flowRunId: ids.flowRunId, organizationId: ids.orgId });
    await flowRepo.delete({ flowId: ids.flowId, organizationId: ids.orgId });
    await orgRepo.delete({ organizationId: ids.orgId });
  }

  it('aggregate() cross-org (organizationId omitted) resolves under the missing-org-filter guard and groups correctly', async () => {
    const orgA = await seedOrgFlowRun();
    const orgB = await seedOrgFlowRun();
    try {
      const occurredAt = new Date().toISOString();
      await svc.insertMany(orgA.orgId, orgA.flowRunId, [
        { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 10, outputTokens: 5, occurredAt },
        { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 1, reason: 'missing-provider-or-model', inputTokens: 7, outputTokens: 3, occurredAt },
      ]);
      await svc.insertMany(orgB.orgId, orgB.flowRunId, [{ vertexId: 'v9', componentType: 'llm-summarize', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 20, outputTokens: 8, occurredAt }]);

      const from = new Date(Date.now() - 60 * 60 * 1000);
      const to = new Date(Date.now() + 60 * 60 * 1000);

      // Cross-org: organizationId omitted — the headline platform-admin path.
      const rows = await svc.aggregate(from, to);

      const rowA = rows.find((r) => r.organizationId === orgA.orgId);
      const rowB = rows.find((r) => r.organizationId === orgB.orgId);
      expect(rowA).toBeDefined();
      expect(rowB).toBeDefined();
      expect(rowA!.flowId).toBe(orgA.flowId);
      expect(rowA!.componentType).toBe('llm-extract');
      expect(rowA!.droppedCount).toBe(2);
      expect(rowA!.totalInputTokens).toBe(17);
      expect(rowA!.totalOutputTokens).toBe(8);
      expect(rowB!.flowId).toBe(orgB.flowId);
      expect(rowB!.componentType).toBe('llm-summarize');
      expect(rowB!.droppedCount).toBe(1);
      expect(rowB!.totalInputTokens).toBe(20);
      expect(rowB!.totalOutputTokens).toBe(8);
    } finally {
      await teardownOrgFlowRun(orgA);
      await teardownOrgFlowRun(orgB);
    }
  });

  /**
   * Real-DB proof for the T9 headline fix: a RUNNER_DROP row and a
   * TOKEN_SVC_REJECT row on the SAME flowRunId/org must NOT collide in
   * findByRunId (the reject row's null componentType/dropSeq would trip
   * toRecordDTO's invariant throw — the exact 500 window T9 closed), and
   * aggregate() must split them into two distinct rows by source with
   * correct per-source counts (real Postgres GROUP BY, not a mocked qb).
   */
  it('findByRunId returns only the RUNNER_DROP row (no 500) and aggregate() splits RUNNER_DROP/TOKEN_SVC_REJECT on the same run', async () => {
    const ids = await seedOrgFlowRun();
    try {
      const occurredAt = new Date().toISOString();

      await svc.insertMany(ids.orgId, ids.flowRunId, [{ vertexId: 'v1', componentType: 'llm-extract', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 10, outputTokens: 5, occurredAt }]);
      await svc.insertRejection({
        organizationId: ids.orgId,
        flowRunId: ids.flowRunId,
        vertexId: 'v1',
        idempotencyKey: `${ids.flowRunId}:v1:reject-0`,
        reason: 'upstream_catalog_miss',
        submissionBody: { inputTokens: '20', outputTokens: '8', cacheWriteTokens: '0', cacheReadTokens: '0', occurredAt } as UsageRecord,
      });

      const records = await svc.findByRunId(ids.orgId, ids.flowRunId);
      expect(records).toHaveLength(1);
      expect(records[0].componentType).toBe('llm-extract');

      const from = new Date(Date.now() - 60 * 60 * 1000);
      const to = new Date(Date.now() + 60 * 60 * 1000);
      const rows = await svc.aggregate(from, to, ids.orgId);
      const runnerRow = rows.find((r) => r.source === 'RUNNER_DROP');
      const rejectRow = rows.find((r) => r.source === 'TOKEN_SVC_REJECT');
      expect(runnerRow).toBeDefined();
      expect(rejectRow).toBeDefined();
      expect(runnerRow!.componentType).toBe('llm-extract');
      expect(runnerRow!.droppedCount).toBe(1);
      expect(runnerRow!.totalInputTokens).toBe(10);
      expect(runnerRow!.totalOutputTokens).toBe(5);
      expect(rejectRow!.componentType).toBeNull();
      expect(rejectRow!.droppedCount).toBe(1);
      expect(rejectRow!.totalInputTokens).toBe(20);
      expect(rejectRow!.totalOutputTokens).toBe(8);
    } finally {
      await teardownOrgFlowRun(ids);
    }
  });

  /**
   * Real-DB proof that `insertRejection`'s idempotency is backed by the actual
   * `uq_dropped_llm_usage_reject_idem` partial unique index, not just the
   * mocked-repo `orIgnore()` call in the unit specs. Same idempotencyKey
   * submitted twice must resolve to exactly one persisted row.
   */
  it('listUnresolved() pages through what can be replayed, and says why not (svc-053-03)', async () => {
    const body = { orgId, llm: 'openai', model: 'gpt-x', occurredAt: '2026-07-18T00:00:00.000Z', inputTokens: '3', payer: { source: 'PLATFORM' } };
    const reject = (key: string, submissionBody: Record<string, unknown>, reason = 'upstream_catalog_miss') =>
      svc.insertRejection({ organizationId: orgId, flowRunId: runId, vertexId: 'v', idempotencyKey: `${runId}:${key}`, reason, submissionBody: { ...submissionBody, idempotencyKey: `${runId}:${key}` } as UsageRecord });
    for (const key of ['a', 'b', 'c']) await reject(key, body);
    await reject('d', { ...body, model: '' });
    await svc.resolveBilled(orgId, `${runId}:b`, 'evt');

    const first = await svc.listUnresolved(2, undefined, orgId);
    expect(first.items).toMatchObject([
      { idempotencyKey: `${runId}:d`, missingFields: ['model'], replayable: false, model: null },
      { idempotencyKey: `${runId}:c`, missingFields: [], replayable: true, model: 'gpt-x', reason: 'upstream_catalog_miss', inputTokens: 3 },
    ]);
    const second = await svc.listUnresolved(2, first.nextCursor!, orgId);
    expect(second).toMatchObject({ items: [{ idempotencyKey: `${runId}:a` }], nextCursor: null });
    // A sum of several calls names a model when all were of one, and is refused all the same.
    await reject('e', body, 'retry_age_out_unreplayable');
    expect((await svc.listUnresolved(1, undefined, orgId)).items).toMatchObject([{ idempotencyKey: `${runId}:e`, missingFields: [], replayable: false }]);
    // Over all organizations, with the org-filter guard armed.
    expect((await svc.listUnresolved(200)).items.map((r) => r.id)).toEqual(expect.arrayContaining(first.items.map((r) => r.id)));
  });

  it('insertRejection is idempotent on redelivery of the same idempotencyKey (real unique index)', async () => {
    const occurredAt = new Date().toISOString();
    const submissionBody = { inputTokens: '20', outputTokens: '8', cacheWriteTokens: '0', cacheReadTokens: '0', occurredAt } as UsageRecord;
    const rejection = {
      organizationId: orgId,
      flowRunId: runId,
      vertexId: 'v1',
      idempotencyKey: `${runId}:v1:reject-dup-0`,
      reason: 'upstream_catalog_miss' as const,
      submissionBody,
    };

    expect(await svc.insertRejection(rejection)).toBe(true);
    expect(await svc.insertRejection(rejection)).toBe(false);
    expect(await repo.count({ where: { flowRunId: runId, organizationId: orgId, idempotencyKey: rejection.idempotencyKey } })).toBe(1);
  });
});
