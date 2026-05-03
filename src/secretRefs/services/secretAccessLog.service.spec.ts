import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { SecretAccessLogService } from './secretAccessLog.service';

describe('SecretAccessLogService', () => {
  const repo = { insert: jest.fn(), delete: jest.fn() };
  let svc: SecretAccessLogService;

  beforeEach(async () => {
    repo.insert.mockReset().mockResolvedValue({ identifiers: [] });
    repo.delete.mockReset().mockResolvedValue({ affected: 5 });
    const moduleRef = await Test.createTestingModule({
      providers: [SecretAccessLogService, { provide: getRepositoryToken(SecretAccessLog), useValue: repo }],
    }).compile();
    svc = moduleRef.get(SecretAccessLogService);
  });

  it('record() inserts a row with the supplied fields', async () => {
    svc.record({
      organizationId: 'org-1',
      secretRefId: 'sr-1',
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: 'u-1',
      action: SecretAccessActionENUM.READ,
      source: SecretAccessSourceENUM.SVC,
      ipAddress: '127.0.0.1',
      succeeded: true,
      ts: new Date('2026-05-03T00:00:00Z'),
    });
    // Insert is fire-and-forget; await the next tick.
    await new Promise((r) => setImmediate(r));
    expect(repo.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        secretRefId: 'sr-1',
        actorType: 'USER',
        action: 'READ',
        source: 'SVC',
        succeeded: true,
      }),
    );
  });

  it('record() swallows insert errors (fire-and-forget)', async () => {
    repo.insert.mockRejectedValueOnce(new Error('db down'));
    expect(() =>
      svc.record({
        organizationId: 'org-1',
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'system',
        action: SecretAccessActionENUM.READ,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: 'whatever',
        ts: new Date(),
      }),
    ).not.toThrow();
    await new Promise((r) => setImmediate(r));
  });

  it('pruneOlderThan returns the affected row count', async () => {
    const removed = await svc.pruneOlderThan(365);
    expect(removed).toBe(5);
    expect(repo.delete).toHaveBeenCalled();
  });
});
