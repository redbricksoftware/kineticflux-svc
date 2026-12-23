import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import type { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { StepTraceFlushService } from './stepTraceFlush.service.js';
import { RUN_EVENTS_STREAM_KEY } from './runEventsConsumer.service.js';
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
  const redis = {
    xrange: jest.fn(),
    xdel: jest.fn().mockResolvedValue(1),
  };
  const artifactStore = {
    upload: jest.fn() as jest.Mock<Promise<S3UploadResult>, [S3UploadInput]>,
  };
  const runArtifactService = {
    createInternal: jest.fn().mockResolvedValue({ runArtifactId: 'art-1' }),
    existsStepTrace: jest.fn().mockResolvedValue(false),
  };
  const kfEvents = { emit: jest.fn() };
  const getInt = jest.fn();

  let service: StepTraceFlushService;

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset implementations to defaults after each test
    redis.xrange.mockResolvedValue([]);
    redis.xdel.mockResolvedValue(1);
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
      redis as unknown as Redis,
      artifactStore as unknown as S3ArtifactStore,
      runArtifactService as unknown as RunArtifactService,
      kfEvents as unknown as KFEventEmitterV2,
      flowRunRead as unknown as Repository<FlowRun>,
      { getInt } as unknown as PlatformSettingsService,
    );
  });

  it('no-ops on zero content events for the given runId', async () => {
    redis.xrange.mockResolvedValue([
      // A terminal event for the same run — should be ignored
      ['1-0', ['event', JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'run1', ts: 't', status: 'SUCCEEDED' })]],
      // A content event for a DIFFERENT run — should be ignored
      ['2-0', ['event', makeContentEvent('other-run', 'v1', 't2', { type: 'text-delta', text: 'x' })]],
    ]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
    expect(redis.xdel).not.toHaveBeenCalled();
    expect(kfEvents.emit).not.toHaveBeenCalled();
  });

  it('flushes content events to S3 and inserts run_artifacts row with vertexId=run sentinel', async () => {
    redis.xrange.mockResolvedValue([
      ['1-0', ['event', makeContentEvent('run1', 'agent-1', '2026-05-23T21:14:32.001Z', { type: 'text-delta', text: 'hi' })]],
      ['2-0', ['event', makeContentEvent('run1', 'agent-1', '2026-05-23T21:14:32.050Z', { type: 'tool-use', toolCallId: 'c1', toolName: 't', toolInput: {} })]],
    ]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    expect(artifactStore.upload).toHaveBeenCalledTimes(1);
    const uploadCall = artifactStore.upload.mock.calls[0][0];
    expect(uploadCall.organizationId).toBe('org1');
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
    redis.xrange.mockResolvedValue([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'hi' })]]]);
    const before = Date.now();
    await service.flushIfPresent('run1', 'org1', 'flow1');
    expect(getInt).toHaveBeenCalledWith('vertex_payload_retention_days', 30);
    const { expiresAt } = (runArtifactService.createInternal.mock.calls[0] as [{ expiresAt: Date }])[0];
    expect(Math.round((expiresAt.getTime() - before) / 86_400_000)).toBe(12);
  });

  it('is idempotent — skips when a step-trace artifact already exists for the run', async () => {
    runArtifactService.existsStepTrace.mockResolvedValue(true);
    redis.xrange.mockResolvedValue([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'x' })]]]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    // existsStepTrace guard runs FIRST — no upload, no insert
    expect(redis.xrange).not.toHaveBeenCalled();
    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
  });

  it('handles malformed stream entries gracefully (skips entries without event field)', async () => {
    redis.xrange.mockResolvedValue([
      ['1-0', ['someOtherField', 'value']], // malformed — no 'event' key
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'ok' })]],
    ]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    // Should flush the one valid content event
    expect(artifactStore.upload).toHaveBeenCalledTimes(1);
    const lines = artifactStore.upload.mock.calls[0][0].body
      .toString('utf8')
      .split('\n')
      .filter((l: string) => l.length > 0);
    expect(lines).toHaveLength(1);
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '2-0');
  });

  it('treats stream-trimmed case as no-op flush (zero content entries after XRANGE)', async () => {
    // Stream was trimmed — XRANGE returns empty
    redis.xrange.mockResolvedValue([]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    expect(artifactStore.upload).not.toHaveBeenCalled();
    expect(runArtifactService.createInternal).not.toHaveBeenCalled();
  });

  it('XDEL uses per-id deletion, not MINID (preserves terminal events)', async () => {
    redis.xrange.mockResolvedValue([
      // content event id is BETWEEN two terminal event ids (interleaved)
      ['1-0', ['event', JSON.stringify({ type: 'vertex-started', category: 'terminal', runId: 'run1', vertexId: 'v1', ts: 't' })]],
      ['2-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'delta' })]],
      ['3-0', ['event', JSON.stringify({ type: 'run-finished', category: 'terminal', runId: 'run1', ts: 't', status: 'SUCCEEDED' })]],
    ]);

    await service.flushIfPresent('run1', 'org1', 'flow1');

    // Only the content event id (2-0) should be XDEL'd — NOT 1-0 or 3-0
    expect(redis.xdel).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, '2-0');
  });

  // ---------------------------------------------------------------------------
  // SVC-PERF-015 — bounded, paged XRANGE instead of one unbounded '+' scan
  // ---------------------------------------------------------------------------

  describe('paged XRANGE (SVC-PERF-015)', () => {
    const PAGE_SIZE = 1000;

    it('passes a bounded COUNT on every XRANGE call — never an unbounded scan', async () => {
      redis.xrange.mockResolvedValue([]);

      await service.flushIfPresent('run1', 'org1', 'flow1');

      expect(redis.xrange).toHaveBeenCalledWith(RUN_EVENTS_STREAM_KEY, expect.any(String), '+', 'COUNT', PAGE_SIZE);
    });

    it('pages through multiple full pages using an exclusive cursor, and stops once a page is short of PAGE_SIZE', async () => {
      const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => [`${i + 1}-0`, ['event', JSON.stringify({ type: 'noise', category: 'terminal', runId: 'run1', ts: 't' })]] as [string, string[]]);
      const lastPage = [[`${PAGE_SIZE + 1}-0`, ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'final' })]] as [string, string[]]];

      redis.xrange.mockResolvedValueOnce(fullPage).mockResolvedValueOnce(lastPage);

      await service.flushIfPresent('run1', 'org1', 'flow1');

      expect(redis.xrange).toHaveBeenCalledTimes(2);
      // Second call's cursor must be the EXCLUSIVE-range form of the first
      // page's last id, so the same entry is never re-scanned.
      const secondCallArgs = redis.xrange.mock.calls[1] as unknown[];
      expect(secondCallArgs[1]).toBe(`(${PAGE_SIZE}-0`);

      // The single content event from page 2 was still found and flushed.
      expect(artifactStore.upload).toHaveBeenCalledTimes(1);
    });

    it('stops after one page when the first page already comes back short of PAGE_SIZE (no wasted second call)', async () => {
      redis.xrange.mockResolvedValue([['1-0', ['event', makeContentEvent('run1', 'v1', 't', { type: 'text-delta', text: 'x' })]]]);

      await service.flushIfPresent('run1', 'org1', 'flow1');

      expect(redis.xrange).toHaveBeenCalledTimes(1);
    });

    it('stops immediately when a page comes back empty (stream trimmed mid-page)', async () => {
      const fullPage = Array.from({ length: PAGE_SIZE }, (_, i) => [`${i + 1}-0`, ['event', JSON.stringify({ type: 'noise', category: 'terminal', runId: 'run1', ts: 't' })]] as [string, string[]]);
      redis.xrange.mockResolvedValueOnce(fullPage).mockResolvedValueOnce([]);

      await service.flushIfPresent('run1', 'org1', 'flow1');

      expect(redis.xrange).toHaveBeenCalledTimes(2);
      expect(artifactStore.upload).not.toHaveBeenCalled();
    });
  });
});
