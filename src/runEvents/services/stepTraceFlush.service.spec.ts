import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { STORED_AT_ONCE, StepTraceFlushService } from './stepTraceFlush.service.js';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS } from '../../artifacts/artifact.constants.js';
import { REAPER_IDLE_THRESHOLD_MS, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_STREAM_KEY } from '../runEvents.constants.js';
import type { S3ArtifactStore, S3UploadInput, S3UploadResult } from '../../artifacts/services/s3-artifact-store.service.js';
import type { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';

function makeContentEvent(runId: string, vertexId: string, ts: string, block: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'vertex-content-block',
    category: 'content',
    runId,
    vertexId,
    ts,
    block,
  });
}

describe('StepTraceFlushService', () => {
  type Entry = [string, string[]];
  let stream: Entry[];
  // Every entry is in the index of the run unless a test says otherwise: what is not of the
  // run must be left out whatever the index holds.
  const setStream = (entries: Entry[]) => {
    stream = entries;
    redis.smembers.mockResolvedValue(entries.map(([id]) => id));
  };
  const redis = {
    smembers: jest.fn(),
    xpending: jest.fn(),
    del: jest.fn().mockResolvedValue(1),
    xdel: jest.fn().mockResolvedValue(1),
    xack: jest.fn().mockResolvedValue(1),
    pipeline: () => {
      const asked: string[] = [];
      return { xrange: (_key: string, id: string) => asked.push(id), exec: () => Promise.resolve(asked.map((id) => [null, stream.filter(([i]) => i === id)])) };
    },
  };
  const artifactStore = {
    upload: jest.fn() as jest.Mock<Promise<S3UploadResult>, [S3UploadInput]>,
    isConfigured: jest.fn(),
  };
  const runArtifactService = {
    createInternal: jest.fn().mockResolvedValue({ runArtifactId: 'art-1' }),
    existsStepTrace: jest.fn().mockResolvedValue(false),
  };
  const kfEvents = { emit: jest.fn() };
  const getInt = jest.fn();

  // It blocks while it reads the stream: only what the consumer waits for may use it.
  const consumerRedis = {};
  let service: StepTraceFlushService;
  const flush = async (entryId: string) => {
    service.storeLater({ runId: 'run1', organizationId: 'org1', entryId });
    await service.drain();
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset implementations to defaults after each test
    setStream([]);
    redis.xpending.mockResolvedValue([]);
    redis.xdel.mockResolvedValue(1);
    artifactStore.isConfigured.mockReturnValue(true);
    artifactStore.upload.mockResolvedValue({
      bucket: 'kf-artifacts',
      key: 'step-traces/org1/run1/steps.jsonl',
      region: 'us-east-1',
    });
    runArtifactService.createInternal.mockResolvedValue({ runArtifactId: 'art-1' });
    runArtifactService.existsStepTrace.mockResolvedValue(false);
    kfEvents.emit.mockReturnValue(true);
    getInt.mockResolvedValue(30);
    const flowRunRead = {
      findOne: jest.fn().mockResolvedValue({ flowId: 'flow1' }),
    };
    service = new StepTraceFlushService(
      consumerRedis as unknown as Redis,
      redis as unknown as Redis,
      artifactStore as unknown as S3ArtifactStore,
      runArtifactService as unknown as RunArtifactService,
      kfEvents as unknown as KFEventEmitterV2,
      flowRunRead as unknown as Repository<FlowRun>,
      { getInt } as unknown as PlatformSettingsService,
    );
  });

  it('no-ops on zero content events for the given runId', async () => {
    setStream([
      // A terminal event for the same run — should be ignored
      ['1-0', ['event', JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'run1', ts: 't', status: 'SUCCEEDED' })]],
      // A content event for a DIFFERENT run — should be ignored
      ['2-0', ['event', makeContentEvent('other-run', 'v1', 't2', { type: 'text-delta', text: 'x' })]],
    ]);

    await flush('9-0');

    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
    expect(redis.xdel).not.toHaveBeenCalled();
    expect(kfEvents.emit).not.toHaveBeenCalled();
  });

  it('stores nothing that the live view hides (svc-1011-01)', async () => {
    setStream([
      ['1-0', ['event', makeContentEvent('run1', 'v1', 't1', { type: 'tool_use', toolInput: { url: 'https://x', password: 'by-name' } })]],
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't2', { type: 'tool_result', output: { apiKey: 'plain-key' } })]],
      ['3-0', ['event', makeContentEvent('run1', 'v1', 't3', { type: 'text', text: `key sk-ant-api03-${'A'.repeat(92)}` })]],
    ]);
    await flush('9-0');
    const body = artifactStore.upload.mock.calls[0][0].body.toString('utf8');
    expect(body).not.toMatch(/by-name|plain-key|sk-ant/);
    expect(body.split('\n').map((line) => JSON.parse(line) as unknown)).toEqual([
      { vertexId: 'v1', ts: 't1', block: { type: 'tool_use', toolInput: { url: 'https://x', password: '[REDACTED]' } } },
      { vertexId: 'v1', ts: 't2', block: { type: 'tool_result', output: { apiKey: '[REDACTED]' } } },
      { vertexId: 'v1', ts: 't3', block: { type: 'text', text: 'key [REDACTED]' } },
    ]);
    expect(runArtifactService.createInternal).toHaveBeenCalledWith(expect.objectContaining({ sizeBytes: Buffer.byteLength(body) }));
  });

  it('stores another line in the place of one that nobody would be shown', async () => {
    setStream([
      ['1-0', ['event', makeContentEvent('run1', 'v1', 't1', { type: 'text-delta', text: 'x'.repeat(STEP_TRACE_MAX_LINE_CHARS) })]],
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't2', { type: 'text-delta', text: 'y' })]],
    ]);
    await flush('9-0');
    const lines = artifactStore.upload.mock.calls[0][0].body.toString('utf8').split('\n');
    expect(lines).toEqual([omittedTraceLine('too long', { vertexId: 'v1', ts: 't1' }), JSON.stringify({ vertexId: 'v1', ts: 't2', block: { type: 'text-delta', text: 'y' } })]);
  });

  it('is no failure, which would be tried again, when there is no bucket', async () => {
    artifactStore.isConfigured.mockReturnValue(false);
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't1', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalled();
  });

  it('flushes content events to S3 and inserts run_artifacts row with vertexId=run sentinel', async () => {
    setStream([
      ['1-0', ['event', makeContentEvent('run1', 'agent-1', '2026-05-23T21:14:32.001Z', { type: 'text-delta', text: 'hi' })]],
      ['2-0', ['event', makeContentEvent('run1', 'agent-1', '2026-05-23T21:14:32.050Z', { type: 'tool-use', toolCallId: 'c1', toolName: 't', toolInput: {} })]],
    ]);

    await flush('9-0');

    expect(artifactStore.upload).toHaveBeenCalledTimes(1);
    const uploadCall = artifactStore.upload.mock.calls[0][0];
    expect(uploadCall.organizationId).toBe('org1');
    // The reaper takes an entry that nobody has touched for so long, and would store the trace again. (svc-1013-01)
    expect(uploadCall.withinMs).toBeLessThan(REAPER_IDLE_THRESHOLD_MS);
    expect(uploadCall.flowRunId).toBe('run1');
    expect(uploadCall.mimeType).toBe('application/x-ndjson');
    expect(uploadCall.body).toBeInstanceOf(Buffer);

    // Verify JSONL body contains both events
    const lines = uploadCall.body
      .toString('utf8')
      .split('\n')
      .filter((l) => l.length > 0);
    expect(lines).toHaveLength(2);
    const parsed0 = JSON.parse(lines[0]) as { vertexId: string; block: { type: string } };
    expect(parsed0.vertexId).toBe('agent-1');
    expect(parsed0.block.type).toBe('text-delta');

    expect(runArtifactService.createInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org1',
        flowRunId: 'run1',
        vertexId: 'run',
        mimeType: 'application/x-ndjson',
        filename: 'steps.jsonl',
        metadataJson: { kind: 'step-trace', schemaVersion: 1 },
      }),
    );

    // XDEL uses per-id deletion (only content event ids, not terminal event ids)
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '1-0', '2-0');

    expect(kfEvents.emit).toHaveBeenCalledWith('step_trace.flushed', expect.objectContaining({ runId: 'run1', blockCount: 2 }));
  });

  // It holds what the vertices said, as the payloads do, so it goes when they go (svc-006-06).
  it('gives the row the time that vertex payloads are kept', async () => {
    getInt.mockResolvedValue(12);
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'hi' })]]]);
    const before = Date.now();
    await flush('9-0');
    expect(getInt).toHaveBeenCalledWith('vertex_payload_retention_days', 30);
    const { expiresAt } = (runArtifactService.createInternal.mock.calls[0] as [{ expiresAt: Date }])[0];
    expect(Math.round((expiresAt.getTime() - before) / 86_400_000)).toBe(12);
  });

  it('is idempotent — skips when a step-trace artifact already exists for the run', async () => {
    runArtifactService.existsStepTrace.mockResolvedValue(true);
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'x' })]]]);

    await flush('9-0');

    // existsStepTrace guard runs FIRST — no upload, no insert
    expect(redis.smembers).not.toHaveBeenCalled();
    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
  });

  it('handles malformed stream entries gracefully (skips entries without event field)', async () => {
    setStream([
      ['1-0', ['someOtherField', 'value']], // malformed — no 'event' key
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'ok' })]],
    ]);

    await flush('9-0');

    // Should flush the one valid content event
    expect(artifactStore.upload).toHaveBeenCalledTimes(1);
    const lines = artifactStore.upload.mock.calls[0][0].body
      .toString('utf8')
      .split('\n')
      .filter((l: string) => l.length > 0);
    expect(lines).toHaveLength(1);
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '2-0');
  });

  it('treats stream-trimmed case as no-op flush (the entries are gone)', async () => {
    setStream([]);
    redis.smembers.mockResolvedValue(['1-0']);

    await flush('9-0');

    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
  });

  it('XDEL uses per-id deletion, not MINID (preserves terminal events)', async () => {
    setStream([
      // content event id is BETWEEN two terminal event ids (interleaved)
      ['1-0', ['event', JSON.stringify({ type: 'vertex-started', category: 'terminal', runId: 'run1', vertexId: 'v1', ts: 't' })]],
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'delta' })]],
      ['3-0', ['event', JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'run1', ts: 't', status: 'SUCCEEDED' })]],
    ]);

    await flush('9-0');

    // Only the content event id (2-0) should be XDEL'd — NOT 1-0 or 3-0
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '2-0');
  });

  // svc-092-05. The stream holds the entries of all runs, so it is never scanned.
  it('takes the entries another replica is still at work on, and orders all by stream id', async () => {
    setStream([
      ['10-0', ['event', makeContentEvent('run1', 'v1', 'c', { type: 'text-delta', text: 'c' })]],
      ['9-10', ['event', makeContentEvent('run1', 'v1', 'b', { type: 'text-delta', text: 'b' })]],
      ['9-2', ['event', makeContentEvent('run1', 'v1', 'a', { type: 'text-delta', text: 'a' })]],
      ['8-0', ['event', makeContentEvent('other-run', 'v1', 'x', { type: 'text-delta', text: 'x' })]],
    ]);
    redis.smembers.mockResolvedValue(['10-0', '9-2']);
    redis.xpending.mockResolvedValue([
      ['8-0', 'replica-b', 5, 1],
      ['9-10', 'replica-b', 5, 1],
    ]);

    await flush('11-0');

    expect(redis.xpending).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '-', '11-0', 1000);
    expect(redis.xpending.mock.invocationCallOrder[0]).toBeLessThan(redis.smembers.mock.invocationCallOrder[0]);
    const lines = artifactStore.upload.mock.calls[0][0].body.toString('utf8').split('\n');
    expect(lines.map((l) => (JSON.parse(l) as { ts: string }).ts)).toEqual(['a', 'b', 'c']);
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '9-2', '9-10', '10-0');
    expect(redis.del).toHaveBeenCalledWith(`${RUN_EVENTS_STREAM_KEY}:content:run1`);
  });

  /** The entry of a run is what can bring it again, so it goes only with its trace. */
  it('acknowledges the end of the run after the row, and not when something fails (svc-1011-01)', async () => {
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    expect(redis.xack).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '9-0');
    expect(redis.xack.mock.invocationCallOrder[0]).toBeGreaterThan(runArtifactService.createInternal.mock.invocationCallOrder[0]);
  });

  it.each([
    ['look for the row', () => runArtifactService.existsStepTrace.mockRejectedValue(new Error('down'))],
    ['read', () => redis.xpending.mockRejectedValue(new Error('down'))],
    ['upload', () => artifactStore.upload.mockRejectedValue(new Error('down'))],
    ['row', () => runArtifactService.createInternal.mockRejectedValue(new Error('down'))],
  ])('does not acknowledge it when this fails: %s', async (_what, fail) => {
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    fail();
    await flush('9-0');
    expect(redis.xack).not.toHaveBeenCalled();
    expect(redis.xdel).not.toHaveBeenCalled();
  });

  describe('with many at once (svc-1014-01)', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    let ends: Array<{ runId: string; end: () => void }>;
    const uploading = () => ends.map(({ runId }) => runId);
    const finish = (n: number, text = 'x') => {
      for (let i = 1; i <= n; i++) stream.push([`${i}-0`, ['event', makeContentEvent(`run${i}`, 'v1', 't', { type: 'text', text })]]);
      redis.smembers.mockResolvedValue(stream.map(([id]) => id));
      for (let i = 1; i <= n; i++) service.storeLater({ runId: `run${i}`, organizationId: 'org1', entryId: `${100 + i}-0` });
    };
    beforeEach(() => {
      ends = [];
      artifactStore.upload.mockImplementation(({ flowRunId, key }) => new Promise((resolve) => ends.push({ runId: flowRunId, end: () => resolve({ bucket: 'b', key, region: 'r' }) })));
    });
    afterEach(() => jest.restoreAllMocks());

    it('stores a few at a time, and the next when one is done', async () => {
      finish(STORED_AT_ONCE + 2);
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3', 'run4']);
      ends[2].end();
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3', 'run4', 'run5']);
      expect(redis.xack.mock.calls.map(([, , id]: string[]) => id)).toEqual(['103-0']);
    });

    it('reads no further one while they take much memory', async () => {
      const line = 'x'.repeat(STEP_TRACE_MAX_LINE_CHARS - 1_000);
      const enough = Math.ceil((32 * 1024 * 1024) / line.length);
      stream = Array.from({ length: enough }, (_, i) => [`${i + 1000}-0`, ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: line })]]);
      finish(3);
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(uploading()).toEqual(['run1']);
      ends[0].end();
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3']);
    });

    it('leaves one to the reaper that could not begin in time, before the reaper would take it', async () => {
      finish(STORED_AT_ONCE + 1);
      await settle();
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now + REAPER_IDLE_THRESHOLD_MS / 2);
      for (const { end } of ends) end();
      await settle();
      expect(uploading()).toHaveLength(STORED_AT_ONCE);
      expect(redis.xack).toHaveBeenCalledTimes(STORED_AT_ONCE);
    });

    it('finishes at the shutdown what has begun, and begins nothing more', async () => {
      finish(STORED_AT_ONCE + 1);
      await settle();
      let drained = false;
      const draining = service.drain().then(() => (drained = true));
      service.storeLater({ runId: 'run1', organizationId: 'org1', entryId: '200-0' });
      await settle();
      expect(drained).toBe(false);
      for (const { end } of ends) end();
      await draining;
      await settle();
      expect(uploading()).toHaveLength(STORED_AT_ONCE);
      expect(redis.xack).toHaveBeenCalledTimes(STORED_AT_ONCE);
    });
  });
});
