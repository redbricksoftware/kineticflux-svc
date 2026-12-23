import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessLog, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { SecretAccessLogService } from './secretAccessLog.service.js';

describe('SecretAccessLogService', () => {
  const repo: { insert: jest.Mock; delete: jest.Mock; createQueryBuilder: jest.Mock; lastComments: string[] } = {
    insert: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
    lastComments: [],
  };
  let svc: SecretAccessLogService;

  interface DeleteQbMock {
    comment: jest.Mock;
    from: jest.Mock;
    where: jest.Mock;
    execute: jest.Mock;
  }
  interface QbMock {
    delete: jest.Mock;
    comment: jest.Mock;
  }

  beforeEach(async () => {
    repo.lastComments = [];
    const dqb: DeleteQbMock = {
      comment: jest.fn((c: string) => {
        repo.lastComments.push(c);
        return dqb;
      }),
      from: jest.fn(() => dqb),
      where: jest.fn(() => dqb),
      execute: jest.fn(() => Promise.resolve({ affected: 5, raw: [] })),
    };
    const qb: QbMock = {
      delete: jest.fn(() => dqb),
      comment: jest.fn((c: string) => {
        repo.lastComments.push(c);
        return qb;
      }),
    };
    qb.delete = jest.fn(() => dqb);
    repo.insert.mockReset().mockResolvedValue({ identifiers: [] });
    repo.delete.mockReset().mockResolvedValue({ affected: 5 });
    repo.createQueryBuilder.mockReset().mockReturnValue(qb);
    const moduleRef = await Test.createTestingModule({
      providers: [SecretAccessLogService, { provide: getRepositoryToken(SecretAccessLog), useValue: repo }],
    }).compile();
    svc = moduleRef.get(SecretAccessLogService);
  });

  it('record() inserts a row with the supplied fields', async () => {
    // Deliberately NOT awaited — record() is fire-and-forget; the `void` keeps
    // that semantic while satisfying no-floating-promises.
    void svc.record({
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

  // svc-32-F5: the "swallows errors" test only asserts no throw; it gives no
  // guarantee that the failure is observable.  Assert the error-level log is
  // emitted with meaningful fields so audit-write failures remain detectable
  // and future changes that silently drop the log will be caught.
  it('record() logs at ERROR level when insert fails — failure is observable', async () => {
    const logErrorSpy = jest.spyOn((svc as unknown as { logger: { error: jest.Mock } }).logger, 'error').mockImplementation(() => {});
    repo.insert.mockRejectedValueOnce(new Error('connection refused'));
    void svc.record({
      organizationId: 'org-99',
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: 'u-99',
      action: SecretAccessActionENUM.READ,
      source: SecretAccessSourceENUM.SVC,
      succeeded: false,
      ts: new Date(),
    });
    await new Promise((r) => setImmediate(r));
    expect(logErrorSpy).toHaveBeenCalledWith(expect.stringContaining('audit entry dropped'), expect.objectContaining({ action: 'READ', succeeded: false }));
    logErrorSpy.mockRestore();
  });

  it('pruneOlderThan returns the affected row count', async () => {
    const removed = await svc.pruneOlderThan(365);
    expect(removed).toBe(5);
    expect(repo.createQueryBuilder).toHaveBeenCalled();
  });

  it.each([0, -1, NaN, Infinity])('pruneOlderThan refuses to delete with a retention of %p days (svc-102-02)', async (days) => {
    repo.createQueryBuilder.mockClear();
    await expect(svc.pruneOlderThan(days)).rejects.toThrow('retention');
    expect(repo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('pruneOlderThan emits the @cross-org: marker so the MissingOrgFilter guard allows the cross-tenant DELETE', async () => {
    await svc.pruneOlderThan(365);
    expect(repo.lastComments.some((c) => /@cross-org:/i.test(c))).toBe(true);
  });
});
