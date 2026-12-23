import { createHmac } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GoneException, HttpStatus, Logger, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, RunTriggerENUM, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TriggerMessageIngest } from '../../triggers/services/triggerMessageIngest.service.js';
import { RunAlreadyExistsError } from '../../runs/exceptions/runAlreadyExists.exception.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { VendorWebhookDeliveries } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SIGNING_SECRET = 'test-signing-secret-32-bytes-abc';
const ORG_ID = 'org-uuid-0000-0000-0000-000000000001';
const TRIGGER_ID = 'trig-uuid-0000-0000-0000-000000000001';
const FLOW_ID = 'flow-uuid-0000-0000-0000-000000000001';
const VERTEX_ID = 'vertex-zendesk-1';
const SECRET_REF_ID = 'sref-uuid-0000-0000-0000-000000000001';

const NOW_ISO = '2026-05-22T12:00:00.000Z';

function makeSignature(timestamp: string, body: string, secret = SIGNING_SECRET): string {
  // Zendesk signing string: timestamp + rawBody (direct concatenation, no separator).
  // Reference: https://developer.zendesk.com/documentation/webhooks/verifying/
  return createHmac('sha256', secret).update(`${timestamp}${body}`).digest('base64');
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
      // What TriggerSyncService actually provisions: the componentId tag is the
      // route discriminator; `eventTypes` is the OPTIONAL author-authored
      // filter (empty array = accept-all).
      componentId: 'zendesk.zendesk_events_trigger',
      eventTypes: ['ticket.created'],
      secretProvenance: 'VENDOR_MINTED',
      signingSecretSupplied: true,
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

/** The documented delivery: developer.zendesk.com/api-reference/webhooks/event-types/ticket-events/ */
function ticketEventBody(type = 'ticket.created', ticketId = 42): string {
  return JSON.stringify({
    account_id: 12514403,
    detail: { created_at: NOW_ISO, id: String(ticketId), priority: 'LOW', status: 'OPEN', subject: 'Help', updated_at: NOW_ISO },
    event: {},
    id: 'cbe4028c-7239-495d-b020-f22348516046',
    subject: `zen:ticket:${ticketId}`,
    time: NOW_ISO,
    type: `zen:event-type:${type}`,
    zendesk_event_version: '2022-11-06',
  });
}

// ---------------------------------------------------------------------------
// Module setup
// ---------------------------------------------------------------------------

/** What is in Redis: the run id that is reserved for each delivery. */
const reserved = new Map<string, string>();

describe('ZendeskEventsTriggerController', () => {
  let controller: ZendeskEventsTriggerController;
  let triggersRead: { findOne: jest.Mock };
  let secrets: { resolve: jest.Mock };
  let runs: { enqueue: jest.Mock<Promise<unknown>, [EnqueueRunInput]>; runExists: jest.Mock };

  beforeEach(async () => {
    triggersRead = { findOne: jest.fn() };
    secrets = { resolve: jest.fn() };
    runs = { enqueue: jest.fn() as jest.Mock<Promise<unknown>, [EnqueueRunInput]>, runExists: jest.fn().mockResolvedValue(false) };

    reserved.clear();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ZendeskEventsTriggerController],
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
          provide: SecretRefService,
          useValue: secrets,
        },
        {
          provide: RunsEnqueueService,
          useValue: runs,
        },
        // WebhookRateLimitGuard is now a class-level guard on this controller
        // (XC-webhooks-ingress-F4). Provide IB_REDIS_CLIENT so NestJS can
        // instantiate it; the guard itself is not under test here so the mock
        // redis always returns a safe "allow" result.
        WebhookRateLimitGuard,
        TriggerMessageIngest,
        {
          provide: IB_REDIS_CLIENT,
          useValue: {
            eval: jest.fn().mockResolvedValue(1),
            set: jest.fn((key: string, value: string) => Promise.resolve(reserved.has(key) ? null : reserved.set(key, value) && 'OK')),
            getex: jest.fn((key: string) => Promise.resolve(reserved.get(key) ?? null)),
          },
        },
      ],
    }).compile();

    controller = module.get(ZendeskEventsTriggerController);
  });

  // -------------------------------------------------------------------------
  // Happy path
  // -------------------------------------------------------------------------

  describe('valid delivery — matching event type', () => {
    it.each([
      ['accepts a delivery whose run was committed but not queued — a redelivery would run it twice', new PostCommitEnqueueError('run-002', new Error('redis down')), undefined],
      ['fails a delivery that created no run, so Zendesk redelivers it', new Error('db down'), 'db down'],
    ])('%s', async (_name, error, rejection) => {
      const body = ticketEventBody();
      const timestamp = new Date().toISOString();
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockRejectedValue(error);

      const outcome = await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSignature(timestamp, body), timestamp).catch((e: Error) => e.message);

      expect(outcome).toBe(rejection);
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    describe('the same delivery again', () => {
      let created: Set<string>;
      const deliver = (body: string, timestamp = new Date().toISOString()) => controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSignature(timestamp, body), timestamp);

      beforeEach(() => {
        triggersRead.findOne.mockResolvedValue(makeTriggerRow());
        secrets.resolve.mockResolvedValue(SIGNING_SECRET);
        // RunsEnqueueService: the run id decides, in Postgres, whether the run exists.
        created = new Set();
        runs.runExists.mockImplementation((_org: string, id: string) => Promise.resolve(created.has(id)));
        runs.enqueue.mockImplementation(({ flowRunId }) => {
          if (created.has(flowRunId!)) return Promise.reject(new RunAlreadyExistsError(flowRunId!));
          created.add(flowRunId!);
          return Promise.resolve({});
        });
      });

      it('starts one run for a retry with a new timestamp', async () => {
        const body = ticketEventBody();
        await deliver(body);
        await deliver(body, new Date(Date.now() + 5_000).toISOString());
        expect(created.size).toBe(1);
      });

      it('starts one run for a replay of a body without an id', async () => {
        const { id: _id, ...withoutId } = JSON.parse(ticketEventBody()) as Record<string, unknown>;
        const timestamp = new Date().toISOString();
        await deliver(JSON.stringify(withoutId), timestamp);
        await deliver(JSON.stringify(withoutId), timestamp);
        expect(created.size).toBe(1);
      });

      it.each([
        ['with an id that is not the id of an event', { id: '4711', type: 'ticket' }],
        ['with a type that is not text', { id: '4711', type: 7 }],
      ])('starts a run for every update of a ticket that a custom body describes, %s (svc-915-01)', async (_name, body) => {
        triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger' } }));
        for (const seconds of [0, 1, 2]) await deliver(JSON.stringify(body), new Date(Date.now() + seconds * 1_000).toISOString());
        expect(created.size).toBe(3);
      });

      it('starts one run when both arrive at once', async () => {
        await Promise.all([deliver(ticketEventBody()), deliver(ticketEventBody())]);
        expect(created.size).toBe(1);
      });

      it('starts the run when the server died before the first one had it (svc-915-05)', async () => {
        runs.enqueue.mockReturnValueOnce(new Promise(() => undefined));
        void deliver(ticketEventBody());
        await new Promise((resolve) => setImmediate(resolve));
        await deliver(ticketEventBody());
        expect(created.size).toBe(1);
      });

      it('starts a run for the redelivery when the first one failed', async () => {
        runs.enqueue.mockRejectedValueOnce(new Error('db down'));
        await expect(deliver(ticketEventBody())).rejects.toThrow('db down');
        await deliver(ticketEventBody());
        expect(created.size).toBe(1);
      });
    });

    it('returns 204 and enqueues the delivery once', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const body = ticketEventBody();
      const timestamp = NOW_ISO;
      const signature = makeSignature(timestamp, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({
        flowRunId: 'run-001',
        status: 'QUEUED',
        enqueuedAt: new Date(),
      });

      const req = makeRawBodyRequest(body);
      // Controller returns void; 204 is set by @HttpCode.
      await expect(controller.ingress(TRIGGER_ID, req, signature, timestamp)).resolves.toBeUndefined();

      jest.useRealTimers();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const call = runs.enqueue.mock.calls[0][0];
      expect(call.triggerId).toBe(TRIGGER_ID);
      expect(call.organizationId).toBe(ORG_ID);
      expect(call.flowId).toBe(FLOW_ID);
      expect(call.triggeredBy).toBe(RunTriggerENUM.WEBHOOK);

      // The vertex gets the delivery as Zendesk sent it; the runner normalizes.
      const inputs = call.inputs as Record<string, { data: string }>;
      expect(inputs[VERTEX_ID].data).toBe(body);
    });
  });

  // -------------------------------------------------------------------------
  // Missing headers
  // -------------------------------------------------------------------------

  describe('missing auth headers', () => {
    it('throws UnauthorizedException when signature header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, '', NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when timestamp header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, 'somesig', '')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Unknown trigger
  // -------------------------------------------------------------------------

  describe('unknown trigger', () => {
    // R-0.3: unknown/non-matching triggers return a uniform 401 (not 404) so an
    // unauthenticated caller cannot enumerate which triggerIds exist.
    it('throws UnauthorizedException when trigger row does not exist', async () => {
      triggersRead.findOne.mockResolvedValue(null);

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when trigger config carries no componentId (legacy/untagged row)', async () => {
      // Pre-`8b2f5486` rows are untagged. They must fail CLOSED rather than be
      // verified under Zendesk's scheme on another vendor's secret; a single
      // flow save heals the tag.
      // The clock MUST be fresh and the secret MUST resolve, so the
      // discriminator is the only thing left that can reject. Without both the
      // test passes on the stale-timestamp or empty-secret 401 instead — a
      // vacuous assert.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventType: 'ticket.created' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });

    it("throws UnauthorizedException for ANOTHER vendor's trigger row (no cross-vendor route confusion)", async () => {
      // The signature below is VALID for this row's secret, so only the
      // discriminator can reject it.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'stripe.stripe_events_trigger', eventType: 'ticket.created' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // Absent event-type filter = accept-all (ruling 2026-08-06)
  // -------------------------------------------------------------------------

  describe('absent event-type filter accepts every verified event', () => {
    // An unfiltered trigger is the shape EVERY real Zendesk trigger has until
    // the author narrows it. Before the ruling these deliveries 401'd, which
    // made the trigger silently never fire.
    it('enqueues a ticket.created delivery when config carries no filter', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-101', status: 'QUEUED', enqueuedAt: new Date() });

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
    });

    it('enqueues a DIFFERENT event type too — accept-all is not "defaults to ticket.created"', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-102', status: 'QUEUED', enqueuedAt: new Date() });

      const body = ticketEventBody('ticket.comment_added');
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const inputs = runs.enqueue.mock.calls[0][0].inputs as Record<string, { data: string }>;
      expect(inputs[VERTEX_ID].data).toBe(body);

      jest.useRealTimers();
    });

    it('an EMPTY eventTypes array is accept-all, not a filter nothing matches', async () => {
      // This is what every provisioned row carries by default, so getting it
      // wrong would reject 100% of deliveries — the original bug.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger', eventTypes: [] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-103', status: 'QUEUED', enqueuedAt: new Date() });

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
    });

    it('honors a LEGACY single eventType alongside an empty eventTypes array (web 6d12c010 shape)', async () => {
      // `{ eventTypes: [], eventType: 'ticket.created' }` is exactly what the
      // interim single-value UI produces. The author narrowed to ticket.created,
      // so a ticket.comment_added delivery must be accepted (204) WITHOUT enqueuing.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger', eventTypes: [], eventType: 'ticket.created' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = ticketEventBody('ticket.comment_added');
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });

    it('a LEGACY single eventType still fires on its own event type', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger', eventTypes: [], eventType: 'ticket.created' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-104', status: 'QUEUED', enqueuedAt: new Date() });

      const body = ticketEventBody();
      const signature = makeSignature(NOW_ISO, body);
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, signature, NOW_ISO)).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);

      jest.useRealTimers();
    });

    it('STILL rejects a bad signature when no event-type filter is set (accept-all is not accept-unsigned)', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = ticketEventBody();
      const badSignature = Buffer.from('not-the-right-digest-at-all-000000').toString('base64');
      const req = makeRawBodyRequest(body);

      await expect(controller.ingress(TRIGGER_ID, req, badSignature, NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // Signature failures
  // -------------------------------------------------------------------------

  describe('tampered body', () => {
    it('throws UnauthorizedException when one byte is flipped in the body', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const body = ticketEventBody();
      const timestamp = NOW_ISO;
      // Sign the original body, then send a tampered body.
      const signature = makeSignature(timestamp, body);
      const tamperedBody = body + 'X';

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(tamperedBody);
      await expect(controller.ingress(TRIGGER_ID, req, signature, timestamp)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  describe('expired timestamp', () => {
    it('throws UnauthorizedException when timestamp is >60s in the past', async () => {
      const oldTimestamp = '2026-05-22T11:58:00.000Z'; // 120s before NOW_ISO
      const body = ticketEventBody();
      const signature = makeSignature(oldTimestamp, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      // Simulate controller executing at NOW_ISO — but verifyZendeskWebhook uses `new Date()`
      // internally. We fake the clock via jest.useFakeTimers or pass now= indirectly.
      // Since the controller calls `new Date()` inline we use jest.setSystemTime.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, signature, oldTimestamp)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // HIGH-1 fail-closed gate — secslackgate-1-1, in-class with Slack + GitHub
  // -------------------------------------------------------------------------

  describe('awaiting a vendor-minted signing secret', () => {
    /**
     * Drives ONE delivery signed correctly under the secret `resolve` returns.
     *
     * Signature validity is what makes these non-vacuous: without it the HMAC
     * rejects the delivery anyway and the assertions pass with no gate present.
     */
    async function deliverCorrectlySignedAndCatch(): Promise<unknown> {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      const body = ticketEventBody();
      try {
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSignature(NOW_ISO, body), NOW_ISO);
        return null;
      } catch (err) {
        return err;
      } finally {
        jest.useRealTimers();
      }
    }

    function awaitingRow(configOverrides: Record<string, unknown> = {}): Trigger {
      return makeTriggerRow({
        config: {
          componentId: 'zendesk.zendesk_events_trigger',
          eventTypes: ['ticket.created'],
          secretProvenance: 'VENDOR_MINTED',
          ...configOverrides,
        },
      });
    }

    it('rejects a VENDOR_MINTED row whose secret was never supplied, and says so in the log', async () => {
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      triggersRead.findOne.mockResolvedValue(awaitingRow());

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(secrets.resolve).not.toHaveBeenCalled();
      expect(runs.enqueue).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('awaits a vendor-minted signing secret'), expect.anything());
      logError.mockRestore();
    });

    it('answers INDISTINGUISHABLY from an unknown trigger', async () => {
      triggersRead.findOne.mockResolvedValue(awaitingRow());
      const awaiting = (await deliverCorrectlySignedAndCatch()) as UnauthorizedException;

      triggersRead.findOne.mockResolvedValue(null);
      const unknown = (await deliverCorrectlySignedAndCatch()) as UnauthorizedException;

      expect(awaiting.getStatus()).toBe(unknown.getStatus());
      expect(awaiting.getResponse()).toEqual(unknown.getResponse());
    });

    it('lets the row through once the secret IS supplied (negative control)', async () => {
      triggersRead.findOne.mockResolvedValue(awaitingRow({ signingSecretSupplied: true }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-1', status: 'QUEUED', enqueuedAt: new Date() });

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeNull();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Event-type mismatch
  // -------------------------------------------------------------------------

  describe('event-type mismatch', () => {
    it('returns without enqueuing when payload event type differs from config', async () => {
      // Trigger is configured for 'ticket.created' but payload is 'ticket.comment_added'.
      const body = ticketEventBody('ticket.comment_added');
      const timestamp = NOW_ISO;
      const signature = makeSignature(timestamp, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger', eventTypes: ['ticket.created'] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, signature, timestamp)).resolves.toBeUndefined();

      // No run must be enqueued.
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // Disabled trigger → 410 (after signature verification)
  // -------------------------------------------------------------------------

  // Up to version 2 the trigger offered two names that Zendesk never sends.
  describe('a flow saved with a former event name', () => {
    it.each([
      ['comment.created', 'ticket.comment_added', 1],
      ['comment.created', 'ticket.status_changed', 0],
      ['ticket.updated', 'ticket.status_changed', 1],
      ['ticket.updated', 'ticket.comment_added', 1],
      ['ticket.updated', 'ticket.created', 0],
      // A type of the future, which the runner does not know either.
      ['ticket.updated', 'ticket.teleported', 0],
      ['ticket.updated', 'user.created', 0],
    ])('%s: %s starts %i run(s)', async (saved, sent, expected) => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      const timestamp = new Date().toISOString();
      const body = ticketEventBody(sent);
      for (const config of [{ eventTypes: [saved] }, { eventTypes: ['user.deleted', ` ${saved} `] }, { eventTypes: [], eventType: saved }, { eventType: ` ${saved} ` }]) {
        reserved.clear();
        runs.enqueue.mockClear();
        triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'zendesk.zendesk_events_trigger', ...config } }));
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeSignature(timestamp, body), timestamp);
        expect(runs.enqueue).toHaveBeenCalledTimes(expected);
      }
    });
  });

  describe('disabled trigger', () => {
    it('throws GoneException (410) when trigger.enabled is false and signature is valid', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const body = ticketEventBody();
      const timestamp = NOW_ISO;
      const signature = makeSignature(timestamp, body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, signature, timestamp)).rejects.toThrow(GoneException);
      // Enqueue must NOT be called for a disabled trigger.
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });

    it('throws UnauthorizedException (401) — not GoneException — when signature is invalid on a disabled trigger (no state leak)', async () => {
      // SECURITY: the disabled check must happen AFTER signature verification.
      // An unauthenticated caller with a bad sig must still get 401, not 410,
      // even if the trigger happens to be disabled.
      jest.useFakeTimers();
      jest.setSystemTime(new Date(NOW_ISO));

      const body = ticketEventBody();
      // Bad signature: correct signing string format but wrong secret — must be rejected.
      const badSignature = createHmac('sha256', 'wrong-secret').update(`${NOW_ISO}${body}`).digest('base64');

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSignature, NOW_ISO)).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();

      jest.useRealTimers();
    });
  });

  // -------------------------------------------------------------------------
  // Decorator assertions
  // -------------------------------------------------------------------------

  describe('route metadata', () => {
    it('controller is defined', () => {
      expect(controller).toBeDefined();
    });

    it('@Public() is applied to the controller — exempts from global AccessTokenGuard', () => {
      // IS_PUBLIC_KEY is the metadata key set by @Public(). The ingress route
      // is unauthenticated (HMAC-only), so this guard exemption is critical.
      const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, ZendeskEventsTriggerController) as boolean;
      expect(isPublic).toBe(true);
    });

    it('ingress method has @HttpCode(204) — successful deliveries respond with NO_CONTENT', () => {
      // Verify @HttpCode(HttpStatus.NO_CONTENT) so that a future change that
      // accidentally removes it (defaulting to 200) is caught here.
      const proto = ZendeskEventsTriggerController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const httpCode = Reflect.getMetadata('__httpCode__', proto.ingress) as number;
      expect(httpCode).toBe(HttpStatus.NO_CONTENT);
    });
  });
});
