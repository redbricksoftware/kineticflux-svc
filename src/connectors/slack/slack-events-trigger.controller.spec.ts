import { createHmac } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { GoneException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, RunTriggerENUM, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { SlackEventsTriggerController } from './slack-events-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SIGNING_SECRET = 'test-signing-secret-1234567890ab';
const ORG_ID = 'org-uuid-0000-0000-0000-000000000001';
const TRIGGER_ID = 'trig-uuid-0000-0000-0000-000000000001';
const FLOW_ID = 'flow-uuid-0000-0000-0000-000000000001';
const VERTEX_ID = 'vertex-slack-1';
const SECRET_REF_ID = 'sref-uuid-0000-0000-0000-000000000001';

/** Returns current epoch seconds as a string (fresh enough to pass replay check). */
function freshTimestamp(): string {
  return String(Math.floor(Date.now() / 1000));
}

/** Build a valid Slack HMAC-SHA256 signature for the given body + timestamp. */
function makeSlackSignature(timestamp: string, body: string, secret = SIGNING_SECRET): string {
  const sigBase = `v0:${timestamp}:${body}`;
  const hex = createHmac('sha256', secret).update(sigBase, 'utf8').digest('hex');
  return `v0=${hex}`;
}

function makeTriggerRow(overrides: Partial<Trigger> = {}): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: VERTEX_ID,
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: {
      eventTypes: ['message', 'app_mention'],
    },
    signingSecretRefId: SECRET_REF_ID,
    pollingSecretRefId: null,
    lastTriggeredAt: null,
    nextFireAt: null,
    standardFields: {} as unknown as StandardFields,
    organization: {} as unknown as Relation<Organization>,
    flow: {} as unknown as Relation<Flow>,
    signingSecretRef: null,
    pollingSecretRef: null,
    ...overrides,
  };
}

function makeRawBodyRequest(body: string): RawBodyRequest<Request> {
  return { rawBody: Buffer.from(body, 'utf8'), headers: {} } as unknown as RawBodyRequest<Request>;
}

function messageEventBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'event_callback',
    team_id: 'T001',
    event: {
      type: 'message',
      user: 'U001',
      channel: 'C001',
      ts: '1234567890.000001',
      text: 'hello',
      ...overrides,
    },
  });
}

// ---------------------------------------------------------------------------
// Module setup
// ---------------------------------------------------------------------------

