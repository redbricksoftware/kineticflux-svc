import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import type { UsageRecord } from '../../token-svc/usage/usageRecord.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';
import type { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';

// Minimal QueryBuilder insert chain returning a controllable RETURNING result.
function makeInsertQb(rawRows: Array<{ id: string }>) {
  const qb: Record<string, jest.Mock> = {};
  qb.insert = jest.fn().mockReturnValue(qb);
  qb.into = jest.fn().mockReturnValue(qb);
  qb.values = jest.fn().mockReturnValue(qb);
  qb.orIgnore = jest.fn().mockReturnValue(qb);
  qb.returning = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ raw: rawRows, identifiers: rawRows, generatedMaps: rawRows });
  return qb;
}

function makeService(rawRows: Array<{ id: string }>) {
  const qb = makeInsertQb(rawRows);
  const repo = { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<DroppedLlmUsageRecord>;
  const readRepo = {} as unknown as Repository<DroppedLlmUsageRecord>;
  const readRuns = {} as unknown as Repository<FlowRun>;
  const emit = jest.fn().mockReturnValue(true);
  const events = { emit } as unknown as KFEventEmitterV2;
  const tokenSvc = { recordUsageAdmin: jest.fn() } as unknown as TokenSvcClientService;
  const svc = new DroppedLlmUsageService(repo, readRepo, readRuns, events, tokenSvc, {} as unknown as UsageMetersService);
  return { svc, qb, emit };
}

const BODY: UsageRecord = {
  orgId: 'org-1',
  name: 'flow-run:v-1',
  occurredAt: '2026-07-18T00:00:00.000Z',
  llm: 'openai',
  model: 'gpt-uncatalogued',
  inputTokens: '120',
  outputTokens: '30',
  cacheWriteTokens: '5',
  cacheReadTokens: '0',
  idempotencyKey: 'run-1:v-1:170000000000000001',
  metadata: { flowRunId: 'run-1', vertexId: 'v-1' },
  payer: { source: 'BYO' },
};

describe('DroppedLlmUsageService.insertRejection', () => {
  it('inserts a TOKEN_SVC_REJECT row derived from the submission body and emits metering.record_dropped', async () => {
    const { svc, qb, emit } = makeService([{ id: 'drop-1' }]);

    const inserted = await svc.insertRejection({
      organizationId: 'org-1',
      flowRunId: 'run-1',
      vertexId: 'v-1',
      idempotencyKey: 'run-1:v-1:170000000000000001',
      reason: 'upstream_catalog_miss',
      submissionBody: BODY,
    });

    expect(inserted).toBe(true);
    // Values derived from the body; source/idempotencyKey/reason set; runner-only cols null.
    expect(qb.values).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        flowRunId: 'run-1',
        vertexId: 'v-1',
        source: 'TOKEN_SVC_REJECT',
        reason: 'upstream_catalog_miss',
        idempotencyKey: 'run-1:v-1:170000000000000001',
        componentType: null,
        dropSeq: null,
        inputTokens: 120,
        outputTokens: 30,
        cacheCreationTokens: 5,
        cacheReadTokens: 0,
        submissionBody: BODY,
      }),
    );
    expect(qb.orIgnore).toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('metering.record_dropped', expect.objectContaining({ id: 'drop-1', organizationId: 'org-1', flowRunId: 'run-1', source: 'TOKEN_SVC_REJECT', reason: 'upstream_catalog_miss', count: 1 }));
  });

  it('returns false and does NOT emit when the row already exists (ON CONFLICT DO NOTHING)', async () => {
    const { svc, emit } = makeService([]); // RETURNING yields no rows on conflict

    const inserted = await svc.insertRejection({
      organizationId: 'org-1',
      flowRunId: 'run-1',
      vertexId: 'v-1',
      idempotencyKey: 'run-1:v-1:170000000000000001',
      reason: 'upstream_catalog_miss',
      submissionBody: BODY,
    });

    expect(inserted).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });
});
