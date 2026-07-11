import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { DroppedLlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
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
        TypeOrmModule.forFeature([DroppedLlmUsageRecord, FlowRun]),
      ],
    }).compile();

    repo = moduleRef.get(getRepositoryToken(DroppedLlmUsageRecord));
    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    // Single test DB, no separate read replica here — the same repo instance
    // stands in for both the write and 'read' injection points (matches
    // tier-org-config.service.int-spec.ts's identical convention).
    svc = new DroppedLlmUsageService(repo, repo, flowRunRepo, new KFEventEmitterV2(new EventEmitter2()));
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  beforeEach(() => {
    orgId = randomUUID();
    runId = randomUUID();
  });

  afterEach(async () => {
    await repo.delete({ flowRunId: runId });
  });

  it('inserts records and is idempotent on redelivery', async () => {
    const recs: DroppedLlmUsageWireDTO[] = [
      { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 0, reason: 'missing-provider-or-model', inputTokens: 10, outputTokens: 2, occurredAt: new Date().toISOString() },
      { vertexId: 'v1', componentType: 'llm-extract', dropSeq: 1, reason: 'missing-provider-or-model', inputTokens: 3, outputTokens: 1, occurredAt: new Date().toISOString() },
    ];

    expect(await svc.insertMany(orgId, runId, recs)).toBe(2);
    expect(await svc.insertMany(orgId, runId, recs)).toBe(0);
    expect(await repo.count({ where: { flowRunId: runId } })).toBe(2);
  });
});
