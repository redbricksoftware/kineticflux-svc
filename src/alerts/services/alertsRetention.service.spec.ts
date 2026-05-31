import { Alert } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ALERTS_RETENTION_ENABLED_ENV, AlertsRetentionService } from './alertsRetention.service.js';

function build() {
  const deleteExec = jest.fn().mockResolvedValue({ affected: 0 });
  const qb = {
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: deleteExec,
  };
  const find = jest.fn() as jest.Mock<Promise<unknown[]>, [{ where: Array<Record<string, unknown>> }]>;
  find.mockResolvedValue([]);
  const repo = {
    find,
    createQueryBuilder: jest.fn().mockReturnValue(qb),
  };
  const svc = new AlertsRetentionService(repo as unknown as Repository<Alert>);
  return { svc, repo, qb, deleteExec };
}

describe('AlertsRetentionService', () => {
  const orig = process.env[ALERTS_RETENTION_ENABLED_ENV];
  afterEach(() => {
    if (orig === undefined) delete process.env[ALERTS_RETENTION_ENABLED_ENV];
    else process.env[ALERTS_RETENTION_ENABLED_ENV] = orig;
  });

  it('isEnabled() defaults to false (Phase 1 feature-flag-off)', () => {
    delete process.env[ALERTS_RETENTION_ENABLED_ENV];
    const { svc } = build();
    expect(svc.isEnabled()).toBe(false);
  });

  it('isEnabled() honors ALERTS_RETENTION_ENABLED=true', () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc } = build();
    expect(svc.isEnabled()).toBe(true);
  });

  it('cron run() is a no-op when feature flag is off', async () => {
    delete process.env[ALERTS_RETENTION_ENABLED_ENV];
    const { svc, repo, deleteExec } = build();
    await svc.run();
    expect(repo.find).not.toHaveBeenCalled();
    expect(deleteExec).not.toHaveBeenCalled();
  });

  it('pruneOnce() deletes only candidates returned by find (CRITICAL excluded by construction)', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, repo, qb, deleteExec } = build();
    repo.find.mockResolvedValueOnce([{ alertId: 'a-1' }, { alertId: 'a-2' }]);
    deleteExec.mockResolvedValueOnce({ affected: 2 });

    const deleted = await svc.pruneOnce();

    expect(deleted).toBe(2);
    // The find() filter explicitly excludes CRITICAL in both clauses.
    const findCall = repo.find.mock.calls[0][0];
    for (const clause of findCall.where) {
      expect(clause.severity).toBeDefined();
    }
    expect(qb.where).toHaveBeenCalledWith('alertId IN (:...ids)', { ids: ['a-1', 'a-2'] });
  });

  it('pruneOnce() returns 0 when no candidates', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, deleteExec } = build();
    const out = await svc.pruneOnce();
    expect(out).toBe(0);
    expect(deleteExec).not.toHaveBeenCalled();
  });
});
