import { BadRequestException, ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { DroppedLlmUsageRecord } from '../entities/droppedLlmUsageRecord.entity.js';
import { DroppedLlmUsageService } from './droppedLlmUsage.service.js';

function makeSvc(record: Partial<DroppedLlmUsageRecord> | null) {
  const findOne = jest.fn().mockResolvedValue(record);
  const update = jest.fn().mockResolvedValue({ affected: 1 });
  const repo = { findOne, update } as unknown as Repository<DroppedLlmUsageRecord>;
  const emit = jest.fn();
  const events = { emit } as unknown as KFEventEmitterV2;
  const recordUsageAdmin = jest.fn().mockResolvedValue({ id: 'evt-replayed', replayed: false, costCents: '5', costUsd: '$0.05' });
  const tokenSvc = { recordUsageAdmin } as unknown as TokenSvcClientService;
  // ctor: (repo, readRepo, readRuns, events, tokenSvc) — tokenSvc is the NEW 5th arg.
  const svc = new DroppedLlmUsageService(repo, {} as unknown as Repository<DroppedLlmUsageRecord>, {} as unknown as Repository<FlowRun>, events, tokenSvc);
  return { svc, findOne, update, emit, recordUsageAdmin };
}

const REJECT = { id: 'drop-1', organizationId: 'org-1', flowRunId: 'run-1', source: 'TOKEN_SVC_REJECT', resolvedAt: null, submissionBody: { orgId: 'org-1', llm: 'openai', model: 'gpt-nowcatalogued', inputTokens: '100', outputTokens: '50', occurredAt: '2026-07-18T00:00:00.000Z', idempotencyKey: 'run-1:v-1:1' } } as unknown as DroppedLlmUsageRecord;

describe('DroppedLlmUsageService.replayRejection', () => {
  it('re-POSTs the submission body, stamps resolvedAt + usageEventId, and emits metering.record_replayed', async () => {
    const { svc, update, emit, recordUsageAdmin } = makeSvc(REJECT);
    const result = await svc.replayRejection('drop-1');
    expect(recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-nowcatalogued' }));
    expect(update).toHaveBeenCalledWith({ id: 'drop-1' }, expect.objectContaining({ resolvedUsageEventId: 'evt-replayed', resolvedAt: expect.any(Date) }));
    expect(emit).toHaveBeenCalledWith('metering.record_replayed', expect.objectContaining({ id: 'drop-1', organizationId: 'org-1', usageEventId: 'evt-replayed' }));
    expect(result).toEqual({ resolved: true, usageEventId: 'evt-replayed' });
  });

  it('404s when the record does not exist', async () => {
    const { svc, emit, recordUsageAdmin } = makeSvc(null);
    await expect(svc.replayRejection('missing')).rejects.toBeInstanceOf(NotFoundException);
    expect(recordUsageAdmin).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('400s when the record is not a TOKEN_SVC_REJECT', async () => {
    const { svc, emit, recordUsageAdmin } = makeSvc({ ...REJECT, source: 'RUNNER_DROP' } as unknown as DroppedLlmUsageRecord);
    await expect(svc.replayRejection('drop-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(recordUsageAdmin).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('409s when already resolved', async () => {
    const { svc, emit, recordUsageAdmin } = makeSvc({ ...REJECT, resolvedAt: new Date() } as unknown as DroppedLlmUsageRecord);
    await expect(svc.replayRejection('drop-1')).rejects.toBeInstanceOf(ConflictException);
    expect(recordUsageAdmin).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('400s when the record has no stored submission body', async () => {
    const { svc, emit, recordUsageAdmin } = makeSvc({ ...REJECT, submissionBody: null } as unknown as DroppedLlmUsageRecord);
    await expect(svc.replayRejection('drop-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(recordUsageAdmin).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  // ROULETTE-2B-FU(b): the 24h age-out belt traces EVERY unbilled row for
  // durability, including multi-record aggregates whose body it could not
  // reconstruct faithfully (no single provider/model). Those used to be
  // forwarded verbatim and came back as a confusing upstream 400 from
  // token-svc's price lookup; now they are rejected here with the real reason.
  describe('non-replayable bodies (422 instead of a doomed round-trip)', () => {
    const withBody = (submissionBody: Record<string, unknown>, reason = 'retry_age_out_unreplayable') => ({ ...REJECT, reason, submissionBody }) as unknown as DroppedLlmUsageRecord;

    it('422s on an empty model rather than POSTing a body token-svc cannot price', async () => {
      const { svc, emit, recordUsageAdmin } = makeSvc(withBody({ ...(REJECT.submissionBody as Record<string, unknown>), llm: '', model: '' }));
      await expect(svc.replayRejection('drop-1')).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(recordUsageAdmin).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('names the missing fields and the reason so an operator knows what to do', async () => {
      const { svc } = makeSvc(withBody({ ...(REJECT.submissionBody as Record<string, unknown>), llm: '', model: '' }));
      await expect(svc.replayRejection('drop-1')).rejects.toThrow(/missing llm, model \(reason=retry_age_out_unreplayable\)/);
    });

    it('422s when the body carries no idempotencyKey — replaying it would bypass dedup and double-bill', async () => {
      const body = { ...(REJECT.submissionBody as Record<string, unknown>) };
      delete body.idempotencyKey;
      const { svc, recordUsageAdmin } = makeSvc(withBody(body, 'upstream_catalog_miss'));
      await expect(svc.replayRejection('drop-1')).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(recordUsageAdmin).not.toHaveBeenCalled();
    });

    it('still replays a well-formed retry_age_out body — durability is unchanged', async () => {
      const { svc, recordUsageAdmin } = makeSvc(withBody(REJECT.submissionBody as Record<string, unknown>, 'retry_age_out'));
      await expect(svc.replayRejection('drop-1')).resolves.toEqual({ resolved: true, usageEventId: 'evt-replayed' });
      expect(recordUsageAdmin).toHaveBeenCalledTimes(1);
    });
  });
});
