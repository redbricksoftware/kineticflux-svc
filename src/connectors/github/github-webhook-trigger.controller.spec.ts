import { createHmac } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GoneException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, RunTriggerENUM, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { GitHubWebhookTriggerController } from './github-webhook-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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
      eventType: 'push',
    },
    signingSecretRefId: SECRET_REF_ID,
    pollingSecretRefId: null,
    lastTriggeredAt: null,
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
  let secrets: { resolve: jest.Mock };
  let runs: { enqueue: jest.Mock<Promise<unknown>, [EnqueueRunInput]> };

  beforeEach(async () => {
    triggersRead = { findOne: jest.fn() };
    secrets = { resolve: jest.fn() };
    runs = { enqueue: jest.fn() as jest.Mock<Promise<unknown>, [EnqueueRunInput]> };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [GitHubWebhookTriggerController],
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

      // Vertex inputs carry normalized payload as JSON string.
      const inputs = call.inputs as Record<string, { data: string }>;
      const parsed = JSON.parse(inputs[VERTEX_ID].data) as { eventType: string; repository: string; sender: string };
      expect(parsed.eventType).toBe('push');
      expect(parsed.repository).toBe('acme/my-repo');
      expect(parsed.sender).toBe('octocat');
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

    it('throws UnauthorizedException when trigger config has no eventType (wrong trigger kind)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: {} }));

      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(UnauthorizedException);
      expect(runs.enqueue).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Missing signingSecretRefId → 500
  // -------------------------------------------------------------------------

  describe('missing signingSecretRefId', () => {
    it('throws InternalServerErrorException when trigger has no signingSecretRefId (config error)', async () => {
      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ signingSecretRefId: null }));

      const body = pushPayload();
      const sig = makeGitHubSignature(body);
      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'push')).rejects.toThrow(InternalServerErrorException);
      expect(runs.enqueue).not.toHaveBeenCalled();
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

      triggersRead.findOne.mockResolvedValue(makeTriggerRow({ config: { eventType: 'push' } }));
      secrets.resolve.mockResolvedValue(SIGNING_SECRET);

      const req = makeRawBodyRequest(body);
      await expect(controller.ingress(TRIGGER_ID, req, sig, 'pull_request')).resolves.toBeUndefined();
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
});
