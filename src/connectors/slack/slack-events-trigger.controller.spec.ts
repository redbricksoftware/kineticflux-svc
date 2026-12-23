import { createHmac } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { GoneException, InternalServerErrorException, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, RunTriggerENUM, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { SlackEventsTriggerController } from './slack-events-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { VendorWebhookDeliveries } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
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
  let triggersWrite: { update: jest.Mock };
  let secrets: { resolve: jest.Mock };
  let runs: { enqueue: jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
  let ds: { query: jest.Mock };

  beforeEach(async () => {
    triggersRead = { findOne: jest.fn() };
    triggersWrite = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    secrets = { resolve: jest.fn() };
    runs = { enqueue: jest.fn() as jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
    ds = { query: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SlackEventsTriggerController],
      providers: [
        {
          // Which version has the selected types, and the rows, are tested on a real database in webhookSync.e2e-spec.ts.
          provide: VendorWebhookDeliveries,
          useValue: {
            filterSettings: jest.fn((t: Trigger) => Promise.resolve(t.config)),
            accepted: jest.fn().mockResolvedValue(undefined),
            ignore: jest.fn().mockResolvedValue(undefined),
            refusedUnverified: jest.fn().mockResolvedValue(undefined),
            refused: jest.fn().mockResolvedValue(undefined),
            failed: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: getRepositoryToken(Trigger, 'read'),
          useValue: triggersRead,
        },
        {
          // Writer repo — separate double from the replica so a test can prove
          // WHICH connection the lastTriggeredAt stamp went through.
          provide: getRepositoryToken(Trigger),
          useValue: triggersWrite,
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
  // HIGH-1 fail-closed gate — secslackgate-1-1
  // -------------------------------------------------------------------------

  describe('awaiting a vendor-minted signing secret', () => {
    /**
     * A row in the state the gate exists for: classified VENDOR_MINTED, but no
     * operator has pasted Slack's Signing Secret yet.
     */
    function awaitingRow(configOverrides: Record<string, unknown> = {}, rowOverrides: Partial<Trigger> = {}): Trigger {
      return makeTriggerRow({
        config: {
          eventTypes: ['message', 'app_mention'],
          secretProvenance: 'VENDOR_MINTED',
          ...configOverrides,
        },
        ...rowOverrides,
      });
    }

    /**
     * Drives ONE delivery signed correctly under whatever `secrets.resolve`
     * returns, and reports what the handler threw.
     *
     * The signature validity is what makes these assertions non-vacuous. The
     * pre-gate code rejected an awaiting row only because a random platform-
     * minted secret cannot match Slack's HMAC — an accident, not a rule. Sign
     * the request under the secret the resolve WOULD hand back and that
     * accident disappears: the delivery verifies and enqueues unless an
     * explicit gate stops it first.
     */
    async function deliverCorrectlySignedAndCatch(): Promise<unknown> {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);
      try {
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), sig, ts);
        return null;
      } catch (err) {
        return err;
      }
    }

    it('rejects a VENDOR_MINTED row whose secret was never supplied, and says so in the log', async () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      triggersRead.findOne.mockResolvedValue(awaitingRow({}, { signingSecretRefId: null }));

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
      // The whole point of the explicit gate: operators get the same diagnostic
      // the generic ingress records, not a bare 401 they must guess at.
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('awaits a vendor-minted signing secret'), expect.anything());
      logError.mockRestore();
    });

    it('gates a STALE platform-minted ref BEFORE the Vault read', async () => {
      // The reclassification case. The row still carries the platform-minted
      // `signingSecretRefId` it was provisioned with, so the pre-gate code
      // reached resolve() and leaned on the HMAC to fail. Here resolve() would
      // hand back a secret this request IS signed under, so only an explicit
      // gate ahead of resolution can reject it.
      triggersRead.findOne.mockResolvedValue(awaitingRow({ signingSecretSupplied: false }));

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(secrets.resolve).not.toHaveBeenCalled();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('answers INDISTINGUISHABLY from an unknown trigger', async () => {
      // The gate must not become an enumeration oracle of its own: an operator
      // gets the log, an unauthenticated caller gets a byte-identical 401.
      triggersRead.findOne.mockResolvedValue(awaitingRow());
      const awaiting = (await deliverCorrectlySignedAndCatch()) as UnauthorizedException;

      triggersRead.findOne.mockResolvedValue(null);
      const unknown = (await deliverCorrectlySignedAndCatch()) as UnauthorizedException;

      expect(awaiting.getStatus()).toBe(unknown.getStatus());
      expect(awaiting.getResponse()).toEqual(unknown.getResponse());
    });

    it('lets a VENDOR_MINTED row through once the secret IS supplied (negative control)', async () => {
      triggersRead.findOne.mockResolvedValue(awaitingRow({ signingSecretSupplied: true }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-1' });
      ds.query.mockResolvedValue([]);

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeNull();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('leaves a platform-minted row alone (negative control)', async () => {
      // No `secretProvenance` at all — the shape every non-Slack vendor and
      // every generic webhook trigger carries. The gate must be inert for it.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-1' });
      ds.query.mockResolvedValue([]);

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeNull();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Secret resolution — roulette 1-3 (uniform 401) and 1-7 (untested guards)
  // -------------------------------------------------------------------------

  describe('signing-secret resolution', () => {
    /** Drives one signed delivery and returns whatever the handler threw. */
    async function deliverAndCatch(): Promise<unknown> {
      const ts = freshTimestamp();
      const body = messageEventBody();
      const sig = makeSlackSignature(ts, body);
      try {
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), sig, ts);
        return null;
      } catch (err) {
        return err;
      }
    }

    it('throws 401 — NOT 500 — when the trigger has no signingSecretRefId', async () => {
      // roulette 1-3: the 500 was thrown BEFORE signature verification, so it
      // told an unauthenticated caller "this triggerId exists".
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));

      const err = await deliverAndCatch();
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err).not.toBeInstanceOf(InternalServerErrorException);
      expect(runs.enqueue).not.toHaveBeenCalled();
      // The Vault read must not even be attempted.
      expect(secrets.resolve).not.toHaveBeenCalled();
    });

    it('answers a secret-less trigger INDISTINGUISHABLY from an unknown trigger', async () => {
      // The oracle closes only if the two responses are identical in status AND
      // body — a difference in either is still enumerable.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));
      const misconfigured = (await deliverAndCatch()) as UnauthorizedException;

      triggersRead.findOne.mockResolvedValue(null);
      const unknown = (await deliverAndCatch()) as UnauthorizedException;

      expect(misconfigured.getStatus()).toBe(unknown.getStatus());
      expect(misconfigured.getResponse()).toEqual(unknown.getResponse());
    });

    it('throws 401 when the resolved signing secret is EMPTY (XC-webhooks-ingress-F2)', async () => {
      // HMAC keyed on '' is publicly computable — anyone could forge a valid
      // signature — so this must reject BEFORE the HMAC is computed. Previously
      // untested (roulette 1-7).
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue('');

      const err = await deliverAndCatch();
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('rejects a signature FORGED with the empty key (the exact attack the guard blocks)', async () => {
      // Negative control that makes the test above non-vacuous: this request
      // carries a signature that IS correct under the resolved (empty) secret,
      // so only the emptiness guard can be what rejects it.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue('');

      const ts = freshTimestamp();
      const body = messageEventBody();
      const forged = makeSlackSignature(ts, body, ''); // HMAC keyed on ''

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), forged, ts)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws 500 when the Vault resolve REJECTS (transport fault, not a statement about the trigger)', async () => {
      // Previously untested (roulette 1-7). Distinct from the missing-ref case
      // above: a resolve failure is reachable identically for any triggerId.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockRejectedValue(new Error('vault unreachable'));

      const err = await deliverAndCatch();
      expect(err).toBeInstanceOf(InternalServerErrorException);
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
      // Atomic-claim dedup (SVC-BUG-301) + completion state (roulette 1-4):
      //   first ingress:  INSERT … ON CONFLICT DO NOTHING RETURNING → [row] (won)
      //                   → enqueue → UPDATE … SET "enqueuedAt" (confirm)
      //   second ingress: same INSERT → [] (conflict)
      //                   → UPDATE (takeover) → [] (claim is too young)
      //                   → SELECT "enqueuedAt" → confirmed → skip, no enqueue
      const claimed = { eventId: 'Ev_CHAT_001' };
      ds.query.mockImplementation((sql: string): Promise<unknown[]> => {
        const statement = sql.trim().slice(0, 6).toUpperCase();
        if (statement === 'INSERT') return Promise.resolve(ds.query.mock.calls.filter(([s]) => String(s).startsWith('INSERT')).length === 1 ? [claimed] : []);
        if (statement === 'SELECT') return Promise.resolve([{ enqueuedAt: new Date() }]);
        if (statement.startsWith('WITH')) return Promise.resolve([]); // takeover does not fire: the claim is young
        return Promise.resolve([[], 1]); // the confirm UPDATE, in TypeORM's real [rows, rowCount] shape
      });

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
      // The claim is still ONE statement per delivery — the SELECT that used to
      // PRECEDE it is what created the TOCTOU window and is still gone. (The
      // SELECT this delivery does make comes AFTER a lost claim, and reads the
      // completion state rather than deciding whether to claim.)
      const inserts = (ds.query.mock.calls as Array<[string]>).filter(([sql]) => sql.trim().startsWith('INSERT'));
      expect(inserts).toHaveLength(2);
      for (const [sql] of inserts) {
        expect(sql).toMatch(/^INSERT INTO slack_processed_events/);
        expect(sql).toMatch(/ON CONFLICT \("triggerId", "eventId"\) DO NOTHING RETURNING/);
      }
      // …and no statement decides ownership before the INSERT.
      expect((ds.query.mock.calls as Array<[string]>)[0][0].trim()).toMatch(/^INSERT/);
    });

    it('claims an event that names no message by its event_id (svc-1008-07)', async () => {
      ds.query.mockResolvedValue([{ eventId: 'Ev_CHAT_001' }]);
      const ts = freshTimestamp();
      const body = makeChatPayload({ event: { type: 'message', user: 'U_HUMAN', channel: 'C_CHAN1', text: 'no ts', channel_type: 'channel' } });
      triggersRead.findOne.mockResolvedValue(makeChatTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-chat-3' });
      await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
      const [sql, params] = ds.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toMatch(/^INSERT INTO slack_processed_events/);
      expect(params).toEqual(expect.arrayContaining([TRIGGER_ID, 'Ev_CHAT_001']));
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
  // Chat branch honours the configured event-type filter — roulette 1-1
  // -------------------------------------------------------------------------

  describe('chat branch — event-type filter', () => {
    function chatRow(eventTypes: string[]): Trigger {
      return makeTriggerRow({ config: { sessionKeyStrategy: 'THREAD', eventTypes } });
    }

    function chatBodyOfType(type: string): string {
      return JSON.stringify({
        type: 'event_callback',
        team_id: 'T_TEAM1',
        event_id: `Ev_FILTER_${type}`,
        authorizations: [{ user_id: 'U_BOT' }],
        event: { type, user: 'U_HUMAN', channel: 'C_CHAN1', ts: '1717000000.123456', text: 'Hello bot!', channel_type: 'channel' },
      });
    }

    function deliver(body: string): Promise<unknown> {
      const ts = freshTimestamp();
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
    }

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-chat-filter' });
      ds.query.mockResolvedValue([{ eventId: 'claimed' }]);
    });

    it('drops a plain message on an app_mention-only chat trigger (no run, no LLM spend)', async () => {
      // The defect: shouldDropSlackEvent hardcodes acceptance of BOTH message
      // and app_mention, and the chat branch returned before any config filter,
      // so this bot answered — and paid for — every message in the channel.
      triggersRead.findOne.mockResolvedValue(chatRow(['app_mention']));

      await expect(deliver(chatBodyOfType('message'))).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
      // Dropped BEFORE the dedup claim — a filtered event must not consume one.
      expect(ds.query).not.toHaveBeenCalled();
    });

    it('still fires for the event type it IS subscribed to', async () => {
      triggersRead.findOne.mockResolvedValue(chatRow(['app_mention']));

      await deliver(chatBodyOfType('app_mention'));
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('answers a mention once, though Slack sends it as a message and as an app_mention (svc-042-02)', async () => {
      triggersRead.findOne.mockResolvedValue(chatRow(['app_mention', 'message']));
      const claims = new Set<string>();
      ds.query.mockImplementation((sql: string, [, key]: [string, string]) => {
        if (sql.startsWith('SELECT')) return Promise.resolve([{ enqueuedAt: new Date() }]);
        if (!sql.startsWith('INSERT') || claims.has(key)) return Promise.resolve([]);
        claims.add(key);
        return Promise.resolve([{ eventId: key }]);
      });

      await deliver(chatBodyOfType('message'));
      await deliver(chatBodyOfType('app_mention'));
      expect(runs.enqueue).toHaveBeenCalledTimes(1);

      await deliver(chatBodyOfType('message').replace('1717000000.123456', '1717000000.123457'));
      await deliver(chatBodyOfType('message').replace('C_CHAN1', 'C_CHAN2'));
      expect(runs.enqueue).toHaveBeenCalledTimes(3);
    });

    it.each(['message', 'app_mention'])('the DEFAULT config (app_mention + message) fires for %s', async (type) => {
      triggersRead.findOne.mockResolvedValue(chatRow(['app_mention', 'message']));
      await deliver(chatBodyOfType(type));
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('an EMPTY eventTypes array is accept-all, not a filter nothing matches', async () => {
      triggersRead.findOne.mockResolvedValue(chatRow([]));

      await deliver(chatBodyOfType('message'));
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Chat branch honours sessionKeyStrategy — roulette 1-2
  // -------------------------------------------------------------------------

  describe('chat branch — sessionKeyStrategy', () => {
    function chatRow(sessionKeyStrategy: string): Trigger {
      return makeTriggerRow({ config: { sessionKeyStrategy, eventTypes: ['app_mention', 'message'] } });
    }

    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T_TEAM1',
      event_id: 'Ev_STRATEGY_001',
      authorizations: [{ user_id: 'U_BOT' }],
      event: { type: 'app_mention', user: 'U_HUMAN', channel: 'C_CHAN1', ts: '1717000000.123456', text: 'Hello bot!', channel_type: 'channel' },
    });

    async function deliverAndReadSession(strategy: string): Promise<{ sessionId: unknown; seeded: Record<string, unknown> }> {
      triggersRead.findOne.mockResolvedValue(chatRow(strategy));
      const ts = freshTimestamp();
      await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
      const arg = runs.enqueue.mock.calls[0][0] as EnqueueRunInput & Record<string, unknown>;
      const inputs = arg.inputs as Record<string, { data: string }>;
      return { sessionId: arg['sessionId'], seeded: JSON.parse(inputs[VERTEX_ID].data) as Record<string, unknown> };
    }

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-strategy' });
      ds.query.mockResolvedValue([{ eventId: 'Ev_STRATEGY_001' }]);
    });

    it('THREAD keys the session by thread root (unchanged)', async () => {
      const { sessionId, seeded } = await deliverAndReadSession('THREAD');
      expect(sessionId).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
      expect(seeded['sessionId']).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
    });

    it('CHANNEL keys the session by channel', async () => {
      const { sessionId, seeded } = await deliverAndReadSession('CHANNEL');
      expect(sessionId).toBe('slack:T_TEAM1:channel:C_CHAN1');
      // The seeded ChatInbound must agree with the enqueue's own sessionId.
      expect(seeded['sessionId']).toBe('slack:T_TEAM1:channel:C_CHAN1');
    });

    it('USER keys the session by user', async () => {
      const { sessionId, seeded } = await deliverAndReadSession('USER');
      expect(sessionId).toBe('slack:T_TEAM1:user:U_HUMAN');
      expect(seeded['sessionId']).toBe('slack:T_TEAM1:user:U_HUMAN');
    });

    it('CUSTOM cannot be evaluated at ingress: logs an ERROR naming it and falls back to THREAD', async () => {
      // CUSTOM meant "supplied by the flow author via a preceding component" —
      // a trigger HAS no preceding component, and no config field carries a key.
      // It has since been removed from the vocabulary in every repo (runner
      // slack_chat_trigger v2, shared-dto v0.0.301), and all three write paths
      // now reject or drop it, so only a legacy or hand-written row can still
      // hold it. A silent THREAD fallback would leave the operator believing a
      // setting was honoured, so it still fails loudly.
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const { sessionId } = await deliverAndReadSession('CUSTOM');

      expect(sessionId).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('sessionKeyStrategy=CUSTOM'), expect.anything());
      logError.mockRestore();
    });

    it('an unrecognised strategy is reported the same way', async () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const { sessionId } = await deliverAndReadSession('PER_MOON_PHASE');

      expect(sessionId).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('sessionKeyStrategy=PER_MOON_PHASE'), expect.anything());
      logError.mockRestore();
    });

    it('a SUPPORTED strategy logs no error (negative control)', async () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await deliverAndReadSession('CHANNEL');

      expect(logError).not.toHaveBeenCalled();
      logError.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // Which branch a row takes — 2026-08-12-slackchatprov-1-1
  // -------------------------------------------------------------------------
  //
  // `componentId` is written by TriggerSyncService from the vertex's own
  // manifest and is whitelisted away from every client-facing DTO, so it is the
  // only field here a request cannot influence. The presence of
  // `sessionKeyStrategy` stays a fallback for rows that predate trigger tagging.

  describe('chat-vs-event branch selection', () => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T_TEAM1',
      event_id: 'Ev_BRANCH_001',
      authorizations: [{ user_id: 'U_BOT' }],
      event: { type: 'app_mention', user: 'U_HUMAN', channel: 'C_CHAN1', ts: '1717000000.123456', text: 'Hello bot!', channel_type: 'channel' },
    });

    /** A chat run is the one carrying a sessionId + a ChatInbound-shaped seed. */
    async function deliverAndClassify(config: Record<string, unknown>): Promise<'chat' | 'event'> {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config }));
      const ts = freshTimestamp();
      await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
      const arg = runs.enqueue.mock.calls[0][0] as EnqueueRunInput & Record<string, unknown>;
      const seeded = JSON.parse((arg.inputs as Record<string, { data: string }>)[VERTEX_ID].data) as Record<string, unknown>;
      return arg['sessionId'] !== undefined && seeded['channelKind'] !== undefined ? 'chat' : 'event';
    }

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-branch' });
      ds.query.mockResolvedValue([{ eventId: 'Ev_BRANCH_001' }]);
    });

    // THE provisioning regression this change exists to close: a chat trigger
    // saved without an explicit strategy stores no `sessionKeyStrategy` at all
    // (absent means the schema default, THREAD). Under the old presence sniff
    // that row read as an EVENT trigger and its component was handed a payload
    // it cannot parse.
    it('routes a provisioned chat row with NO sessionKeyStrategy to the chat branch', async () => {
      expect(await deliverAndClassify({ componentId: 'slack.slack_chat_trigger', eventTypes: ['app_mention', 'message'] })).toBe('chat');
      const arg = runs.enqueue.mock.calls[0][0] as EnqueueRunInput & Record<string, unknown>;
      // …and defaults to THREAD, exactly as the runner's config schema declares.
      expect(arg['sessionId']).toBe('slack:T_TEAM1:C_CHAN1:1717000000.123456');
    });

    it('routes a provisioned chat row WITH an explicit strategy to the chat branch', async () => {
      expect(await deliverAndClassify({ componentId: 'slack.slack_chat_trigger', sessionKeyStrategy: 'CHANNEL', eventTypes: ['app_mention'] })).toBe('chat');
      const arg = runs.enqueue.mock.calls[0][0] as EnqueueRunInput & Record<string, unknown>;
      expect(arg['sessionId']).toBe('slack:T_TEAM1:channel:C_CHAN1');
    });

    it('routes a provisioned events row to the event branch', async () => {
      expect(await deliverAndClassify({ componentId: 'slack.slack_events_trigger', eventTypes: ['app_mention'] })).toBe('event');
    });

    // `sessionKeyStrategy` is a whitelisted DTO field, so a client holding
    // TRIGGER_EDIT can PATCH it onto any of their webhook triggers. On a tagged
    // row that must change nothing: componentId decides.
    it('a client-PATCHed sessionKeyStrategy does NOT reroute a tagged events row into the chat branch', async () => {
      expect(await deliverAndClassify({ componentId: 'slack.slack_events_trigger', sessionKeyStrategy: 'USER', eventTypes: ['app_mention'] })).toBe('event');
    });

    // Back-compat: rows written before trigger tagging carry no componentId and
    // are the only reason the presence sniff survives at all.
    it('still routes a LEGACY untagged row with sessionKeyStrategy to the chat branch', async () => {
      expect(await deliverAndClassify({ sessionKeyStrategy: 'THREAD', eventTypes: ['app_mention'] })).toBe('chat');
    });

    it('still routes a LEGACY untagged row without sessionKeyStrategy to the event branch', async () => {
      expect(await deliverAndClassify({ eventTypes: ['app_mention'] })).toBe('event');
    });

    // A hand-written jsonb row is the population the fallback serves, and it can
    // carry an explicit null where a provisioned row simply omits the key.
    it('treats an explicitly-null componentId as untagged, not as a non-chat tag', async () => {
      expect(await deliverAndClassify({ componentId: null, sessionKeyStrategy: 'USER', eventTypes: ['app_mention'] })).toBe('chat');
    });
  });

  // -------------------------------------------------------------------------
  // Non-object JSON bodies — roulette 1-6
  // -------------------------------------------------------------------------

  describe('valid JSON that is not an object', () => {
    function deliver(body: string, trigger: Trigger): Promise<unknown> {
      triggersRead.findOne.mockResolvedValue(trigger);
      const ts = freshTimestamp();
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
    }

    const chatTrigger = (): Trigger => makeTriggerRow({ config: { sessionKeyStrategy: 'THREAD', eventTypes: ['message'] } });

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      ds.query.mockResolvedValue([{ eventId: 'x' }]);
    });

    // 'null' is the case that actually threw: `p['authorizations']` (chat) and
    // `p['event_id']` (event branch) are bare reads on a null payload.
    it.each(['null', '42', '"a string"', 'true', '[]'])('answers 200 and drops a %s body instead of 500ing', async (body) => {
      await expect(deliver(body, chatTrigger())).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it.each(['null', '42', '[]'])('does the same on the EVENT branch for a %s body', async (body) => {
      await expect(deliver(body, makeTriggerRow({ config: { eventTypes: [] } }))).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('warns rather than silently swallowing', async () => {
      const logWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await deliver('null', chatTrigger());
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('non-object JSON body'));
      logWarn.mockRestore();
    });

    it('invalid JSON after a valid signature warns and answers 200 (roulette 1-7)', async () => {
      // Previously untested. Signature is computed over the malformed body, so
      // this reaches the parse — it is not rejected earlier.
      const logWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await expect(deliver('{not json', chatTrigger())).resolves.toBeUndefined();

      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('invalid JSON body'));
      expect(runs.enqueue).not.toHaveBeenCalled();
      logWarn.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // lastTriggeredAt stamp — roulette 1-5
  // -------------------------------------------------------------------------

  describe('lastTriggeredAt', () => {
    function deliver(body: string): Promise<unknown> {
      const ts = freshTimestamp();
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
    }

    const chatBody = JSON.stringify({
      type: 'event_callback',
      team_id: 'T_TEAM1',
      event_id: 'Ev_STAMP_001',
      authorizations: [{ user_id: 'U_BOT' }],
      event: { type: 'app_mention', user: 'U_HUMAN', channel: 'C_CHAN1', ts: '1717000000.123456', text: 'hi', channel_type: 'channel' },
    });

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-stamp' });
      ds.query.mockResolvedValue([{ eventId: 'Ev_STAMP_001' }]);
    });

    it('stamps on the WRITER repo, org-scoped, after an accepted event delivery', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());

      await deliver(messageEventBody());

      expect(triggersWrite.update).toHaveBeenCalledTimes(1);
      const [criteria, patch] = triggersWrite.update.mock.calls[0] as [Record<string, unknown>, { lastTriggeredAt: unknown }];
      expect(criteria).toEqual({ triggerId: TRIGGER_ID, organizationId: ORG_ID });
      expect(patch.lastTriggeredAt).toBeInstanceOf(Date);
    });

    it('stamps on the chat branch too', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { sessionKeyStrategy: 'THREAD', eventTypes: ['app_mention'] } }));

      await deliver(chatBody);

      expect(triggersWrite.update).toHaveBeenCalledTimes(1);
    });

    it('does NOT stamp a delivery that was filtered out (nothing fired)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: ['reaction_added'] } }));

      await deliver(messageEventBody());

      expect(runs.enqueue).not.toHaveBeenCalled();
      expect(triggersWrite.update).not.toHaveBeenCalled();
    });

    it('does NOT stamp when the enqueue fails', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      runs.enqueue.mockRejectedValueOnce(new Error('budget gate closed'));

      await expect(deliver(messageEventBody())).rejects.toThrow('budget gate closed');
      expect(triggersWrite.update).not.toHaveBeenCalled();
    });

    it('a failed stamp does NOT fail the delivery (the run already exists)', async () => {
      // Failing here would tell Slack the delivery failed and provoke a retry
      // for a run that exists. Cost of swallowing: a stale editor timestamp.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      triggersWrite.update.mockRejectedValueOnce(new Error('deadlock detected'));
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(deliver(messageEventBody())).resolves.toBeUndefined();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('lastTriggeredAt'), expect.anything());
      logError.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-301 — concurrent redelivery of the same event_id
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // slack-2 — the events branch fires only on real event_callback envelopes
  // -------------------------------------------------------------------------
  describe('non-event_callback envelopes on the events branch (slack-2)', () => {
    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
    });

    it('answers 200 and does NOT enqueue for a signed app_rate_limited envelope', async () => {
      // A signed app_rate_limited envelope carries no `event` and no `event_id`
      // (so no dedup), and under the default accept-all filter used to start a
      // spurious run. It must be dropped with a 200 instead.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: [] } }));
      const body = JSON.stringify({ type: 'app_rate_limited', team_id: 'T001', minute_rate_limited: 1518467820 });
      const ts = freshTimestamp();

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts)).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('answers 200 and does NOT enqueue for any other signed non-event_callback envelope', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: [] } }));
      const body = JSON.stringify({ type: 'some_future_envelope', team_id: 'T001' });
      const ts = freshTimestamp();

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts)).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('a real event_callback still enqueues (the guard does not over-reject)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventTypes: [] } }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-ec', status: 'QUEUED', enqueuedAt: new Date() });
      const body = messageEventBody();
      const ts = freshTimestamp();

      await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts);
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // slack-4 — the Slack-trigger discriminator identifies Slack up front
  // -------------------------------------------------------------------------
  describe('Slack-trigger discriminator (slack-4)', () => {
    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
    });

    it('rejects an ADP-shaped array-config trigger (eventTypes:[] but vendor!=slack) as not-a-Slack-trigger (401), before resolving any secret', async () => {
      // buildConnectorWebhookExtraConfig writes eventTypes:[] for EVERY connector
      // webhook trigger, so the old Array.isArray(eventTypes) gate let an ADP row
      // through to be rejected only later at HMAC. The vendor discriminator now
      // identifies it as not-a-Slack-trigger up front — a uniform 401 at the gate.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { vendor: 'adp', eventTypes: [] } }));
      const body = messageEventBody();
      const ts = freshTimestamp();

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
      // Rejected at the gate, BEFORE the signing-secret resolve — so this is the
      // discriminator, not an incidental HMAC mismatch.
      expect(secrets.resolve).not.toHaveBeenCalled();
    });

    it('accepts a real Slack trigger identified by vendor==="slack"', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { vendor: 'slack', eventTypes: [] } }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-v', status: 'QUEUED', enqueuedAt: new Date() });
      const body = messageEventBody();
      const ts = freshTimestamp();

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('accepts a real Slack trigger identified by the Slack componentId', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'slack.slack_events_trigger', eventTypes: [] } }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-c', status: 'QUEUED', enqueuedAt: new Date() });
      const body = messageEventBody();
      const ts = freshTimestamp();

      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSlackSignature(ts, body), ts)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  describe('SVC-BUG-301 — dedup is an atomic claim, not check-then-act', () => {
    /**
     * Stateful stand-in for `slack_processed_events` that enforces the real
     * PRIMARY KEY ("triggerId","eventId") semantics AND the `enqueuedAt`
     * completion state, so both a check-then-act and an atomic-claim
     * implementation can be driven through it:
     *   INSERT … ON CONFLICT DO NOTHING RETURNING → [] when already claimed
     *   UPDATE … SET "enqueuedAt" = now()         → confirms the claim
     *   UPDATE … SET "processedAt" = now() WHERE "enqueuedAt" IS NULL AND
     *          "processedAt" < now() - interval   → takes an ABANDONED claim over
     *   SELECT "enqueuedAt"                       → the claim's completion state
     *   DELETE → releases the claim
     *
     * The takeover predicate is evaluated against the row's real age, so a test
     * only sees a takeover if it has actually aged the row via `age()`.
     */
    function makeProcessedEventsTable(): jest.Mock & { age: (eventId: string, ms: number) => void; rows: Map<string, { processedAt: number; enqueuedAt: number | null }> } {
      const rows = new Map<string, { processedAt: number; enqueuedAt: number | null }>();
      // Mirrors CLAIM_TAKEOVER_AFTER ('2 minutes') in the controller.
      const TAKEOVER_MS = 2 * 60 * 1000;
      const fn = jest.fn((sql: string, params: unknown[]): Promise<unknown[]> => {
        const key = `${String(params[0])}|${String(params[1])}`;
        const statement = sql.trim().slice(0, 6).toUpperCase();
        const row = rows.get(key);
        if (statement.startsWith('SELECT')) return Promise.resolve(row ? [{ enqueuedAt: row.enqueuedAt === null ? null : new Date(row.enqueuedAt) }] : []);
        if (statement.startsWith('INSERT')) {
          if (row) return Promise.resolve([]); // ON CONFLICT DO NOTHING → nothing returned
          rows.set(key, { processedAt: Date.now(), enqueuedAt: null });
          return Promise.resolve([{ eventId: params[1] }]);
        }
        // The takeover is a `WITH taken AS (UPDATE …) SELECT` — its outer
        // command is a SELECT, which is why this fake can return plain rows for
        // it. A bare UPDATE … RETURNING would come back as [rows, rowCount]
        // from TypeORM; see the CTE note in claimSlackEvent.
        if (statement.startsWith('WITH')) {
          if (!row) return Promise.resolve([]);
          // Takeover: only an unconfirmed claim older than the window.
          if (row.enqueuedAt === null && Date.now() - row.processedAt >= TAKEOVER_MS) {
            row.processedAt = Date.now();
            return Promise.resolve([{ eventId: params[1] }]);
          }
          return Promise.resolve([]);
        }
        if (statement.startsWith('UPDATE')) {
          if (row && sql.includes('SET "enqueuedAt"')) row.enqueuedAt = Date.now();
          // TypeORM's real shape for a bare UPDATE, so a future reader cannot
          // mistake `.length` for a row count here either.
          return Promise.resolve([[], row ? 1 : 0]);
        }
        if (statement.startsWith('DELETE')) {
          rows.delete(key);
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }) as jest.Mock & { age: (eventId: string, ms: number) => void; rows: Map<string, { processedAt: number; enqueuedAt: number | null }> };
      fn.rows = rows;
      fn.age = (eventId: string, ms: number): void => {
        const row = rows.get(`${TRIGGER_ID}|${eventId}`);
        if (row) row.processedAt -= ms;
      };
      return fn;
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

    /** The message of chatBody(): its claim is on the message, not on the event_id. */
    const CHAT_CLAIM = 'message:T_TEAM1:C_CHAN1:1717000000.123456';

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

    /** The stateful table backing `ds.query` for this describe. */
    let table: ReturnType<typeof makeProcessedEventsTable>;

    beforeEach(() => {
      table = makeProcessedEventsTable();
      ds.query = table;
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

      // The retry runs entirely within that window. It is answered 503, not 200
      // (roulette 1-4): the claim's owner has not confirmed an enqueue, so its
      // outcome is unknown and Slack must be asked to come back.
      await expect(deliver(body)).rejects.toBeInstanceOf(ServiceUnavailableException);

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
      await expect(deliver(body)).rejects.toBeInstanceOf(ServiceUnavailableException);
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

    // -----------------------------------------------------------------------
    // roulette 1-4 — a claim that is merely HELD is not a delivered message
    // -----------------------------------------------------------------------

    describe('the claim carries completion state, not just possession', () => {
      it('closes the loss window: the retry is told to come back, so the failed enqueue still gets re-delivered', async () => {
        // The whole sequence the residual described:
        //   #1 claims → parks inside enqueue()
        //   #2 (Slack's retry) loses the claim   ← used to answer 200 here
        //   #1's enqueue throws → releases the claim, 500s to nobody
        // Old behaviour: Slack already accepted #2's 200 → no run, no retry,
        // message lost forever. Now #2 gets a 503, so Slack comes back and the
        // released claim is available to it.
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        const body = chatBody();

        let failFirst!: (err: Error) => void;
        const parked = new Promise<never>((_, reject) => (failFirst = reject));
        let markStarted!: () => void;
        const started = new Promise<void>((r) => (markStarted = r));
        runs.enqueue.mockImplementationOnce(async () => {
          markStarted();
          return await parked;
        });

        const first = deliver(body);
        await started;

        // The retry lands inside the window and is asked to come back.
        await expect(deliver(body)).rejects.toBeInstanceOf(ServiceUnavailableException);

        failFirst(new Error('budget gate closed'));
        await expect(first).rejects.toThrow('budget gate closed');

        // Slack's next attempt now succeeds — nothing was silently swallowed.
        runs.enqueue.mockResolvedValueOnce({ flowRunId: 'run-recovered', status: 'QUEUED', enqueuedAt: new Date() });
        await expect(deliver(body)).resolves.toBeUndefined();
        expect(runs.enqueue).toHaveBeenCalledTimes(2);
      });

      it('a retry after a CONFIRMED enqueue is answered 200, not 503', async () => {
        // Negative control for the test above: 503 must be reserved for claims
        // whose outcome is genuinely unknown, or every retry of a delivered
        // event would be answered with an error.
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        runs.enqueue.mockResolvedValue({ flowRunId: 'run-6', status: 'QUEUED', enqueuedAt: new Date() });
        const body = chatBody();

        await deliver(body);
        await expect(deliver(body)).resolves.toBeUndefined();
        expect(runs.enqueue).toHaveBeenCalledTimes(1);
      });

      it('confirms the claim only AFTER the enqueue returns', async () => {
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        const parked = makeParkedEnqueue();
        const body = chatBody();

        const first = deliver(body);
        await parked.started;

        const key = `${TRIGGER_ID}|${CHAT_CLAIM}`;
        expect(table.rows.get(key)?.enqueuedAt).toBeNull();
        expect(table.rows.get(key)?.processedAt).toEqual(expect.any(Number));

        parked.resolve();
        await first;

        expect(table.rows.get(key)?.enqueuedAt).toEqual(expect.any(Number));
      });

      it('takes over a claim abandoned by a dead process, so the message is not lost to a crash', async () => {
        // A process that dies between claiming and confirming would otherwise
        // strand the delivery until the 2h retention prune.
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        const body = chatBody();

        // Simulate the crash: the claim exists, unconfirmed, and nobody is
        // coming back for it.
        runs.enqueue.mockImplementationOnce(() => new Promise(() => undefined));
        void deliver(body);
        await new Promise((r) => setImmediate(r));
        expect(table.rows.get(`${TRIGGER_ID}|${CHAT_CLAIM}`)?.enqueuedAt).toBeNull();

        // Inside the window the retry is still asked to come back…
        await expect(deliver(body)).rejects.toBeInstanceOf(ServiceUnavailableException);

        // …and past it, the retry takes the claim over and runs.
        table.age(CHAT_CLAIM, 3 * 60 * 1000);
        runs.enqueue.mockResolvedValueOnce({ flowRunId: 'run-takeover', status: 'QUEUED', enqueuedAt: new Date() });
        await expect(deliver(body)).resolves.toBeUndefined();
        expect(runs.enqueue).toHaveBeenCalledTimes(2);
      });

      it('two simultaneous retries cannot BOTH take over an abandoned claim', async () => {
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        const body = chatBody();

        runs.enqueue.mockImplementationOnce(() => new Promise(() => undefined));
        void deliver(body);
        await new Promise((r) => setImmediate(r));
        table.age(CHAT_CLAIM, 3 * 60 * 1000);

        runs.enqueue.mockResolvedValue({ flowRunId: 'run-7', status: 'QUEUED', enqueuedAt: new Date() });
        const outcomes = await Promise.allSettled([deliver(body), deliver(body)]);

        expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
        expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(1);
        // One takeover → exactly one additional enqueue (the parked first
        // delivery never got past its own).
        expect(runs.enqueue).toHaveBeenCalledTimes(2);
      });
    });

    // -----------------------------------------------------------------------
    // slack-1 — a POST-commit enqueue failure must NOT release the claim
    // -----------------------------------------------------------------------
    describe('post-commit enqueue failure confirms rather than releases the claim (slack-1)', () => {
      // The failure mode this closes: RunsEnqueueService.enqueue commits the
      // FlowRun row, THEN calls queue.add post-commit; a Redis blip there rethrows
      // as PostCommitEnqueueError with the run already durably committed. Releasing
      // the claim + 5xx-ing (the correct move for a PRE-commit throw — see the
      // "releases the claim when enqueue FAILS" tests above) then let Slack's retry
      // re-claim and create a SECOND run, while the boot reconciler independently
      // re-enqueued the first — the exact duplicate the claim machinery prevents.
      // Non-vacuous: reverting the catch to always release+rethrow makes deliver()
      // reject instead of resolving, so the resolves.toBeUndefined() assertions go
      // red. Contrast the pre-commit tests above (retry re-enqueues → 2 calls).
      it('chat branch: a Slack RETRY after a post-commit failure does NOT create a second run', async () => {
        triggersRead.findOne.mockResolvedValue(chatTriggerRow());
        const body = chatBody();

        runs.enqueue.mockRejectedValueOnce(new PostCommitEnqueueError('run-committed', new Error('redis down')));
        // Run is durably committed → the delivery is answered 200 (not 5xx).
        await expect(deliver(body)).resolves.toBeUndefined();

        // The claim was CONFIRMED, not released: the row survives with enqueuedAt set.
        const claim = table.rows.get(`${TRIGGER_ID}|${CHAT_CLAIM}`);
        expect(claim).toBeDefined();
        expect(claim?.enqueuedAt).toEqual(expect.any(Number));

        // Slack's retry now dedups to a genuine duplicate (200) and does NOT call
        // enqueue again — enqueue was invoked exactly once across both deliveries.
        await expect(deliver(body)).resolves.toBeUndefined();
        expect(runs.enqueue).toHaveBeenCalledTimes(1);
      });

      it('event branch: a Slack RETRY after a post-commit failure does NOT create a second run', async () => {
        triggersRead.findOne.mockResolvedValue(makeTriggerRow());
        const body = JSON.stringify({
          type: 'event_callback',
          team_id: 'T001',
          event_id: 'Ev_PC_001',
          event: { type: 'message', user: 'U001', channel: 'C001', ts: '1234567890.000001', text: 'hello' },
        });

        runs.enqueue.mockRejectedValueOnce(new PostCommitEnqueueError('run-committed', new Error('redis down')));
        await expect(deliver(body)).resolves.toBeUndefined();

        const claim = table.rows.get(`${TRIGGER_ID}|Ev_PC_001`);
        expect(claim).toBeDefined();
        expect(claim?.enqueuedAt).toEqual(expect.any(Number));

        await expect(deliver(body)).resolves.toBeUndefined();
        expect(runs.enqueue).toHaveBeenCalledTimes(1);
      });
    });
  });
});
