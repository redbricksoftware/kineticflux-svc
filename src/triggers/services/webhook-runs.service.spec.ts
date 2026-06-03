import { NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { RunStatusENUM, type FlowRun } from '@kineticflux/shared-dto';
import { projectRun, WebhookRunsService } from './webhook-runs.service.js';

const FLOW_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';
const RUN_ID = '019e1c2e-5df4-7677-9bac-bed2516120a5';
const ORG_ID = '1c7ca961-89cc-4407-9945-a53d5cce15f4';

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    flowRunId: RUN_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    triggerId: TRIGGER_ID,
    status: RunStatusENUM.QUEUED,
    enqueuedAt: new Date('2026-05-12T18:23:11.482Z'),
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    flowSnapshot: { nodes: [], edges: [] },
    inputs: { trigger: { body: { secret: 'do-not-leak' } } },
    vertexConfigHashes: { v1: 'hash' },
    seedOutputs: { v1: { value: 1 } },
    enqueueNonce: 'do-not-leak-nonce',
    workerId: 'do-not-leak-worker',
    heartbeatAt: new Date('2026-05-12T18:23:13.000Z'),
    actorUserId: 'do-not-leak-user',
    ...overrides,
  } as unknown as FlowRun;
}

describe('projectRun', () => {
  it('returns only the whitelisted fields', () => {
    const out = projectRun(makeRun(), { flowId: FLOW_ID, triggerId: TRIGGER_ID });
    expect(Object.keys(out).sort()).toEqual(['durationMs', 'enqueuedAt', 'error', 'finishedAt', 'flowId', 'flowRunId', 'links', 'result', 'startedAt', 'status', 'triggerId']);
  });

  it('does not leak flowSnapshot, inputs, internal columns', () => {
    const out = projectRun(makeRun(), { flowId: FLOW_ID, triggerId: TRIGGER_ID });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('do-not-leak');
    expect(serialized).not.toContain('flowSnapshot');
    expect(serialized).not.toContain('vertexConfigHashes');
    expect(serialized).not.toContain('seedOutputs');
    expect(serialized).not.toContain('enqueueNonce');
    expect(serialized).not.toContain('workerId');
    expect(serialized).not.toContain('heartbeatAt');
    expect(serialized).not.toContain('actorUserId');
    expect(serialized).not.toContain('organizationId');
  });

  it('computes durationMs only when finishedAt is set', () => {
    expect(projectRun(makeRun(), { flowId: FLOW_ID, triggerId: TRIGGER_ID }).durationMs).toBeNull();
    const finished = projectRun(
      makeRun({
        status: RunStatusENUM.SUCCEEDED,
        startedAt: new Date('2026-05-12T18:23:12.901Z'),
        finishedAt: new Date('2026-05-12T18:25:44.119Z'),
        result: { ok: true },
      }),
      { flowId: FLOW_ID, triggerId: TRIGGER_ID },
    );
    expect(finished.durationMs).toBe(151218);
    expect(finished.result).toEqual({ ok: true });
  });

  it('echoes FlowRun.error on FAILED', () => {
    const out = projectRun(makeRun({ status: RunStatusENUM.FAILED, error: { code: 'BOOM', message: 'oops' } }), { flowId: FLOW_ID, triggerId: TRIGGER_ID });
    expect(out.status).toBe(RunStatusENUM.FAILED);
    expect(out.error).toEqual({ code: 'BOOM', message: 'oops' });
    expect(out.result).toBeNull();
  });

  it('builds a self link from the path tuple', () => {
    const out = projectRun(makeRun(), { flowId: FLOW_ID, triggerId: TRIGGER_ID });
    expect(out.links.self).toBe(`/webhooks/${FLOW_ID}/${TRIGGER_ID}/runs/${RUN_ID}`);
  });
});

describe('WebhookRunsService.getRunStatus', () => {
  // getRunStatus builds a QueryBuilder so it can addSelect the `select: false`
  // `result` column that projectRun echoes back (H5).
  function makeQb(row: FlowRun | null) {
    return {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(row),
    };
  }

  it('queries with the four-tuple where clause and addSelects result (H5)', async () => {
    const qb = makeQb(makeRun());
    const createQueryBuilder = jest.fn().mockReturnValue(qb);
    const svc = new WebhookRunsService({ createQueryBuilder } as unknown as Repository<FlowRun>);
    await svc.getRunStatus({ flowRunId: RUN_ID, organizationId: ORG_ID, flowId: FLOW_ID, triggerId: TRIGGER_ID });
    expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId: RUN_ID });
    expect(qb.andWhere).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: ORG_ID });
    expect(qb.andWhere).toHaveBeenCalledWith('run.flowId = :flowId', { flowId: FLOW_ID });
    expect(qb.andWhere).toHaveBeenCalledWith('run.triggerId = :triggerId', { triggerId: TRIGGER_ID });
    expect(qb.addSelect).toHaveBeenCalledWith('run.result');
  });

  it('throws 404 when no row matches the tuple', async () => {
    const qb = makeQb(null);
    const createQueryBuilder = jest.fn().mockReturnValue(qb);
    const svc = new WebhookRunsService({ createQueryBuilder } as unknown as Repository<FlowRun>);
    await expect(svc.getRunStatus({ flowRunId: RUN_ID, organizationId: ORG_ID, flowId: FLOW_ID, triggerId: TRIGGER_ID })).rejects.toBeInstanceOf(NotFoundException);
  });
});
