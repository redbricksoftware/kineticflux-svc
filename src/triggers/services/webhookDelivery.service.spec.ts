import { WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { WebhookDeliveryService, type RecordDeliveryArgs } from './webhookDelivery.service.js';

/**
 * svc-36-F4: Unit spec for WebhookDeliveryService.record().
 *
 * Locked contracts:
 *   (a) Happy path: maps args onto repo.create/save, truncates errorMessage.
 *   (b) Fire-and-forget contract: resolves (does NOT throw) when repo.save rejects.
 *       Regression risk: if record() ever starts rethrowing, webhook ingress 500s.
 */

function baseArgs(overrides: Partial<RecordDeliveryArgs> = {}): RecordDeliveryArgs {
  return {
    organizationId: 'org-1',
    triggerId: 'trigger-1',
    flowId: 'flow-1',
    flowRunId: 'run-1',
    result: WebhookDeliveryResultENUM.ACCEPTED,
    status: 202,
    latencyMs: 42,
    sourceIp: '203.0.113.1',
    userAgent: 'test-agent',
    bodyHash: 'abc123',
    sigHeader: 'v0=redacted',
    ...overrides,
  };
}

describe('WebhookDeliveryService', () => {
  let repo: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let svc: WebhookDeliveryService;

  beforeEach(() => {
    repo = {
      create: jest.fn().mockImplementation((data: unknown) => data),
      save: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
    };
    svc = new WebhookDeliveryService(repo as unknown as Repository<import('@kineticflux/shared-dto').WebhookDelivery>);
  });

  describe('happy path', () => {
    it('calls repo.create with the mapped fields', async () => {
      const args = baseArgs();
      await svc.record(args);
      expect(repo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: args.organizationId,
          triggerId: args.triggerId,
          flowId: args.flowId,
          flowRunId: args.flowRunId,
          result: args.result,
          status: args.status,
          latencyMs: args.latencyMs,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          bodyHash: args.bodyHash,
          sigHeader: args.sigHeader,
        }),
      );
    });

    it('calls repo.save with the result of repo.create', async () => {
      const created = { foo: 'bar' };
      repo.create.mockReturnValue(created);
      await svc.record(baseArgs());
      expect(repo.save).toHaveBeenCalledWith(created);
    });

    it('truncates errorMessage to 500 chars', async () => {
      const longMsg = 'word '.repeat(120);
      await svc.record(baseArgs({ errorMessage: longMsg }));
      const createArg = (repo.create.mock.calls[0] as [Record<string, unknown>])[0];
      expect(typeof createArg['errorMessage']).toBe('string');
      expect((createArg['errorMessage'] as string).length).toBe(500);
    });

    it('stores no part of a credential, not in the row of a released claim either (svc-954-01)', async () => {
      const errorMessage = `${'word '.repeat(97)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} was refused`;
      await svc.record(baseArgs({ errorMessage }));
      expect(JSON.stringify(repo.create.mock.calls)).not.toContain('ghp_');
      await svc.releaseClaim('d1', { result: WebhookDeliveryResultENUM.ERROR, status: 500, latencyMs: 1, errorMessage });
      expect(JSON.stringify(repo.update.mock.calls)).toContain('word');
      expect(JSON.stringify(repo.update.mock.calls)).not.toContain('ghp_');
    });

    it('passes null errorMessage when not provided', async () => {
      await svc.record(baseArgs({ errorMessage: undefined }));
      const createArg = (repo.create.mock.calls[0] as [Record<string, unknown>])[0];
      expect(createArg['errorMessage']).toBeNull();
    });

    it('resolves without throwing on success', async () => {
      await expect(svc.record(baseArgs())).resolves.toBeUndefined();
    });
  });

  describe('fire-and-forget contract (svc-36-F4)', () => {
    it('resolves (does NOT throw) when repo.save rejects — a broken audit-log must never 500 a webhook', async () => {
      repo.save.mockRejectedValue(new Error('DB connection lost'));
      await expect(svc.record(baseArgs())).resolves.toBeUndefined();
    });

    it('resolves (does NOT throw) when repo.create throws', async () => {
      repo.create.mockImplementation(() => {
        throw new Error('unexpected create failure');
      });
      await expect(svc.record(baseArgs())).resolves.toBeUndefined();
    });

    it('swallows the error silently — the caller receives no exception signal', async () => {
      repo.save.mockRejectedValue(new Error('timeout'));
      let threw = false;
      try {
        await svc.record(baseArgs());
      } catch {
        threw = true;
      }
      expect(threw).toBe(false);
    });
  });
});
