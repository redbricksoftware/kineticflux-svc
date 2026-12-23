import { Test, TestingModule } from '@nestjs/testing';
import { StreamToPubSubBridge, PUBLISH_REDIS_CLIENT } from './streamToPubSubBridge.service.js';
import { SSE_BRIDGE_REDIS_CLIENT } from '../runEvents.constants.js';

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
      providers: [StreamToPubSubBridge, { provide: SSE_BRIDGE_REDIS_CLIENT, useValue: streamRedis }, { provide: PUBLISH_REDIS_CLIENT, useValue: publishRedis }],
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

    describe('a content block that is too large for the viewers (runner-255-01)', () => {
      const LIMIT = 256 * 1024;
      const published = async (block: object): Promise<{ block: Record<string, unknown>; payload: string }> => {
        const event = JSON.stringify({ type: 'vertex-content-block', category: 'content', runId: 'run-abc', vertexId: 'v1', ts: 't', block });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', event]]]]]);
        await bridge.poll();
        const payload = (publishRedis.publish.mock.calls[0] as [string, string])[1];
        return { payload, block: (JSON.parse(payload) as { block: Record<string, unknown> }).block };
      };

      it('goes out as it is when it fits', async () => {
        const block = { type: 'tool-result', toolCallId: 'c1', output: 'x'.repeat(LIMIT - 500) };
        expect((await published(block)).block).toEqual(block);
      });

      it('has the first rows, everything small, a mark and the original size', async () => {
        const rows = Array.from({ length: 20_000 }, (_, id) => ({ id, name: `customer ${id}` }));
        const { block, payload } = await published({ type: 'tool-result', toolCallId: 'c1', output: { rows, total: 20_000 }, durationMs: 12 });
        const output = block.output as { rows: unknown[]; total: number };
        expect(output.total).toBe(20_000);
        expect(output.rows.length).toBeGreaterThan(5_000);
        expect(output.rows).toEqual(rows.slice(0, output.rows.length));
        expect(block).toMatchObject({ type: 'tool-result', toolCallId: 'c1', durationMs: 12, shortened: { originalBytes: Buffer.byteLength(JSON.stringify({ rows, total: 20_000 })) } });
        expect(Buffer.byteLength(payload)).toBeLessThan(LIMIT + 1_000);
      });

      it.each([
        ['tool-use', 'toolInput'],
        ['custom', 'payload'],
      ])('%s: a text deep inside is cut at a whole character', async (type, field) => {
        const { block, payload } = await published({ type, [field]: { a: [{ text: `"${'\u{1F600}'.repeat(LIMIT)}` }] } });
        const { a } = block[field] as { a: { text: string }[] };
        expect(a[0].text).toMatch(/^"\u{1F600}+$/u);
        expect(Buffer.byteLength(payload)).toBeGreaterThan(LIMIT / 2);
        expect(Buffer.byteLength(payload)).toBeLessThan(LIMIT + 1_000);
        expect(block.shortened).toEqual({ originalBytes: expect.any(Number) as unknown });
      });

      it('shows nothing of a secret at the cut', async () => {
        const secret = `sk_live_${'a1B2'.repeat(10)}`;
        const { payload } = await published({ type: 'tool-result', toolCallId: 'c1', output: `${'x '.repeat(LIMIT / 2 - 12)}${secret} ${'y'.repeat(LIMIT)}` });
        expect(payload).not.toContain('sk_live');
        expect(payload).not.toContain('a1B2');
      });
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

    // ---------------------------------------------------------------------------
    // SEC-B-01 (security review, Flux B Task 21): a KF-tier vertex-built/failed
    // event's usage[] carries the actual-served provider/model (post-failover
    // identity). That must reach org users ONLY through the TIER_MODEL_DISCLOSE
    // -gated served-models endpoint, never the general SSE run stream — this is
    // the choke point for that leak (surface A of SEC-B-01; surface B is the
    // persisted vertex-results DTO, fixed separately).
    // ---------------------------------------------------------------------------
    describe('SEC-B-01 — masks KF-tier served provider/model in usage[] before publish', () => {
      it('masks provider/model on a KF_TIER usage record, preserving tierKey/tierVersion/providerSource and token fields', async () => {
        const payload = JSON.stringify({
          runId: 'run-kf',
          type: 'vertex-built',
          vertexId: 'v-1',
          usage: [
            {
              inputTokens: 100,
              outputTokens: 50,
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              providerSource: 'KF_TIER',
              tierKey: 'FOCUS',
              tierVersion: '1.0.0',
            },
          ],
        });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', payload]]]]]);

        await bridge.poll();

        expect(publishRedis.publish).toHaveBeenCalledTimes(1);
        const [channel, published] = publishRedis.publish.mock.calls[0] as [string, string];
        expect(channel).toBe('kf:run:run-kf');
        const body = JSON.parse(published) as { usage: Array<Record<string, unknown>> };
        expect(body.usage[0]['provider']).not.toBe('anthropic');
        expect(body.usage[0]['model']).not.toBe('claude-sonnet-4-6');
        expect(published).not.toContain('anthropic');
        expect(published).not.toContain('claude-sonnet-4-6');
        // Opaque badge data + billing-source flag pass through unmasked.
        expect(body.usage[0]['providerSource']).toBe('KF_TIER');
        expect(body.usage[0]['tierKey']).toBe('FOCUS');
        expect(body.usage[0]['tierVersion']).toBe('1.0.0');
        // Non-identity fields untouched.
        expect(body.usage[0]['inputTokens']).toBe(100);
        expect(body.usage[0]['outputTokens']).toBe(50);
      });

      it('leaves a BYO usage record (no providerSource) completely unchanged', async () => {
        const payload = JSON.stringify({
          runId: 'run-byo',
          type: 'vertex-built',
          usage: [{ inputTokens: 10, outputTokens: 5, provider: 'openai', model: 'gpt-5' }],
        });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', payload]]]]]);

        await bridge.poll();

        expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-byo', payload);
      });

      it('masks only the KF_TIER record in a mixed usage[] array (multi-model vertex)', async () => {
        const payload = JSON.stringify({
          runId: 'run-mixed',
          type: 'vertex-built',
          usage: [
            { inputTokens: 1, outputTokens: 1, provider: 'openai', model: 'gpt-5', providerSource: 'BYO' },
            { inputTokens: 2, outputTokens: 2, provider: 'anthropic', model: 'claude-sonnet-4-6', providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0.0' },
          ],
        });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', payload]]]]]);

        await bridge.poll();

        const [, published] = publishRedis.publish.mock.calls[0] as [string, string];
        const body = JSON.parse(published) as { usage: Array<Record<string, unknown>> };
        expect(body.usage[0]['provider']).toBe('openai'); // BYO untouched
        expect(body.usage[0]['model']).toBe('gpt-5');
        expect(body.usage[1]['provider']).not.toBe('anthropic'); // KF_TIER masked
        expect(body.usage[1]['model']).not.toBe('claude-sonnet-4-6');
      });

      it('publishes an event with no usage[] field byte-identical to the original (fast path)', async () => {
        const payload = JSON.stringify({ runId: 'run-plain', type: 'vertex-started', vertexId: 'v-1' });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', payload]]]]]);

        await bridge.poll();

        expect(publishRedis.publish).toHaveBeenCalledWith('kf:run:run-plain', payload);
      });

      it('applies masking on vertex-failed events too (usage[] can be present on a failed call)', async () => {
        const payload = JSON.stringify({
          runId: 'run-kf-failed',
          type: 'vertex-failed',
          error: { errorType: 'Unknown', code: null, message: 'boom', retryable: false, userMessage: null },
          usage: [{ inputTokens: 5, outputTokens: 0, provider: 'anthropic', model: 'claude-sonnet-4-6', providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0.0' }],
        });
        streamRedis.xreadgroup.mockResolvedValueOnce([['kf:run-events', [['1-0', ['event', payload]]]]]);

        await bridge.poll();

        const [, published] = publishRedis.publish.mock.calls[0] as [string, string];
        expect(published).not.toContain('claude-sonnet-4-6');
      });
    });
  });
});
