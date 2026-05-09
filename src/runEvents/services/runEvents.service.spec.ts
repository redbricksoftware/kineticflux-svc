import { ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunEventsService, SHARED_RUN_EVENTS_STREAM_KEY } from './runEvents.service';

const REDIS_TOKEN = 'IB_REDIS_CLIENT';

function makeRepo(overrides: Partial<{ findOne: jest.Mock }> = {}) {
  return { findOne: jest.fn(), ...overrides };
}

function makeRedis() {
  return {
    xread: jest.fn(),
    publish: jest.fn(),
  };
}

function makeRes(overrides: Record<string, jest.Mock> = {}) {
  const writes: string[] = [];
  return {
    writes,
    writableEnded: false,
    write: jest.fn((chunk: string) => {
      writes.push(chunk);
    }),
    end: jest.fn(function (this: { writableEnded: boolean }) {
      this.writableEnded = true;
    }),
    ...overrides,
  };
}

describe('RunEventsService', () => {
  let svc: RunEventsService;
  let repo: ReturnType<typeof makeRepo>;
  let redis: ReturnType<typeof makeRedis>;

  beforeEach(async () => {
    repo = makeRepo();
    redis = makeRedis();

    const module: TestingModule = await Test.createTestingModule({
      providers: [RunEventsService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: repo }, { provide: REDIS_TOKEN, useValue: redis }],
    }).compile();

    svc = module.get(RunEventsService);
  });

  // ---------------------------------------------------------------------------
  // assertOwnership
  // ---------------------------------------------------------------------------

  describe('assertOwnership', () => {
    it('resolves when org-scoped findOne returns the run', async () => {
      repo.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      await expect(svc.assertOwnership('org-1', 'run-1')).resolves.toBeUndefined();
    });

    it('scopes the query by both flowRunId and organizationId', async () => {
      repo.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      await svc.assertOwnership('org-1', 'run-1');
      expect(repo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { flowRunId: 'run-1', organizationId: 'org-1' },
        }),
      );
    });

    it('throws ForbiddenException when no row matches (wrong org or missing run)', async () => {
      repo.findOne.mockResolvedValue(null);
      await expect(svc.assertOwnership('org-1', 'run-1')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ---------------------------------------------------------------------------
  // pipeStream
  // ---------------------------------------------------------------------------

  describe('pipeStream', () => {
    it('reads from the shared kf:run-events stream and writes SSE-framed entries', async () => {
      const flowRunId = 'run-pipe-1';
      const res = makeRes();

      const runFinishedPayload = JSON.stringify({
        type: 'run-finished',
        runId: flowRunId,
        ts: new Date().toISOString(),
        status: 'SUCCEEDED',
      });

      // XREAD returns: [[streamKey, [[entryId, [field, value, ...]]]]]
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['1-1', ['event', runFinishedPayload]]]]]);

      await svc.pipeStream(flowRunId, undefined, res as never);

      // The shared stream key, not a per-run key. Default cursor is '0'
      // (start of stream) — see service comments for rationale.
      expect(redis.xread).toHaveBeenCalledWith('BLOCK', '30000', 'COUNT', '50', 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, '0');
      expect(res.write).toHaveBeenCalledWith(`id: 1-1\nevent: run-finished\ndata: ${runFinishedPayload}\n\n`);
      expect(res.end).toHaveBeenCalled();
    });

    it('starts from Last-Event-ID cursor when provided', async () => {
      const flowRunId = 'run-pipe-2';
      const lastEventId = '5-0';
      const res = makeRes();

      const payload = JSON.stringify({
        type: 'run-finished',
        runId: flowRunId,
        ts: new Date().toISOString(),
        status: 'SUCCEEDED',
      });
      redis.xread.mockResolvedValueOnce([[SHARED_RUN_EVENTS_STREAM_KEY, [['6-0', ['event', payload]]]]]);

      await svc.pipeStream(flowRunId, lastEventId, res as never);

      // Verify the cursor passed to XREAD was lastEventId, on the shared key
      expect(redis.xread).toHaveBeenCalledWith('BLOCK', '30000', 'COUNT', '50', 'STREAMS', SHARED_RUN_EVENTS_STREAM_KEY, lastEventId);
      expect(res.end).toHaveBeenCalled();
    });

    it('terminates the loop on run-finished event', async () => {
      const flowRunId = 'run-pipe-3';
      const res = makeRes();

      const events = [JSON.stringify({ type: 'vertex-started', runId: flowRunId, vertexId: 'v1', ts: '' }), JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' })];
      redis.xread.mockResolvedValueOnce([
        [
          SHARED_RUN_EVENTS_STREAM_KEY,
          [
            ['1-0', ['event', events[0]]],
            ['2-0', ['event', events[1]]],
          ],
        ],
      ]);

      await svc.pipeStream(flowRunId, undefined, res as never);

      // Should have written both events
      expect(res.write).toHaveBeenCalledTimes(2);
      // Should have ended after run-finished
      expect(res.end).toHaveBeenCalled();
      // Should NOT have called xread a second time
      expect(redis.xread).toHaveBeenCalledTimes(1);
    });

    it('filters out events whose runId does not match the requested flowRunId (shared-stream filter)', async () => {
      const flowRunId = 'run-pipe-4';
      const otherRunId = 'run-other-99';
      const res = makeRes();

      const otherRunEvent = JSON.stringify({ type: 'vertex-started', runId: otherRunId, vertexId: 'v1', ts: '' });
      const myRunFinish = JSON.stringify({ type: 'run-finished', runId: flowRunId, ts: '', status: 'SUCCEEDED' });

      redis.xread.mockResolvedValueOnce([
        [
          SHARED_RUN_EVENTS_STREAM_KEY,
          [
            ['1-0', ['event', otherRunEvent]],
            ['2-0', ['event', myRunFinish]],
          ],
        ],
      ]);

      await svc.pipeStream(flowRunId, undefined, res as never);

      // Only the run-finished for our run should have been written
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining(`runId":"${flowRunId}"`));
    });
  });
});
