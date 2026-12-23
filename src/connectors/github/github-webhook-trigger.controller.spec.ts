import { createHmac } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GoneException, InternalServerErrorException, Logger, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, RunTriggerENUM, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { GitHubWebhookTriggerController } from './github-webhook-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { VendorWebhookDeliveries } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { GITHUB_DELIVERY_DEDUP_KEY_PREFIX } from './github-webhook.constants.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** ioredis `set(key, value, 'EX', ttl, 'NX')` returns 'OK' on claim, null when NX fails. */
type RedisSetMock = jest.Mock<Promise<'OK' | null>, [string, string, 'EX', number, 'NX']>;

const SIGNING_SECRET = 'test-github-secret-32-bytes-abcd';
const ORG_ID = 'org-uuid-0000-0000-0000-000000000001';
const TRIGGER_ID = 'trig-uuid-0000-0000-0000-000000000002';
const FLOW_ID = 'flow-uuid-0000-0000-0000-000000000002';
const VERTEX_ID = 'vertex-github-1';
const SECRET_REF_ID = 'sref-uuid-0000-0000-0000-000000000002';

/** Build a valid GitHub HMAC-SHA256 signature for the given body. */
function makeGitHubSignature(body: string, secret = SIGNING_SECRET): string {
  const hex = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `sha256=${hex}`;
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
      componentId: 'github.github_webhook_trigger',
      eventTypes: ['push'],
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

function pushPayload(repo = 'acme/my-repo'): string {
  return JSON.stringify({
    repository: { full_name: repo },
    sender: { login: 'octocat' },
    commits: [],
  });
}

// ---------------------------------------------------------------------------
// Module setup
// ---------------------------------------------------------------------------

describe('GitHubWebhookTriggerController', () => {
  let controller: GitHubWebhookTriggerController;
  let triggersRead: { findOne: jest.Mock };
  let triggersWrite: { update: jest.Mock };
  let secrets: { resolve: jest.Mock };
  let runs: { enqueue: jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
  // Default Redis mock: every SET NX claim succeeds ('OK' = first time we see
  // this delivery id). Individual tests override .set to simulate a duplicate.
  let redis: { set: RedisSetMock; del: jest.Mock };
  let deliveries: { accepted: jest.Mock };

  beforeEach(async () => {
    triggersRead = { findOne: jest.fn() };
    deliveries = { accepted: jest.fn().mockResolvedValue(undefined) };
    triggersWrite = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    secrets = { resolve: jest.fn() };
    runs = { enqueue: jest.fn() as jest.Mock<Promise<unknown>, [EnqueueRunInput]> };
    redis = { set: (jest.fn() as RedisSetMock).mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [GitHubWebhookTriggerController],
      providers: [
        {
          // Which version has the selected types, and the rows, are tested on a real database in webhookSync.e2e-spec.ts.
          provide: VendorWebhookDeliveries,
          useValue: {
            ...deliveries,
            filterSettings: jest.fn((t: Trigger) => Promise.resolve(t.config)),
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
          provide: IB_REDIS_CLIENT,
          useValue: redis,
        },
      ],
    }).compile();

    controller = module.get(GitHubWebhookTriggerController);
  });

  // -------------------------------------------------------------------------
  // Happy path — event delivery
  // -------------------------------------------------------------------------

  describe('valid event delivery', () => {
    it('enqueues a flow run and returns void for a valid signed push event', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-001', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).resolves.toBeUndefined();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const call = runs.enqueue.mock.calls[0][0];
      expect(call.triggerId).toBe(TRIGGER_ID);
      expect(call.organizationId).toBe(ORG_ID);
      expect(call.flowId).toBe(FLOW_ID);
      expect(call.triggeredBy).toBe(RunTriggerENUM.WEBHOOK);

      // The vertex gets GitHub's payload, with the event type from the header.
      const inputs = call.inputs as Record<string, { data: string }>;
      expect(JSON.parse(inputs[VERTEX_ID].data)).toEqual({ ...(JSON.parse(body) as object), eventType: 'push' });
    });
  });

  describe('what GitHub sends besides plain events', () => {
    beforeEach(() => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: [] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-001' });
    });

    it('starts no run for the ping that follows the creation of a webhook (svc-027-02)', async () => {
      const body = JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1, hook: {} });
      await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature(body), 'ping', 'delivery-1');
      expect(runs.enqueue).not.toHaveBeenCalled();
      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature('other'), 'ping')).rejects.toThrow(UnauthorizedException);
    });

    it('takes a form-encoded delivery, which is signed as it was sent (svc-027-03)', async () => {
      const payload = { repository: { full_name: 'acme/a b&c=d' }, sender: { login: 'octocat' } };
      const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
      const req = { ...makeRawBodyRequest(body), headers: { 'content-type': 'application/x-www-form-urlencoded' } } as unknown as RawBodyRequest<Request>;
      await controller.ingress(TRIGGER_ID, req, makeGitHubSignature(body), 'push');
      expect(JSON.parse((runs.enqueue.mock.calls[0][0].inputs as Record<string, { data: string }>)[VERTEX_ID].data)).toEqual({ ...payload, eventType: 'push' });
    });

    it('says in the log why a delivery was refused (svc-027-03)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const body = pushPayload();
      await expect(controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature(body, 'another secret'), 'push')).rejects.toThrow(UnauthorizedException);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`GitHub trigger ${TRIGGER_ID}: the signature does not match`), expect.objectContaining({ triggerId: TRIGGER_ID }));
      warn.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // Disabled trigger → 410 (after signature verification)
  // -------------------------------------------------------------------------

  describe('disabled trigger', () => {
    it('throws GoneException (410) when trigger.enabled is false and signature is valid', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(GoneException);
      // Enqueue must NOT be called for a disabled trigger.
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException (401) — not GoneException — when signature is invalid on a disabled trigger (no state leak)', async () => {
      // SECURITY: the disabled check must happen AFTER signature verification.
      // An unauthenticated caller with a bad sig must still get 401, not 410,
      // even if the trigger happens to be disabled — otherwise we'd leak the
      // enabled state to callers who don't hold the signing secret.
      const body = pushPayload();
      const badSig = 'sha256=' + 'c'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ enabled: false }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Bad signature → 401
  // -------------------------------------------------------------------------

  describe('bad signature', () => {
    it('throws UnauthorizedException when signature does not match', async () => {
      const body = pushPayload();
      const badSig = 'sha256=' + 'a'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when body is tampered after signing', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const tamperedBody = body + 'X';

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(tamperedBody);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Missing auth headers → 401
  // -------------------------------------------------------------------------

  describe('missing auth headers', () => {
    it('throws UnauthorizedException when signature header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, '', 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when github-event header is absent', async () => {
      const req = makeRawBodyRequest('{}');
      await expect(controller.ingress(TRIGGER_ID, req, 'sha256=' + 'a'.repeat(64), '')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Unknown trigger → 401 (no enumeration)
  // -------------------------------------------------------------------------

  describe('unknown trigger', () => {
    it('throws UnauthorizedException when trigger row does not exist', async () => {
      triggersRead.findOne.mockResolvedValue(null);

      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when trigger config carries no componentId (legacy/untagged row)', async () => {
      // Pre-`8b2f5486` rows are untagged. They must fail CLOSED here rather
      // than be verified under GitHub's scheme on the strength of some other
      // vendor's secret; a single flow save heals the tag.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventType: 'push' } }));
      // The secret MUST resolve and the signature below MUST be valid, so the
      // discriminator is the only thing left that can reject. Without this the
      // test passes on the empty-secret 401 instead — a vacuous assert.
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it("throws UnauthorizedException for ANOTHER vendor's trigger row (no cross-vendor route confusion)", async () => {
      // A Stripe trigger driven at the GitHub endpoint must not be verified
      // under GitHub's scheme — that would sidestep both Stripe's real
      // strategy and the HIGH-1 vendor-secret gate on the generic ingress.
      // The signature below is VALID for this row's secret, so only the
      // discriminator can reject it.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'stripe.stripe_events_trigger', eventType: 'push' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Absent event-type filter = accept-all (ruling 2026-08-06)
  // -------------------------------------------------------------------------

  describe('absent event-type filter accepts every verified event', () => {
    // An unfiltered trigger is the shape EVERY real GitHub trigger has until
    // the author narrows it. Before the ruling these deliveries 401'd, which
    // made the trigger silently never fire.
    it('enqueues a push delivery when config carries no filter', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-002', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).resolves.toBeUndefined();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const inputs = runs.enqueue.mock.calls[0][0].inputs as Record<string, { data: string }>;
      expect((JSON.parse(inputs[VERTEX_ID].data) as { eventType: string }).eventType).toBe('push');
    });

    it('enqueues a DIFFERENT event type too — accept-all is not "defaults to push"', async () => {
      const body = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/repo' }, sender: { login: 'dev' } });
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-003', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'pull_request')).resolves.toBeUndefined();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      const inputs = runs.enqueue.mock.calls[0][0].inputs as Record<string, { data: string }>;
      expect((JSON.parse(inputs[VERTEX_ID].data) as { eventType: string }).eventType).toBe('pull_request.opened');
    });

    it('an EMPTY eventTypes array is accept-all, not a filter nothing matches', async () => {
      // This is what every provisioned row carries by default, so getting it
      // wrong would reject 100% of deliveries — the original bug.
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: [] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-004', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('honors a LEGACY single eventType alongside an empty eventTypes array (web 6d12c010 shape)', async () => {
      // `{ eventTypes: [], eventType: 'push' }` is exactly what the interim
      // single-value UI produces. The author narrowed to push, so a
      // pull_request delivery must be accepted (204) WITHOUT enqueuing.
      const body = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/repo' }, sender: { login: 'dev' } });
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: [], eventType: 'push' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'pull_request')).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    it('a LEGACY single eventType still fires on its own event type', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: [], eventType: 'push' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-005', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('STILL rejects a bad signature when no event-type filter is set (accept-all is not accept-unsigned)', async () => {
      const body = pushPayload();
      const badSig = 'sha256=' + 'd'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Missing signingSecretRefId → 500
  // -------------------------------------------------------------------------

  describe('missing signingSecretRefId', () => {
    /** Drives one signed delivery and returns whatever the handler threw. */
    async function deliverAndCatch(): Promise<unknown> {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      try {
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), sig, 'push');
        return null;
      } catch (err) {
        return err;
      }
    }

    it('throws 401 — NOT 500 — when trigger has no signingSecretRefId (roulette 1-3)', async () => {
      // The 500 was thrown BEFORE signature verification, so it told an
      // unauthenticated caller "this triggerId exists".
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));

      const err = await deliverAndCatch();
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect(err).not.toBeInstanceOf(InternalServerErrorException);
      expect(runs.enqueue).not.toHaveBeenCalled();
      expect(secrets.resolve).not.toHaveBeenCalled();
    });

    it('answers a secret-less trigger INDISTINGUISHABLY from an unknown trigger', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));
      const misconfigured = (await deliverAndCatch()) as UnauthorizedException;

      triggersRead.findOne.mockResolvedValue(null);
      const unknown = (await deliverAndCatch()) as UnauthorizedException;

      expect(misconfigured.getStatus()).toBe(unknown.getStatus());
      expect(misconfigured.getResponse()).toEqual(unknown.getResponse());
    });

    it('still throws 500 when the Vault resolve REJECTS (a transport fault says nothing about the trigger)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockRejectedValue(new Error('vault unreachable'));

      expect(await deliverAndCatch()).toBeInstanceOf(InternalServerErrorException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // HIGH-1 fail-closed gate — secslackgate-1-1, in-class with the Slack ingress
  // -------------------------------------------------------------------------

  describe('awaiting a vendor-minted signing secret', () => {
    /**
     * Drives ONE delivery signed correctly under the secret `resolve` returns.
     *
     * Signature validity is what makes these non-vacuous: without it the HMAC
     * would reject the delivery anyway and the assertions would pass with no
     * gate present at all.
     */
    async function deliverCorrectlySignedAndCatch(): Promise<unknown> {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      const body = pushPayload();
      try {
        await controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature(body), 'push');
        return null;
      } catch (err) {
        return err;
      }
    }

    function awaitingRow(configOverrides: Record<string, unknown> = {}): Trigger {
      return makeTriggerRow({
        config: {
          componentId: 'github.github_webhook_trigger',
          eventTypes: ['push'],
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

    it('leaves the platform-minted rows this vendor actually provisions alone (negative control)', async () => {
      // GitHub declares no `secretProvenance` in CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES,
      // so every row it provisions today is platform-minted and the gate is
      // inert. This test is what proves the gate did not break the live path.
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-1' });

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeNull();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('lets a VENDOR_MINTED row through once the secret IS supplied (negative control)', async () => {
      triggersRead.findOne.mockResolvedValue(awaitingRow({ signingSecretSupplied: true }));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-1' });

      const err = await deliverCorrectlySignedAndCatch();

      expect(err).toBeNull();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // lastTriggeredAt stamp — roulette 1-5
  // -------------------------------------------------------------------------

  describe('lastTriggeredAt', () => {
    function deliver(eventType = 'push'): Promise<void> {
      const body = pushPayload();
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature(body), eventType);
    }

    beforeEach(() => {
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-stamp', status: 'QUEUED', enqueuedAt: new Date() });
    });

    it('stamps on the WRITER repo, org-scoped, after an accepted delivery', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());

      await deliver();

      expect(triggersWrite.update).toHaveBeenCalledTimes(1);
      const [criteria, patch] = triggersWrite.update.mock.calls[0] as [Record<string, unknown>, { lastTriggeredAt: unknown }];
      expect(criteria).toEqual({ triggerId: TRIGGER_ID, organizationId: ORG_ID });
      expect(patch.lastTriggeredAt).toBeInstanceOf(Date);
    });

    it('does NOT stamp a delivery filtered out by the event-type filter', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: ['issues.opened'] } }));

      await deliver();

      expect(runs.enqueue).not.toHaveBeenCalled();
      expect(triggersWrite.update).not.toHaveBeenCalled();
    });

    it('does NOT stamp when the enqueue fails', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      runs.enqueue.mockRejectedValueOnce(new Error('budget gate closed'));

      await expect(deliver()).rejects.toThrow('budget gate closed');
      expect(triggersWrite.update).not.toHaveBeenCalled();
    });

    it('a failed stamp does NOT fail the delivery (the run already exists)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      triggersWrite.update.mockRejectedValueOnce(new Error('deadlock detected'));
      const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(deliver()).resolves.toBeUndefined();

      expect(runs.enqueue).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('lastTriggeredAt'), expect.anything());
      logError.mockRestore();
    });
  });

  // -------------------------------------------------------------------------
  // Event-type mismatch → 204 with no enqueue
  // -------------------------------------------------------------------------

  describe('event-type mismatch', () => {
    it('returns without enqueuing when payload event type differs from config', async () => {
      // Trigger is configured for 'push' but payload is 'pull_request.opened'.
      const body = JSON.stringify({ action: 'opened', repository: { full_name: 'acme/repo' }, sender: { login: 'dev' } });
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { componentId: 'github.github_webhook_trigger', eventTypes: ['push'] } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'pull_request')).resolves.toBeUndefined();
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Delivery dedup (W10) — X-GitHub-Delivery replay protection
  // -------------------------------------------------------------------------

  describe('delivery dedup', () => {
    const DELIVERY_ID = 'd34db33f-0000-0000-0000-000000000001';

    it('claims the delivery id with SET NX EX (post-signature) and enqueues on first delivery', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-001', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push', DELIVERY_ID)).resolves.toBeUndefined();

      expect(redis.set).toHaveBeenCalledTimes(1);
      const [key, value, exFlag, , nxFlag] = redis.set.mock.calls[0];
      expect(key).toBe(`${GITHUB_DELIVERY_DEDUP_KEY_PREFIX}${TRIGGER_ID}:${DELIVERY_ID}`);
      expect(value).toBe('1');
      expect(exFlag).toBe('EX');
      expect(nxFlag).toBe('NX');
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('does NOT re-enqueue when the same delivery id is replayed (NX claim fails)', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      // Simulate the key already existing — the second delivery's NX claim fails.
      redis.set.mockResolvedValue(null);

      const req = makeRawBodyRequest(body);
      // Still resolves to 2xx (void → 204) so GitHub stops retrying.
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push', DELIVERY_ID)).resolves.toBeUndefined();

      expect(redis.set).toHaveBeenCalledTimes(1);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });

    const deliver = (): Promise<void> => {
      const body = pushPayload();
      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      return controller.ingress(TRIGGER_ID, makeRawBodyRequest(body), makeGitHubSignature(body), 'push', DELIVERY_ID);
    };

    it('enqueues without dedup when Redis cannot answer — a failed delivery could never be redelivered', async () => {
      redis.set.mockRejectedValue(new Error('Command timed out'));
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-003', status: 'QUEUED', enqueuedAt: new Date() });
      await expect(deliver()).resolves.toBeUndefined();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
    });

    it('releases the claim when no run was created, so a redelivery is not dropped', async () => {
      runs.enqueue.mockRejectedValue(new Error('db down'));
      await expect(deliver()).rejects.toThrow('db down');
      expect(redis.del).toHaveBeenCalledWith(`${GITHUB_DELIVERY_DEDUP_KEY_PREFIX}${TRIGGER_ID}:${DELIVERY_ID}`);
    });

    it('keeps the claim and accepts the delivery when the run was committed but not queued', async () => {
      runs.enqueue.mockRejectedValue(new PostCommitEnqueueError('run-004', new Error('redis down')));
      await expect(deliver()).resolves.toBeUndefined();
      expect(redis.del).not.toHaveBeenCalled();
      const [, , , run] = deliveries.accepted.mock.calls[0] as unknown[];
      expect(run).toBe('run-004');
    });

    it('claims AFTER signature verification — a bad signature never touches Redis', async () => {
      const body = pushPayload();
      const badSig = 'sha256=' + 'e'.repeat(64);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, badSig, 'push', DELIVERY_ID)).rejects.toThrow(UnauthorizedException);
      // Unauthenticated callers must not be able to poison the dedup cache.
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('skips dedup gracefully when the delivery header is absent', async () => {
      const body = pushPayload();
      const sig = makeGitHubSignature(body);

      triggersRead.findOne.mockResolvedValue(makeTriggerRow());
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);
      runs.enqueue.mockResolvedValue({ flowRunId: 'run-002', status: 'QUEUED', enqueuedAt: new Date() });

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).resolves.toBeUndefined();
      expect(redis.set).not.toHaveBeenCalled();
      expect(runs.enqueue).toHaveBeenCalledTimes(1);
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
});
