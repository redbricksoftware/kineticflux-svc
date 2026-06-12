import { Test, TestingModule } from '@nestjs/testing';
import { StreamToPubSubBridge, PUBLISH_REDIS_CLIENT } from './streamToPubSubBridge.service.js';
import { STREAM_REDIS_CLIENT } from './runEvents.service.js';

describe('StreamToPubSubBridge', () => {
  let bridge: StreamToPubSubBridge;
  let streamRedis: {
    xreadgroup: jest.Mock;
    xgroup: jest.Mock;
    xack: jest.Mock;
  };
  let publishRedis: {
    publish: jest.Mock;
  };

  // Compile the NestJS module ONCE per suite (beforeAll) to avoid
  // accumulating ~170 MB of NestJS/runner heap per test under jest's
  // VM-modules mode (the original 10 tests used beforeEach which was fine,
  // but adding ≥13 more tests pushes the per-worker heap over 1 GB). The
  // beforeEach resets mock call history so each test sees a clean slate.
  beforeAll(async () => {
    streamRedis = {
      xreadgroup: jest.fn(),
      xgroup: jest.fn().mockResolvedValue('OK'),
      xack: jest.fn().mockResolvedValue(1),
    };
    publishRedis = {
      publish: jest.fn().mockResolvedValue(1),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [StreamToPubSubBridge, { provide: STREAM_REDIS_CLIENT, useValue: streamRedis }, { provide: PUBLISH_REDIS_CLIENT, useValue: publishRedis }],
    }).compile();

    bridge = module.get<StreamToPubSubBridge>(StreamToPubSubBridge);
  });

  beforeEach(() => {
    // Reset mock call history between tests without re-compiling the module.
    streamRedis.xreadgroup.mockReset();
    streamRedis.xgroup.mockReset();
    streamRedis.xgroup.mockResolvedValue('OK');
    streamRedis.xack.mockReset();
    streamRedis.xack.mockResolvedValue(1);
    publishRedis.publish.mockReset();
    publishRedis.publish.mockResolvedValue(1);
  });

  // ---------------------------------------------------------------------------
  // onModuleInit — consumer group creation (PATTERN-IDEMPOTENT)
  // ---------------------------------------------------------------------------

  describe('onModuleInit()', () => {
    afterEach(() => {
      // Ensure the background poll loop is stopped after each onModuleInit test
      // so it does not leak into subsequent tests or cause unhandled rejections.
      bridge.onModuleDestroy();
    });

    it('creates the consumer group on a fresh deployment (XGROUP CREATE succeeds)', async () => {
      streamRedis.xgroup.mockResolvedValueOnce('OK');
      // Let the poll loop return immediately so the background fiber exits cleanly.
      streamRedis.xreadgroup.mockResolvedValue(null);

      await bridge.onModuleInit();

      expect(streamRedis.xgroup).toHaveBeenCalledWith('CREATE', 'kf:run-events', 'sse-bridge', '$', 'MKSTREAM');
    });

    it('silently ignores BUSYGROUP error (group already exists — normal restart)', async () => {
      streamRedis.xgroup.mockRejectedValueOnce(new Error('BUSYGROUP Consumer Group name already exists'));
      streamRedis.xreadgroup.mockResolvedValue(null);

      // Should not throw
      await expect(bridge.onModuleInit()).resolves.not.toThrow();
    });

    it('does not call xgroup when consumer is disabled via RUN_EVENTS_CONSUMER_ENABLED=false', async () => {
      // isRunEventsConsumerEnabled() reads from env at call time — flip the flag
      // before the call without creating a second NestJS module.
      const saved = process.env['RUN_EVENTS_CONSUMER_ENABLED'];
      process.env['RUN_EVENTS_CONSUMER_ENABLED'] = 'false';
      try {
        await bridge.onModuleInit();
        expect(streamRedis.xgroup).not.toHaveBeenCalled();
      } finally {
        if (saved === undefined) delete process.env['RUN_EVENTS_CONSUMER_ENABLED'];
        else process.env['RUN_EVENTS_CONSUMER_ENABLED'] = saved;
      }
    });
  });

  describe('poll()', () => {
    it('publishes to the correct per-run channel for each event', async () => {
      const payload = JSON.stringify({ runId: 'run-abc', type: 'vertex-built' });
      const fields = ['event', payload];
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', [['1-0', fields]]]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-abc', payload);
    });

    it('publishes to different channels for different runIds', async () => {
      const payload1 = JSON.stringify({ runId: 'run-111', type: 'vertex-built' });
      const payload2 = JSON.stringify({ runId: 'run-222', type: 'vertex-failed' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [
        [
          'kf:run-events',
          [
            ['1-0', ['event', payload1]],
            ['2-0', ['event', payload2]],
          ],
        ],
      ];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-111', payload1);
      expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-222', payload2);
      expect(publishRedis.publish).toHaveBeenCalledTimes(2);
    });

    it('ACKs all processed entries', async () => {
      const payload = JSON.stringify({ runId: 'run-abc', type: 'vertex-built' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [
        [
          'kf:run-events',
          [
            ['1-0', ['event', payload]],
            ['2-0', ['event', JSON.stringify({ runId: 'run-xyz', type: 'run-finished' })]],
          ],
        ],
      ];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0', '2-0');
    });

    it('returns early without ACKing when XREADGROUP returns null (BLOCK timeout)', async () => {
      streamRedis.xreadgroup.mockResolvedValueOnce(null);

      await bridge.poll();

      expect(publishRedis.publish).not.toHaveBeenCalled();
      expect(streamRedis.xack).not.toHaveBeenCalled();
    });

    it('creates consumer group on NOGROUP error (self-heal)', async () => {
      const noGroupError = new Error("NOGROUP No such consumer group 'sse-bridge'");
      streamRedis.xreadgroup.mockRejectedValueOnce(noGroupError);

      await bridge.poll();

      expect(streamRedis.xgroup).toHaveBeenCalledWith('CREATE', 'kf:run-events', 'sse-bridge', '$', 'MKSTREAM');
      expect(publishRedis.publish).not.toHaveBeenCalled();
    });

    it('self-heal NOGROUP swallows BUSYGROUP on the recreate (svc-31-F3 — concurrent replica race)', async () => {
      // Two replicas both hit NOGROUP; the second replica's xgroup CREATE receives
      // BUSYGROUP (group already recreated by the first).  Must NOT propagate to
      // pollLoop — just return cleanly from poll().
      streamRedis.xreadgroup.mockRejectedValueOnce(new Error("NOGROUP No such consumer group 'sse-bridge'"));
      streamRedis.xgroup.mockRejectedValueOnce(new Error('BUSYGROUP Consumer Group name already exists'));

      await expect(bridge.poll()).resolves.not.toThrow();
      expect(publishRedis.publish).not.toHaveBeenCalled();
    });

    it('self-heal NOGROUP re-throws non-BUSYGROUP errors from the CREATE step', async () => {
      streamRedis.xreadgroup.mockRejectedValueOnce(new Error("NOGROUP No such consumer group 'sse-bridge'"));
      streamRedis.xgroup.mockRejectedValueOnce(new Error('OOM command not allowed'));

      await expect(bridge.poll()).rejects.toThrow('OOM');
    });

    it('re-throws non-NOGROUP errors so pollLoop can backoff', async () => {
      const redisError = new Error('LOADING Redis is loading the dataset in memory');
      streamRedis.xreadgroup.mockRejectedValueOnce(redisError);

      await expect(bridge.poll()).rejects.toThrow('LOADING');
    });

    it('ACKs and warns on unparseable JSON events — does not block', async () => {
      const goodPayload = JSON.stringify({ runId: 'run-good', type: 'vertex-built' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [
        [
          'kf:run-events',
          [
            ['1-0', ['event', '{not-valid-json']],
            ['2-0', ['event', goodPayload]],
          ],
        ],
      ];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      // Bad entry is ACKed (acked alongside the good one)
      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0', '2-0');
      // Good entry is still published
      expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-good', goodPayload);
      expect(publishRedis.publish).toHaveBeenCalledTimes(1);
    });

    it('ACKs entries missing the "event" field', async () => {
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', [['1-0', ['other_field', 'some_value']]]]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0');
      expect(publishRedis.publish).not.toHaveBeenCalled();
    });

    it('does not call xack when there are no entries', async () => {
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', []]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(streamRedis.xack).not.toHaveBeenCalled();
    });

    it('uses the stream client for reading and a separate client for publishing', async () => {
      const payload = JSON.stringify({ runId: 'run-separate', type: 'vertex-built' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', [['1-0', ['event', payload]]]]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      // streamRedis: xreadgroup + xack — not publish
      expect(streamRedis.xreadgroup).toHaveBeenCalled();
      expect(streamRedis.xack).toHaveBeenCalled();
      expect((streamRedis as unknown as { publish?: jest.Mock }).publish).toBeUndefined();

      // publishRedis: publish only — not xreadgroup
      expect(publishRedis.publish).toHaveBeenCalled();
      expect((publishRedis as unknown as { xreadgroup?: jest.Mock }).xreadgroup).toBeUndefined();
    });

    // svc-31-F2 / svc-30-F7: missing runId guard
    it('ACKs and warns without publishing when event is parseable but runId is absent (svc-31-F2)', async () => {
      // A valid-JSON event that omits runId must NOT publish to 'kf:run:undefined'.
      const noRunIdPayload = JSON.stringify({ type: 'vertex-built', vertexId: 'v-1' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', [['1-0', ['event', noRunIdPayload]]]]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(publishRedis.publish).not.toHaveBeenCalled();
      // Must still ACK so the entry is removed from the pending list
      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0');
    });

    it('ACKs and warns without publishing when runId is an empty string (svc-30-F7)', async () => {
      const emptyRunIdPayload = JSON.stringify({ runId: '', type: 'vertex-built' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [['kf:run-events', [['1-0', ['event', emptyRunIdPayload]]]]];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(publishRedis.publish).not.toHaveBeenCalled();
      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0');
    });

    it('still publishes the good entry when a missing-runId entry precedes it', async () => {
      const noRunIdPayload = JSON.stringify({ type: 'vertex-built' });
      const goodPayload = JSON.stringify({ runId: 'run-good', type: 'vertex-built' });
      const xreadgroupResult: Array<[string, Array<[string, string[]]>]> = [
        [
          'kf:run-events',
          [
            ['1-0', ['event', noRunIdPayload]],
            ['2-0', ['event', goodPayload]],
          ],
        ],
      ];
      streamRedis.xreadgroup.mockResolvedValueOnce(xreadgroupResult);

      await bridge.poll();

      expect(publishRedis.publish).toHaveBeenCalledTimes(1);
      expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-good', goodPayload);
      expect(streamRedis.xack).toHaveBeenCalledWith('kf:run-events', 'sse-bridge', '1-0', '2-0');
    });
  });
});
