import type { Redis } from 'ioredis';
import { QueryFailedError, type Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { Logger } from '@nestjs/common';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FIRST_PAUSE_MS, HAND_OVER_AFTER_MS, LONGEST_PAUSE_MS, READ_WITHIN_MS, RENEW_EVERY_MS, STORE_WITHIN_MS, STORED_AT_ONCE, STORED_AT_ONCE_FOR_ONE, StepTraceFlushService } from './stepTraceFlush.service.js';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS, stepTraceKey, stepTraceKeyOfRow } from '../../artifacts/artifact.constants.js';
import { REAPER_IDLE_THRESHOLD_MS, RUN_EVENTS_CONSUMER_GROUP, RUN_EVENTS_STREAM_KEY, runEventsConsumerName } from '../runEvents.constants.js';
import { BucketUnavailableError, type S3ArtifactStore, type S3UploadInput, type S3UploadResult } from '../../artifacts/services/s3-artifact-store.service.js';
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
    noted = entries.map(([id]) => id);
  };
  let noted: string[];
  /** The keys under which traces were uploaded, by run. */
  let objects: Map<string, Set<string>>;
  const objectsOf = (list: string) => {
    const runId = list.slice(`${RUN_EVENTS_STREAM_KEY}:trace-objects:`.length);
    return objects.get(runId) ?? objects.set(runId, new Set()).get(runId)!;
  };
  const redis = {
    status: 'ready',
    // The claims: with an idle time they are given back.
    eval: jest.fn(),
    smembers: jest.fn(),
    srem: jest.fn((list: string, ...keys: string[]) => Promise.resolve(keys.map((key) => objectsOf(list).delete(key)).length)),
    multi: () => {
      const chain = { sadd: (list: string, key: string) => (objectsOf(list).add(key), chain), expire: () => chain, exec: () => Promise.resolve([[null, 1]]) };
      return chain;
    },
    xpending: jest.fn(),
    scard: jest.fn(() => Promise.resolve(noted.length)),
    xrange: jest.fn((_key: string, id: string) => Promise.resolve(stream.filter(([i]) => i === id))),
    zrem: jest.fn(),
    del: jest.fn().mockResolvedValue(1),
    xdel: jest.fn().mockResolvedValue(1),
    xack: jest.fn().mockResolvedValue(1),
  };
  const artifactStore = {
    upload: jest.fn() as jest.Mock<Promise<S3UploadResult>, [S3UploadInput]>,
    isConfigured: jest.fn(),
    delete: jest.fn(),
  };
  const runArtifactService = {
    createInternal: jest.fn(),
    findStepTraceKey: jest.fn(),
  };
  type Row = { organizationId: string; flowRunId: string; checksum: string; destination: { key: string } };
  const rowOf = ({ destination, ...row }: Row) => ({ ...row, destinationRef: { bucketKey: destination.key } });
  const kfEvents = { emit: jest.fn() };
  const getInt = jest.fn();

  // It blocks while it reads the stream: only what the consumer waits for may use it.
  const consumerRedis = { scard: (...args: []) => redis.scard(...args), xpending: (...args: unknown[]) => redis.xpending(...args) as unknown, eval: (...args: unknown[]) => entriesOrClaims(...args) };
  /** The script that reads entries by their ids is no call about claims. */
  function entriesOrClaims(...args: unknown[]): unknown {
    const [lua, , , , ...ids] = args as string[];
    return lua.includes('looked') ? Promise.resolve([ids.length, ids.flatMap((id) => stream.filter(([i]) => i === id))]) : (redis.eval(...args) as unknown);
  }
  const findRun = jest.fn();
  /** Other servers that can store, and what this one said of itself. */
  let ableOthers: number;
  let said: string[];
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
    artifactStore.upload.mockImplementation(({ key }) => Promise.resolve({ bucket: 'kf-artifacts', key, region: 'us-east-1' }));
    artifactStore.delete.mockResolvedValue(undefined);
    runArtifactService.createInternal.mockImplementation((row: Row) => Promise.resolve(rowOf(row)));
    runArtifactService.findStepTraceKey.mockResolvedValue(null);
    objects = new Map();
    redis.status = 'ready';
    redis.zrem.mockResolvedValue(1);
    ableOthers = 0;
    said = [];
    findRun.mockResolvedValue({ flowId: 'flow1', enqueuedAt: new Date(3_600_000) });
    redis.smembers.mockImplementation((key: string) => Promise.resolve(key.includes(':trace-objects:') ? [...objectsOf(key)] : noted));
    redis.eval.mockImplementation((_lua: string, _n: number, key: string, ...args: string[]) => {
      if (!key.endsWith(':trace-servers')) return Promise.resolve(args.slice(3));
      said.push(args[1] === '1' ? 'able' : 'not able');
      return Promise.resolve(ableOthers);
    });
    kfEvents.emit.mockReturnValue(true);
    getInt.mockResolvedValue(30);
    const flowRunRead = {
      findOne: findRun,
    };
    service = new StepTraceFlushService(
      consumerRedis as unknown as Redis,
      Object.assign(Object.create(redis) as object, { eval: entriesOrClaims }) as unknown as Redis,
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
      ['1-0', ['event', makeContentEvent('run1', 'v1', 't1', { type: 'text-delta', text: 'x '.repeat(STEP_TRACE_MAX_LINE_CHARS / 2) })]],
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't2', { type: 'text-delta', text: 'y' })]],
    ]);
    await flush('9-0');
    const lines = artifactStore.upload.mock.calls[0][0].body.toString('utf8').split('\n');
    expect(lines).toEqual([omittedTraceLine('too long', { vertexId: 'v1', ts: 't1' }), JSON.stringify({ vertexId: 'v1', ts: 't2', block: { type: 'text-delta', text: 'y' } })]);
  });

  it('names what goes beyond the size of a trace, and keeps the small steps after it', async () => {
    const large = 'x '.repeat(6 * 1024 * 1024);
    const event = (n: number, text: string): Entry => [`${n}-0`, ['event', makeContentEvent('run1', 'v1', `t${n}`, { type: 'text-delta', text })]];
    setStream([...Array.from({ length: 7 }, (_, i) => event(i + 1, large)), event(8, 'small')]);
    await flush('9-0');
    const { body } = artifactStore.upload.mock.calls[0][0];
    expect(body.byteLength).toBeLessThan(65 * 1024 * 1024);
    const lines = body.toString('utf8').split('\n');
    expect(lines).toHaveLength(8);
    expect(lines.slice(5, 7)).toEqual([6, 7].map((n) => omittedTraceLine('too much', { vertexId: 'v1', ts: `t${n}` })));
    expect(lines[7]).toContain('small');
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
    runArtifactService.findStepTraceKey.mockResolvedValue('step-traces/org1/run1/steps.jsonl');
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'x' })]]]);

    await flush('9-0');

    // The look for the row comes first: the content is not read.
    expect(redis.xpending).not.toHaveBeenCalled();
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
    noted = ['1-0'];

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
    noted = ['10-0', '9-2'];
    redis.xpending.mockResolvedValue([
      ['8-0', 'replica-b', 5, 1],
      ['9-10', 'replica-b', 5, 1],
    ]);

    await flush('11-0');

    expect(redis.xpending).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '3000000-0', '11-0', 1000);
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
    ['look for the row', () => runArtifactService.findStepTraceKey.mockRejectedValue(new Error('down'))],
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

  it('has an object of its own for each content, which its row names (svc-1014-01)', async () => {
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    const { key } = artifactStore.upload.mock.calls[0][0];
    const [row] = runArtifactService.createInternal.mock.calls[0] as [Row];
    expect(key).toBe(stepTraceKey('org1', 'run1', row.checksum));
    expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(row.destination.key).toBe(key);
    expect(artifactStore.delete).not.toHaveBeenCalled();
    expect([...objects.get('run1')!]).toEqual([]);
  });

  it('deletes its object when another server stored a trace of the run meanwhile', async () => {
    const named = { organizationId: 'org1', flowRunId: 'run1', checksum: 'a'.repeat(64), destination: { key: stepTraceKey('org1', 'run1', 'a'.repeat(64)) } };
    runArtifactService.createInternal.mockResolvedValue(rowOf(named));
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    expect(artifactStore.delete.mock.calls).toEqual([[artifactStore.upload.mock.calls[0][0].key]]);
    expect([...(objects.get('run1') ?? [])]).toEqual([]);
    expect(kfEvents.emit).not.toHaveBeenCalled();
    expect(redis.xack).toHaveBeenCalled();
  });

  it('deletes later what a crash left behind, and never the object that the row names', async () => {
    const old = 'step-traces/org1/run1/steps.jsonl';
    objects.set('run1', new Set(['step-traces/org1/run1/left.jsonl', old]));
    runArtifactService.findStepTraceKey.mockResolvedValue(old);
    artifactStore.delete.mockRejectedValue(new Error('down'));
    await flush('9-0');
    expect(artifactStore.delete.mock.calls).toEqual([['step-traces/org1/run1/left.jsonl']]);
    expect([...objects.get('run1')!]).toEqual(['step-traces/org1/run1/left.jsonl']);
    // Not a reason to store the trace again.
    expect(redis.xack).toHaveBeenCalled();
  });

  it('keeps its own object in the list when another trace is named and it could not be deleted', async () => {
    const named = { organizationId: 'org1', flowRunId: 'run1', checksum: 'a'.repeat(64), destination: { key: stepTraceKey('org1', 'run1', 'a'.repeat(64)) } };
    runArtifactService.createInternal.mockResolvedValue(rowOf(named));
    artifactStore.delete.mockRejectedValue(new Error('no right'));
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    expect([...objects.get('run1')!]).toEqual([artifactStore.upload.mock.calls[0][0].key]);
  });

  describe('the look whether a run has content', () => {
    const run = { runId: 'run1', organizationId: 'org1', entryId: '5000000-0' };
    it('asks for the noted content alone when there is some', async () => {
      noted = ['1-0'];
      expect(await service.hasContent(run)).toBe(true);
      expect(redis.xpending).not.toHaveBeenCalled();
    });

    it('looks at what is pending since the run came to be, and again at what was noted meanwhile', async () => {
      expect(await service.hasContent(run)).toBe(false);
      expect(redis.xpending).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP, '3000000-0', '5000000-0', 1000);
      redis.xpending.mockImplementationOnce(() => {
        noted = ['1-0'];
        return Promise.resolve([]);
      });
      expect(await service.hasContent(run)).toBe(true);
    });

    it('finds what another server is still at work on, also while the database is away', async () => {
      findRun.mockRejectedValue(new Error('down'));
      stream = [['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]];
      redis.xpending.mockResolvedValue([['1-0', 'replica-b', 5, 1]]);
      expect(await service.hasContent(run)).toBe(true);
      expect(redis.xpending.mock.calls[0]).toContain('-');
    });
  });

  it('uploads nothing that could not be noted before', async () => {
    jest.spyOn(redis, 'multi').mockReturnValue({ sadd: () => ({ expire: () => ({ exec: () => Promise.resolve([[new Error('READONLY'), null]]) }) }) } as never);
    setStream([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: 'x' })]]]);
    await flush('9-0');
    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(redis.xack).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('finds the object of rows from before the checksum was in the key', () => {
    const row = { organizationId: 'org1', flowRunId: 'run1', checksum: 'a'.repeat(64) };
    expect(stepTraceKeyOfRow({ ...row, destinationRef: { bucketKey: stepTraceKey('org1', 'run1') } })).toBe('step-traces/org1/run1/steps.jsonl');
    expect(stepTraceKeyOfRow({ ...row, destinationRef: { bucketKey: stepTraceKey('org1', 'run1', row.checksum) } })).toBe(stepTraceKey('org1', 'run1', row.checksum));
  });

  describe('with many at once (svc-1014-01)', () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    let ends: Array<{ runId: string; end: () => void }>;
    const uploading = () => ends.map(({ runId }) => runId);
    const finish = (n: number, text = 'x') => {
      for (let i = 1; i <= n; i++) stream.push([`${i}-0`, ['event', makeContentEvent(`run${i}`, 'v1', 't', { type: 'text', text })]]);
      noted = stream.map(([id]) => id);
      for (let i = 1; i <= n; i++) service.storeLater({ runId: `run${i}`, organizationId: 'org1', entryId: `${100 + i}-0` });
    };
    beforeEach(() => {
      ends = [];
      artifactStore.upload.mockImplementation(({ flowRunId, key }) => new Promise((resolve) => ends.push({ runId: flowRunId, end: () => resolve({ bucket: 'b', key, region: 'r' }) })));
    });
    // An upload that never ends would keep its timer, and with it the process.
    afterEach(async () => {
      artifactStore.upload.mockImplementation(({ key }) => Promise.resolve({ bucket: 'b', key, region: 'r' }));
      ends.forEach(({ end }) => end());
      await service.drain();
      jest.restoreAllMocks();
    });

    it('stores a few at a time, and the next when one is done', async () => {
      finish(STORED_AT_ONCE + 2);
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3']);
      ends[2].end();
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3', 'run4']);
      expect(redis.xack.mock.calls.map(([, , id]: string[]) => id)).toEqual(['103-0']);
    });

    it('reads no further one while they take much memory', async () => {
      const line = 'x '.repeat(STEP_TRACE_MAX_LINE_CHARS / 2 - 500);
      const enough = Math.ceil((32 * 1024 * 1024) / line.length);
      stream = Array.from({ length: enough }, (_, i) => [`${i + 1000}-0`, ['event', makeContentEvent('run1', 'v1', 't', { type: 'text', text: line })]]);
      finish(3);
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(uploading()).toEqual(['run1']);
      ends[0].end();
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'run3']);
    }, 20_000);

    it('one organization takes no more memory than its share when others are there, and all of it alone', async () => {
      const line = 'x '.repeat(STEP_TRACE_MAX_LINE_CHARS / 2 - 500);
      const large = (id: number, runId: string): Entry => [`${id}-0`, ['event', makeContentEvent(runId, 'v1', 't', { type: 'text', text: line })]];
      // Just less than all of it, and more than all of it.
      stream = [large(1000, 'run1'), large(1001, 'run1'), large(1002, 'run2')];
      finish(3);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(uploading()).toEqual(['run1', 'run2']);
      others('org2', 'org3');
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'org2', 'org3']);
      // Its share is taken, so its next one waits for its own and not for a place.
      ends[2].end();
      ends[1].end();
      await settle();
      expect(uploading()).toHaveLength(4);
      ends[0].end();
      await settle();
      expect(uploading().at(-1)).toBe('run3');
    });

    it('two organizations with much memory each do not hold up a third', async () => {
      const line = 'x '.repeat(STEP_TRACE_MAX_LINE_CHARS / 2 - 500);
      const much = (from: number, runId: string): Entry[] => [0, 1, 2].map((i) => [`${from + i}-0`, ['event', makeContentEvent(runId, 'v1', 't', { type: 'text', text: line })]]);
      stream = [...much(1000, 'a'), ...much(1010, 'b')];
      noted = stream.map(([id]) => id);
      for (const id of ['a', 'b']) service.storeLater({ runId: id, organizationId: id, entryId: `${id === 'a' ? 200 : 201}-0` });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(uploading()).toEqual(['a', 'b']);
      others('org3');
      await settle();
      expect(uploading()).toEqual(['a', 'b', 'org3']);
    }, 30_000);

    it('what is kept for one with nothing under way goes to no other', async () => {
      const MB = 1024 * 1024;
      const sizes = { a: 15 * MB, b: 12 * MB, c: 6 * MB };
      stream = Object.entries(sizes).map(([runId, size], i): Entry => [`${1000 + i}-0`, ['event', makeContentEvent(runId, 'v1', 't', { type: 'text', text: 'x '.repeat(size / 2) })]]);
      stream.push(['1100-0', ['event', makeContentEvent('c2', 'v1', 't', { type: 'text', text: 'x' })]]);
      noted = stream.map(([id]) => id);
      Object.keys(sizes).forEach((id, i) => service.storeLater({ runId: id, organizationId: id, entryId: `${200 + i}-0` }));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(uploading()).toEqual(['a', 'b', 'c']);
      service.storeLater({ runId: 'c2', organizationId: 'c', entryId: '203-0' });
      others('org4');
      await settle();
      expect(uploading()).toEqual(['a', 'b', 'c', 'org4']);
    });

    /** Others with one run each, after those of org1. */
    const others = (...orgs: string[]) => {
      for (const org of orgs) {
        stream.push([`${50 + stream.length}-0`, ['event', makeContentEvent(org, 'v1', 't', { type: 'text', text: 'x' })]]);
        noted = stream.map(([id]) => id);
        service.storeLater({ runId: org, organizationId: org, entryId: `${300 + stream.length}-0` });
      }
    };

    it('keeps a place for other organizations, which take turns', async () => {
      finish(20);
      others('org2', 'org3', 'org4');
      await settle();
      expect(uploading()).toEqual(['run1', 'run2', 'org2', 'org3']);
      ends[1].end();
      ends[2].end();
      ends[3].end();
      await settle();
      expect(uploading().slice(4).sort()).toEqual(['org4', 'run3', 'run4']);
      ends[uploading().indexOf('org4')].end();
      await settle();
      // This place stays free for the next organization, however much waits here.
      expect(uploading()).toHaveLength(7);
      expect(STORED_AT_ONCE_FOR_ONE).toBeLessThan(STORED_AT_ONCE);
      others('org5');
      await settle();
      expect(uploading().at(-1)).toBe('org5');
    });

    it('holds an entry once, however often it comes', async () => {
      finish(1);
      finish(1);
      expect(service.state().waiting).toBe(1);
      await settle();
      ends[0].end();
      await settle();
      expect(uploading()).toEqual(['run1']);
      expect(redis.xack).toHaveBeenCalledTimes(1);
    });

    it('stores a run that ends again after its first trace, and never two of one run at once', async () => {
      finish(1);
      service.storeLater({ runId: 'run1', organizationId: 'org1', entryId: '200-0' });
      await settle();
      expect(uploading()).toEqual(['run1']);
      runArtifactService.findStepTraceKey.mockResolvedValue(artifactStore.upload.mock.calls[0][0].key);
      ends[0].end();
      await settle();
      expect(uploading()).toEqual(['run1']);
      expect(redis.xack.mock.calls.map(([, , id]: string[]) => id)).toEqual(['101-0', '200-0']);
      expect(artifactStore.delete).not.toHaveBeenCalled();
    });

    describe('that wait for long', () => {
      const tick = async (ms: number) => {
        await jest.advanceTimersByTimeAsync(ms);
      };
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());
      const renewed = () => (redis.eval.mock.calls as unknown[][]).map(([, , key, group, consumer, idle, ...ids]) => ({ key, group, consumer, idle, ids }));

      it('keeps its claim on what waits and what is stored, which is no failed attempt', async () => {
        const n = 1_200;
        finish(n);
        await tick(STORE_WITHIN_MS - 1_000);
        expect(uploading()).toHaveLength(STORED_AT_ONCE_FOR_ONE);
        const all = Array.from({ length: n }, (_, i) => `${101 + i}-0`);
        const first = renewed().slice(0, 3);
        expect(first.flatMap(({ ids }) => ids)).toEqual(all);
        expect(first[0]).toMatchObject({ key: RUN_EVENTS_STREAM_KEY, group: RUN_EVENTS_CONSUMER_GROUP, consumer: runEventsConsumerName(), idle: '' });
        expect(renewed()).toHaveLength(3 * Math.floor(STORE_WITHIN_MS / RENEW_EVERY_MS));
        expect(RENEW_EVERY_MS * 3).toBeLessThan(REAPER_IDLE_THRESHOLD_MS);
        // However late, it is stored.
        for (let i = 0; i < 5; i++) {
          ends[i].end();
          await tick(100);
        }
        expect(uploading()).toHaveLength(STORED_AT_ONCE_FOR_ONE + 5);
        expect(redis.xack).toHaveBeenCalledTimes(5);
      });

      it('stops when nothing waits any more', async () => {
        finish(1);
        await tick(10);
        ends[0].end();
        await tick(REAPER_IDLE_THRESHOLD_MS);
        expect(redis.eval).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
      });

      it('does not store what another server took meanwhile, and goes on when a renewal fails', async () => {
        finish(5);
        await tick(10);
        redis.eval.mockRejectedValueOnce(new Error('down')).mockResolvedValue(['101-0', '102-0', '103-0', '105-0']);
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        // The end of a run that nobody has any more was trimmed.
        stream.push(['104-0', ['event', '{}']]);
        await tick(2 * RENEW_EVERY_MS);
        expect(warn.mock.calls.filter(([text]) => String(text).includes('is lost'))).toEqual([]);
        ends[0].end();
        await tick(10);
        expect(uploading()).toEqual(['run1', 'run2', 'run3', 'run5']);
      });

      it('claims nothing again that was given back while a renewal was under way', async () => {
        finish(1_200);
        const scripts: string[] = [];
        let go = () => undefined as void;
        redis.eval.mockImplementation((_lua, _n, _key, _group, _consumer, idle: string, ...ids: string[]) => {
          scripts.push(`${idle === '' ? 'renews' : 'gives back'} ${ids.length}`);
          return scripts.length === 1 ? new Promise((resolve) => (go = () => resolve(ids))) : Promise.resolve(ids);
        });
        await tick(RENEW_EVERY_MS);
        const drained = service.drain();
        await tick(1);
        go();
        await tick(1);
        // Those under way are still held.
        expect(scripts).toEqual(['renews 500', 'gives back 500', 'gives back 500', 'gives back 197']);
        for (const { end } of ends) end();
        await tick(10);
        await drained;
      });

      it('says which trace is lost because the stream was full', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        finish(4);
        redis.eval.mockResolvedValue(['101-0', '102-0', '103-0']);
        await tick(RENEW_EVERY_MS);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('the step trace of run run4 is lost'));
        expect(service.state().waiting).toBe(3);
      });

      it.each([
        ['reading', READ_WITHIN_MS, 2, () => runArtifactService.findStepTraceKey.mockReturnValueOnce(new Promise(() => undefined))],
        // Another was stored meanwhile, so it is left to the reaper, which counts it.
        ['storing', STORE_WITHIN_MS, 1, () => runArtifactService.createInternal.mockReturnValueOnce(new Promise(() => undefined))],
      ])('gives up a %s that hangs, and stores the others', async (_what, limit, acked, hang) => {
        artifactStore.upload.mockImplementation(({ key }) => Promise.resolve({ bucket: 'b', key, region: 'r' }));
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        hang();
        finish(1);
        await tick(limit - 10);
        expect(redis.xack).not.toHaveBeenCalled();
        others('org2');
        await tick(FIRST_PAUSE_MS + 10);
        expect(redis.xack).toHaveBeenCalledTimes(acked);
        expect(service.state().waiting).toBe(0);
        expect(limit).toBeLessThan(REAPER_IDLE_THRESHOLD_MS);
      });
    });

    describe('while the bucket fails', () => {
      const SECOND = 1_000;
      const tick = (ms: number) => jest.advanceTimersByTimeAsync(ms);
      const acked = () => redis.xack.mock.calls.map(([, , id]: string[]) => id);
      /** What each upload meets, by run. */
      let bucket: (runId: string) => Error | null;
      let tried: string[];
      let error: jest.SpyInstance;
      beforeEach(() => {
        jest.useFakeTimers();
        error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        tried = [];
        artifactStore.upload.mockImplementation(({ flowRunId, key }) => {
          tried.push(flowRunId);
          // Without a pause it would try for ever, and the test end for want of memory.
          if (tried.length > 2_000) return new Promise(() => undefined);
          const err = bucket(flowRunId);
          return err ? Promise.reject(err) : Promise.resolve({ bucket: 'b', key, region: 'r' });
        });
      });
      afterEach(() => jest.useRealTimers());
      const down = () => new BucketUnavailableError(new Error('refused'));

      it('uses up no attempt: it pauses, tries another one with waits that grow, and then stores all', async () => {
        let up = false;
        bucket = () => (up ? null : down());
        finish(10);
        await tick(10);
        const first = tried.length;
        expect(first).toBeLessThanOrEqual(STORED_AT_ONCE_FOR_ONE);
        expect(service.state()).toEqual({ bucketUp: false, waiting: 10 });
        await tick(FIRST_PAUSE_MS - 20);
        expect(tried).toHaveLength(first);
        await tick(20);
        expect(tried).toEqual(['run1', 'run2', 'run3', 'run4'].slice(0, first + 1));
        await tick(2 * FIRST_PAUSE_MS);
        expect(tried).toHaveLength(first + 2);

        // It never takes longer than this until one is tried.
        await tick(60 * 60 * SECOND);
        const before = tried.length;
        await tick(10 * LONGEST_PAUSE_MS);
        expect(tried.length - before).toBe(10);
        expect(new Set(tried).size).toBe(10);
        expect(redis.xack).not.toHaveBeenCalled();
        expect(redis.eval.mock.calls.length).toBeGreaterThan(50);
        expect(error).toHaveBeenCalledTimes(1);

        // What comes in the meantime waits, too.
        service.storeLater({ runId: 'run1', organizationId: 'org2', entryId: '200-0' });
        await tick(10);
        // It is the only one that has not failed yet, so it is tried at once.
        expect(tried).toHaveLength(before + 11);

        up = true;
        await tick(LONGEST_PAUSE_MS + SECOND);
        expect(acked()).toHaveLength(11);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
        expect(jest.getTimerCount()).toBe(0);
      });

      it('tries one at a time, and nothing else while that one is under way', async () => {
        bucket = () => down();
        finish(10);
        await tick(10);
        artifactStore.upload.mockImplementationOnce(({ flowRunId, key }) => {
          tried.push(flowRunId);
          return new Promise((resolve) => ends.push({ runId: flowRunId, end: () => resolve({ bucket: 'b', key, region: 'r' }) }));
        });
        const first = tried.length;
        await tick(FIRST_PAUSE_MS);
        others('org2');
        await tick(60 * SECOND);
        expect(tried).toHaveLength(first + 1);
      });

      it.each([
        ['the row', () => runArtifactService.createInternal],
        ['the look for the row', () => runArtifactService.findStepTraceKey],
        ['the acknowledgement', () => redis.xack],
      ])('a short failure of the database or Redis uses up no attempt either: %s', async (_what, command) => {
        const works = command().getMockImplementation();
        command().mockRejectedValue(new Error('Connection terminated'));
        bucket = () => null;
        finish(100);
        await tick(10);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 100 });
        await tick(60 * SECOND);
        expect(service.state().waiting).toBe(100);
        expect(error).toHaveBeenCalledTimes(1);
        command().mockReset();
        command().mockImplementation(works);
        await tick(LONGEST_PAUSE_MS + SECOND);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
        expect(jest.getTimerCount()).toBe(0);
      });

      it.each([
        ['a run that is gone', () => new QueryFailedError('INSERT', [], Object.assign(new Error('foreign key'), { code: '23503' }))],
        ['a trace that is too long for a text', () => new RangeError('Invalid string length')],
      ])('a fault of the trace itself uses up an attempt, and stops nobody: %s', async (_what, fault) => {
        bucket = () => null;
        runArtifactService.createInternal.mockRejectedValueOnce(fault());
        finish(1);
        others('org2');
        await tick(10);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
        expect(redis.xack).toHaveBeenCalledTimes(1);
        expect(error).not.toHaveBeenCalled();
      });

      describe('and other servers can store', () => {
        const givenBack = () => (redis.eval.mock.calls as unknown[][]).filter((call) => call[5] !== '' && !String(call[2]).endsWith(':trace-servers')).flatMap((call) => call.slice(6));
        /** The minutes of the consumer. */
        const minutes = async (n: number) => {
          for (let i = 0; i < n; i++) {
            await tick(60 * SECOND);
            await service.shareHealth();
          }
        };

        it('leaves them what waits after some minutes, tries one now and then, and takes all again when that is stored', async () => {
          bucket = () => down();
          ableOthers = 1;
          finish(10);
          await tick(10);
          await minutes(HAND_OVER_AFTER_MS / 60_000 - 1);
          expect(givenBack()).toEqual([]);
          await minutes(2);
          expect(new Set(givenBack()).size).toBe(10);
          // Nothing is held, so nobody knows how the bucket is.
          expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
          expect(new Set(said)).toEqual(new Set(['not able']));

          await tick(LONGEST_PAUSE_MS);
          redis.eval.mockClear();
          const before = tried.length;
          finish(3);
          await tick(10);
          expect(tried).toHaveLength(before + 1);
          expect(givenBack().sort()).toEqual(['101-0', '102-0', '103-0']);
          expect(service.state().waiting).toBe(0);
          // During the pause it takes none at all.
          finish(1);
          expect(service.state().waiting).toBe(0);

          bucket = () => null;
          await tick(LONGEST_PAUSE_MS);
          finish(1);
          await tick(10);
          finish(3);
          await tick(10);
          expect(acked()).toEqual(['101-0', '101-0', '102-0', '103-0']);
          await service.shareHealth();
          expect(said.at(-1)).toBe('able');
        });

        it('keeps what it holds while none of them can', async () => {
          bucket = () => down();
          finish(10);
          await tick(10);
          await minutes(30);
          expect(givenBack()).toEqual([]);
          expect(service.state()).toEqual({ bucketUp: false, waiting: 10 });
        });
      });

      it('one bad trace alone holds up nobody: the next that comes is tried at once, one in each pause', async () => {
        bucket = (runId) => (runId === 'run1' ? down() : null);
        finish(1);
        await tick(10);
        expect(service.state()).toEqual({ bucketUp: false, waiting: 1 });
        others('org2');
        await tick(10);
        expect(acked()).toHaveLength(1);
        expect(service.state().bucketUp).toBe(true);
      });

      it('in a real outage it tries one early in each pause, and the pause is as long as before', async () => {
        bucket = () => down();
        finish(1);
        await tick(10);
        for (const org of ['org2', 'org3', 'org4']) {
          others(org);
          await tick(10);
        }
        expect(tried).toEqual(['run1', 'org2']);
        await tick(FIRST_PAUSE_MS - 60);
        expect(tried).toHaveLength(2);
        await tick(60);
        expect(tried).toHaveLength(3);
        await tick(2 * FIRST_PAUSE_MS - 200);
        expect(tried).toHaveLength(3);
        await tick(200);
        expect(tried).toHaveLength(4);
      });

      it('a trace that alone fails uses up its attempts, and stops the others once at most', async () => {
        bucket = (runId) => (runId === 'run1' ? down() : null);
        finish(1);
        await tick(10);
        others('org2', 'org3', 'org4');
        await tick(FIRST_PAUSE_MS);
        expect(acked()).toHaveLength(3);
        // Left to the reaper, which counts it.
        expect(tried.filter((runId) => runId === 'run1')).toHaveLength(2);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });

        // While others are stored it does not even stop them.
        const fails: Array<(err: Error) => void> = [];
        artifactStore.upload.mockImplementationOnce(() => new Promise((_resolve, reject) => fails.push(reject)));
        service.storeLater({ runId: 'run1', organizationId: 'org1', entryId: '101-0' });
        others('org5');
        await tick(10);
        fails[0](down());
        await tick(10);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
        expect(acked()).toHaveLength(4);
      });

      it('an object that the bucket refuses uses up its attempts, and shows that it answers', async () => {
        bucket = (runId) => (runId === 'org2' ? new Error('EntityTooLarge') : tried.length === 1 ? down() : null);
        finish(1);
        await tick(10);
        others('org2');
        const upload = artifactStore.upload.getMockImplementation()!;
        let goOn!: () => void;
        artifactStore.upload.mockImplementationOnce(upload).mockImplementationOnce((input) => new Promise((resolve, reject) => (goOn = () => void upload(input).then(resolve, reject))));
        await tick(FIRST_PAUSE_MS);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 1 });
        goOn();
        await tick(10);
        expect(tried).toEqual(['run1', 'org2', 'run1']);
        // The other one is not acknowledged, and no longer held: the reaper counts it.
        expect(acked()).toEqual(['101-0']);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
      });

      it('one that has nothing left to store does not end the tries', async () => {
        bucket = () => down();
        finish(1);
        await tick(10);
        bucket = () => null;
        noted = [];
        others('org2');
        noted = ['1-0'];
        stream = stream.filter(([id]) => id !== '1-0');
        await tick(FIRST_PAUSE_MS);
        expect(service.state()).toMatchObject({ waiting: 0 });
        others('org3');
        await tick(10);
        expect(service.state()).toEqual({ bucketUp: true, waiting: 0 });
      });

      it('gives back at the shutdown what the bucket did not take', async () => {
        const fails: Array<(err: Error) => void> = [];
        artifactStore.upload.mockImplementation(() => new Promise((_resolve, reject) => fails.push(reject)));
        finish(4);
        await tick(10);
        const draining = service.drain();
        await tick(10);
        for (const fail of fails) fail(down());
        await draining;
        expect((redis.eval.mock.calls as unknown[][]).flatMap((call) => call.slice(6))).toEqual(['104-0', '101-0', '102-0', '103-0']);
        expect(jest.getTimerCount()).toBe(0);
      });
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
      expect(uploading()).toHaveLength(STORED_AT_ONCE_FOR_ONE);
      expect(redis.xack).toHaveBeenCalledTimes(STORED_AT_ONCE_FOR_ONE);
      // What waited goes to another server at once, and without an attempt less.
      expect((redis.eval.mock.calls as unknown[][]).map((call) => call.slice(5))).toEqual([[REAPER_IDLE_THRESHOLD_MS, '104-0', '105-0']]);
    });
  });
});