describe('SlackEventsTriggerController', () => {
  let controller: SlackEventsTriggerController;
  let triggersRead: { findOne: jest.Mock };
  let secrets: { resolve: jest.Mock };
  let runs: { enqueue: jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
  let ds: { query: jest.Mock };

  beforeEach(async () => {
    triggersRead = { findOne: jest.fn() };
    secrets = { resolve: jest.fn() };
    runs = { enqueue: jest.fn() as jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
    ds = { query: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SlackEventsTriggerController],
      providers: [
        {
          provide: getRepositoryToken(Trigger, 'read'),
          useValue: triggersRead,
        },
        {
          provide: SecretRefService,
          useValue: secrets,
        },
        {
          provide: RunsEnqueueService,
          useValue: runs,
        },
        {
          provide: getDataSourceToken(),
          useValue: ds,
        },
        // WebhookRateLimitGuard is now a class-level guard on this controller
        // (XC-webhooks-ingress-F4). Provide IB_REDIS_CLIENT so NestJS can
        // instantiate it; the guard itself is not under test here so the mock
        // redis always returns a safe "allow" result.
        WebhookRateLimitGuard,
        {
          provide: IB_REDIS_CLIENT,
          useValue: {
            eval: jest.fn().mockResolvedValue(1),
          },
        },
      ],
    }).compile();

    controller = module.get(SlackEventsTriggerController);
  });

  // -------------------------------------------------------------------------
  // Happy path — event delivery
  // -------------------------------------------------------------------------

  describe('valid event delivery', () => {
    it('enqueues a flow run and returns undefined for a valid signed message event', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-001', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      const result = await controller.ingress(TRIGGER_ID, req, sig, ts);

      expect(result).toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);

      const call = runs.enqueue.mock.calls[0][0];
      expect(call.triggerId).toBe(TRIGGER_ID);
      expect(call.organizationId).toBe(ORG_ID);
      expect(call.flowId).toBe(FLOW_ID);
      expect(call.triggeredBy).toBe(RunTriggerENUM.WEBHOOK);

      // Vertex inputs carry normalised payload as JSON string.
      const inputs = call.inputs as Record<string, { data: string }>;
      const vertexInput = inputs[VERTEX_ID];
      const parsed = JSON.parse(vertexInput.data) as { event: { type: string; user: string }; teamId: string };
      expect(parsed.event.type).toBe('message');
      expect(parsed.event.user).toBe('U001');
      expect(parsed.teamId).toBe('T001');
    });
  });

  // -------------------------------------------------------------------------
  // url_verification handshake
  // -------------------------------------------------------------------------

  describe('url_verification', () => {
    it('echoes challenge and returns 200 when signature is valid', async () => {
      const ts = freshTimestamp();
      const body = JSON.stringify({ type: 'url_verification', challenge: 'deadbeef1234' });
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      const result = await controller.ingress(TRIGGER_ID, req, sig, ts);

      expect(result).toEqual({ challenge: 'deadbeef1234' });
      // No run must be enqueued for a url_verification event.
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('rejects url_verification with a bad signature (401)', async () => {
      const ts = freshTimestamp();
      const body = JSON.stringify({ type: 'url_verification', challenge: 'deadbeef' });
      const badSig = 'v0=' + 'x'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Bad signature → 401
  // -------------------------------------------------------------------------

  describe('bad signature', () => {
    it('throws 401 when signature does not match', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const badSig = 'v0=' + 'a'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws 401 when body is tampered after signing', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);
      const tamperedBody = body + 'X';

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(tamperedBody);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Stale timestamp → 401
  // -------------------------------------------------------------------------

  describe('stale timestamp', () => {
    it('throws 401 when timestamp is more than 5 minutes old', async () => {
      // Construct a timestamp that is 6 minutes in the past.
      const staleTs = String(Math.floor(Date.now() / 1000) - 6 * 60);
      const body = messageEventBody();
      const sig = makeSlackSignature(staleTs, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, staleTs)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Missing auth headers → 401
  // -------------------------------------------------------------------------

  describe('missing auth headers', () => {
    it('throws 401 when signature header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, '', freshTimestamp())).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws 401 when timestamp header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, 'v0=' + 'a'.repeat(64), '')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Unknown trigger → 401
  // -------------------------------------------------------------------------

  describe('unknown trigger', () => {
    it('throws 401 when trigger row does not exist (no enumeration)', async () => {
      triggersRead.findOne.mockResolvedValue(null);

      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws 401 when trigger config has no eventTypes array (wrong trigger kind)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: {} }));

      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Missing signingSecretRefId → 500
  // -------------------------------------------------------------------------

  describe('missing signingSecretRefId', () => {
    it('throws 500 when trigger has no signingSecretRefId (config error)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));

      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(InternalServerErrorException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Event-type filter
  // -------------------------------------------------------------------------

  describe('event-type filter', () => {
    it('enqueues when event type is in configuredEventTypes', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: ['message'] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({});

      const req = makeRawBodyRequest(body);
      await controller.ingress(TRIGGER_ID, req, sig, ts);
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('does NOT enqueue when event type is not in configuredEventTypes (but returns success)', async () => {
      // Trigger is configured for 'app_mention' only; payload is 'message'.
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: ['app_mention'] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      const result = await controller.ingress(TRIGGER_ID, req, sig, ts);

      // Slack expects a 2xx — not an error; just no enqueue.
      expect(result).toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('enqueues for all event types when configuredEventTypes is empty', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      // Empty eventTypes array = accept all.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: [] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({});

      const req = makeRawBodyRequest(body);
      await controller.ingress(TRIGGER_ID, req, sig, ts);
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Disabled trigger → 410 (after signature verification)
  // -------------------------------------------------------------------------

  describe('disabled trigger', () => {
    it('throws GoneException (410) when trigger.enabled is false and signature is valid', async () => {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(GoneException);
      // Enqueue must NOT be called for a disabled trigger.
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException (401) — not GoneException — when signature is invalid on a disabled trigger (no state leak)', async () => {
      // SECURITY: the disabled check must happen AFTER signature verification.
      // An unauthenticated caller with a bad sig must still get 401, not 410,
      // even if the trigger happens to be disabled — otherwise we'd leak the
      // enabled state to callers who don't hold the signing secret.
      const ts = freshTimestamp();
      const body = messageEventBody();
      const badSig = 'v0=' + 'b'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, ts)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('does NOT echo url_verification challenge for a disabled trigger (410 before echo)', async () => {
      // A disabled trigger must be fully non-functional — including blocking the
      // Slack url_verification handshake. The disabled check runs before the
      // url_verification branch.
      const ts = freshTimestamp();
      const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, ts)).rejects.toThrow(GoneException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Controller bootstrap
  // -------------------------------------------------------------------------

  describe('controller bootstrap', () => {
    it('is defined', () => {
      expect(controller).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Chat branch (SlackChatTrigger — config.sessionKeyStrategy present)
  // -------------------------------------------------------------------------

  describe('chat branch', () => {
    /** A chat trigger: has both eventTypes (Slack guard) and sessionKeyStrategy (chat branch gate). */
    function makeChatTriggerRow(overrides: Partial<Trigger> = {}): Trigger {
      return makeTriggerRow({
        config: {
          sessionKeyStrategy: 'THREAD',
          eventTypes: ['app_mention', 'message'],
        },
        ...overrides,
      });
    }

    /** Slack event_callback envelope for an app_mention from a human user. */
    function makeChatPayload(overrides: Record<string, unknown> = {}): string {
      return JSON.stringify({
        type: 'event_callback',
        team_id: 'T_TEAM1',
        event_id: 'Ev_CHAT_001',
        authorizations: [{ user_id: 'U_BOT' }],
        event: {
          type: 'app_mention',
          user: 'U_HUMAN',
          channel: 'C_CHAN1',
          ts: '1717000000.123456',
          text: 'Hello bot!',
          channel_type: 'channel',
        },
        ...overrides,
      });
    }

    it('drops a message from the bot user (loop prevention) without enqueueing', async () => {
      // event.user === authorizations[0].user_id → shouldDropSlackEvent returns true.
      const ts = freshTimestamp();
      const body = makeChatPayload({
        event: {
          type: 'message',
          user: 'U_BOT', // same as authorizations[0].user_id
          channel: 'C_CHAN1',
          ts: '1717000000.000001',
          text: 'I am the bot replying',
          channel_type: 'channel',
        },
      });
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeChatTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      const result = await controller.ingress(TRIGGER_ID, req, sig, ts);

      expect(result).toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
      // Loop prevention fires before dedup — ds.query must NOT be called.
      expect(ds.query).not.toHaveBeenCalled();
    });

    it('enqueues exactly once for duplicate event_id delivery', async () => {
      // Atomic-claim dedup (SVC-BUG-301): ONE statement per delivery —
      //   first ingress:  INSERT … ON CONFLICT DO NOTHING RETURNING → [row] (won) → enqueue
      //   second ingress: same INSERT → [] (conflict) → skip, no enqueue
      ds.query
        .mockResolvedValueOnce([{ eventId: 'Ev_CHAT_001' }]) // first ingress: claim won
        .mockResolvedValueOnce([]); // second ingress: claim lost (already held)

      const ts = freshTimestamp();
      const body = makeChatPayload();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeChatTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-chat-1' });

      const req = makeRawBodyRequest(body);
      await controller.ingress(TRIGGER_ID, req, sig, ts);

      // Second call with the same body / event_id (Slack retry).
      // We need a fresh valid timestamp+signature for the second HTTP request.
      const ts2 = freshTimestamp();
      const sig2 = makeSlackSignature(ts2, body);
      const req2 = makeRawBodyRequest(body);
      await controller.ingress(TRIGGER_ID, req2, sig2, ts2);

      expect(runs.enqueue).toHaveBeenCalledTimes(1); // only the first ingress enqueued
      // One claim statement per delivery — the SELECT that used to precede it is
      // what created the TOCTOU window and is gone.
      expect(ds.query).toHaveBeenCalledTimes(2);
      for (const [sql] of ds.query.mock.calls as Array<[string]>) {
        expect(sql).toMatch(/^INSERT INTO slack_processed_events/);
        expect(sql).toMatch(/ON CONFLICT \("triggerId", "eventId"\) DO NOTHING RETURNING/);
      }
    });

    it('enqueues with correct sessionId, principalId, and ChatInbound seed for a valid app_mention', async () => {
      // Atomic-claim dedup (SVC-BUG-301): the claim INSERT returns a row, so this
      // delivery won and proceeds to enqueue.
      ds.query.mockResolvedValue([{ eventId: 'Ev_CHAT_001' }]);

      const ts = freshTimestamp();
      const body = makeChatPayload();
      const sig = makeSlackSignature(ts, body);

      triggersRead.findOne.mockResolvedValue(makeChatTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-chat-2' });

      const req = makeRawBodyRequest(body);
      await controller.ingress(TRIGGER_ID, req, sig, ts);

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const arg = runs.enqueue.mock.calls[0][0] as EnqueueRunInput & Record<string, unknown>;

      // sessionId: slack:<team>:<channel>:<ts>  (non-IM, no thread_ts)
      expect(arg['sessionId']).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
      // principalId: slack:<team>:<user>
      expect(arg['principalId']).toBe('slack:T_TEAM1:U_HUMAN');
      expect(arg.organizationId).toBe(ORG_ID);
      expect(arg.flowId).toBe(FLOW_ID);
      expect(arg.triggeredBy).toBe(RunTriggerENUM.WEBHOOK);

      // Inspect the seeded input data for the vertex.
      const inputs = arg.inputs as Record<string, { data: string }>;
      expect(inputs[VERTEX_ID]).toBeDefined();
      const data = JSON.parse(inputs[VERTEX_ID].data) as Record<string, unknown>;
      expect(data['text']).toBe('Hello bot!');
      const channelRef = data['channelRef'] as Record<string, unknown>;
      expect(channelRef['channel']).toBe('C_CHAN1');
      // sessionId + principalId echoed into the data payload.
      expect(data['sessionId']).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
      expect(data['principalId']).toBe('slack:T_TEAM1:U_HUMAN');
    });
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-301 — concurrent redelivery of the same event_id
  // -------------------------------------------------------------------------

  describe('SVC-BUG-301 — dedup is an atomic claim, not check-then-act', () => {
    /**
     * Stateful stand-in for `slack_processed_events` that enforces the real
     * PRIMARY KEY ("triggerId","eventId") semantics, so both a check-then-act
     * and an atomic-claim implementation can be driven through it:
     *   SELECT → the row, if claimed
     *   INSERT … ON CONFLICT DO NOTHING RETURNING → [] when already claimed
     *   DELETE → releases the claim
     */
    function makeProcessedEventsTable(): jest.Mock {
      const claimed = new Set<string>();
      return jest.fn((sql: string, params: unknown[]): Promise<unknown[]> => {
        const key = `${String(params[0])}|${String(params[1])}`;
        const statement = sql.trim().slice(0, 6).toUpperCase();
        if (statement.startsWith('SELECT')) return Promise.resolve(claimed.has(key) ? [{ '1': 1 }] : []);
        if (statement.startsWith('INSERT')) {
          if (claimed.has(key)) return Promise.resolve([]); // ON CONFLICT DO NOTHING → nothing returned
          claimed.add(key);
          return Promise.resolve([{ eventId: params[1] }]);
        }
        if (statement.startsWith('DELETE')) {
          claimed.delete(key);
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      });
    }

    /** An enqueue that parks until the test releases it — the race window. */
    function makeParkedEnqueue(): { resolve: () => void; started: Promise<void> } {
      let release!: () => void;
      let markStarted!: () => void;
      const parked = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (markStarted = r));
      runs.enqueue.mockImplementation(async () => {
        markStarted();
        await parked;
        return { flowRunId: 'run-1', status: 'QUEUED', enqueuedAt: new Date() };
      });
      return { resolve: () => release(), started };
    }

    function chatTriggerRow(): Trigger {
      return makeTriggerRow({ config: { sessionKeyStrategy: 'THREAD', eventTypes: ['app_mention', 'message'] } });
    }

    function chatBody(): string {
      return JSON.stringify({
        type: 'event_callback',
        team_id: 'T_TEAM1',
        event_id: 'Ev_RACE_001',
        authorizations: [{ user_id: 'U_BOT' }],
        event: { type: 'app_mention', user: 'U_HUMAN', channel: 'C_CHAN1', ts: '1717000000.123456', text: 'Hello bot!', channel_type: 'channel' },
      });
    }

    /** Signs + submits `body`; each delivery gets its own fresh timestamp. */
    function deliver(body: string): Promise<unknown> {
      const ts = freshTimestamp();
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
    }

    beforeEach(() => {
      ds.query = makeProcessedEventsTable();
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
    });

    it('chat branch: a Slack retry arriving WHILE the first delivery is still inside enqueue() does not double-enqueue', async () => {
      // Slack retries after 3s and on any non-2xx, re-sending the same event_id.
      // The old ordering (SELECT → enqueue → INSERT) let both deliveries observe
      // an empty table and both enqueue: two FlowRuns, two bot replies, double
      // LLM spend, and two harmlessly-colliding INSERTs afterwards.
      triggersRead.findOne.mockResolvedValue(chatTriggerRow());
      const parked = makeParkedEnqueue();
      const body = chatBody();

      const first = deliver(body);
      await parked.started; // the first delivery is now suspended INSIDE enqueue()

      // The retry runs entirely within that window.
      const second = await deliver(body);
      expect(second).toBeUndefined();

      // Negative control on the race itself: if the first delivery had already
      // finished, this would not be testing concurrency at all.
      let firstSettled = false;
      void first.then(() => (firstSettled = true));
      await Promise.resolve();
      expect(firstSettled).toBe(false);

      parked.resolve();
      await first;

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('event branch: the same concurrent redelivery does not double-enqueue', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      const parked = makeParkedEnqueue();
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T001',
        event_id: 'Ev_RACE_002',
        event: { type: 'message', user: 'U001', channel: 'C001', ts: '1234567890.000001', text: 'hello' },
      });

      const first = deliver(body);
      await parked.started;
      await deliver(body);
      parked.resolve();
      await first;

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('claims BEFORE enqueueing — the claim must already be held while enqueue is in flight', () => {
      // This is what makes the fix a fix rather than a narrower window: at the
      // moment enqueue() is entered, the (triggerId,eventId) row must exist.
      triggersRead.findOne.mockResolvedValue(chatTriggerRow());
      const parked = makeParkedEnqueue();
      const body = chatBody();

      const first = deliver(body);
      return parked.started.then(async () => {
        const statements = (ds.query.mock.calls as Array<[string, unknown[]]>).map(([sql]) => sql.trim().slice(0, 6).toUpperCase());
        expect(statements).toContain('INSERT');
        parked.resolve();
        await first;
      });
    });

    it('releases the claim when enqueue FAILS so Slack’s retry is re-attempted (svc-15-F1 preserved)', async () => {
      // The dual hazard (SVC-BUG-302): claiming before enqueue must not strand
      // the message when the enqueue throws (budget gate, flow disabled, Redis
      // blip). The claim is compensated, so the retry enqueues normally.
      triggersRead.findOne.mockResolvedValue(chatTriggerRow());
      const body = chatBody();

      runs.enqueue.mockRejectedValueOnce(new Error('budget gate closed'));
      await expect(deliver(body)).rejects.toThrow('budget gate closed');

      runs.enqueue.mockResolvedValueOnce({ flowRunId: 'run-2', status: 'QUEUED', enqueuedAt: new Date() });
      await deliver(body);

      expect(runs.enqueue).toHaveBeenCalledTimes(2);
    });

    it('event branch: releases the claim when enqueue FAILS', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T001',
        event_id: 'Ev_RACE_003',
        event: { type: 'message', user: 'U001', channel: 'C001', ts: '1234567890.000001', text: 'hello' },
      });

      runs.enqueue.mockRejectedValueOnce(new Error('transient'));
      await expect(deliver(body)).rejects.toThrow('transient');

      runs.enqueue.mockResolvedValueOnce({ flowRunId: 'run-3', status: 'QUEUED', enqueuedAt: new Date() });
      await deliver(body);

      expect(runs.enqueue).toHaveBeenCalledTimes(2);
    });

    it('a sequential redelivery after a SUCCESSFUL enqueue is still suppressed', async () => {
      triggersRead.findOne.mockResolvedValue(chatTriggerRow());
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-4', status: 'QUEUED', enqueuedAt: new Date() });
      const body = chatBody();

      await deliver(body);
      await deliver(body);

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('a different event_id on the same trigger is NOT suppressed', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-5', status: 'QUEUED', enqueuedAt: new Date() });
      const withId = (id: string): string =>
        JSON.stringify({
          type: 'event_callback',
          team_id: 'T001',
          event_id: id,
          event: { type: 'message', user: 'U001', channel: 'C001', ts: '1234567890.000001', text: 'hello' },
        });

      await deliver(withId('Ev_A'));
      await deliver(withId('Ev_B'));

      expect(runs.enqueue).toHaveBeenCalledTimes(2);
    });
  });
});
