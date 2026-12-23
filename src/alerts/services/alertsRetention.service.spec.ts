import { Alert } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ALERTS_RETENTION_ENABLED_ENV, AlertsRetentionService } from './alertsRetention.service.js';

function build() {
  const deleteExec = jest.fn().mockResolvedValue({ affected: 0 });
  const deleteQb = {
    comment: jest.fn().mockReturnThis(),
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: deleteExec,
  };

  // SELECT query-builder returned by the first createQueryBuilder() call
  const selectGetMany = jest.fn().mockResolvedValue([]);
  const selectQb = {
    comment: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: selectGetMany,
  };

  let callCount = 0;
  const createQueryBuilder = jest.fn(() => {
    // First call: SELECT candidates; second call: DELETE by id.
    callCount++;
    return callCount === 1 ? selectQb : deleteQb;
  });

  const repo = { createQueryBuilder } as unknown as Repository<Alert>;
  const svc = new AlertsRetentionService(repo);
  return { svc, repo, createQueryBuilder, selectQb, selectGetMany, deleteQb, deleteExec };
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
    const { svc, createQueryBuilder, deleteExec } = build();
    await svc.run();
    expect(createQueryBuilder).not.toHaveBeenCalled();
    expect(deleteExec).not.toHaveBeenCalled();
  });

  it('pruneOnce() deletes candidates returned by the SELECT query builder', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, selectGetMany, deleteQb, deleteExec } = build();
    selectGetMany.mockResolvedValueOnce([{ alertId: 'a-1' }, { alertId: 'a-2' }]);
    deleteExec.mockResolvedValueOnce({ affected: 2 });

    const deleted = await svc.pruneOnce();

    expect(deleted).toBe(2);
    expect(deleteQb.where).toHaveBeenCalledWith('alertId IN (:...ids)', { ids: ['a-1', 'a-2'] });
  });

  it('pruneOnce() returns 0 and skips DELETE when no candidates', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, deleteExec } = build();
    const out = await svc.pruneOnce();
    expect(out).toBe(0);
    expect(deleteExec).not.toHaveBeenCalled();
  });

  // svc-02-F1: the WHERE string must contain IS NOT NULL, not != NULL.
  // Not(null as never) generates `column != NULL` which always evaluates to
  // UNKNOWN in Postgres — silently pruning nothing. The correct form is an
  // IS NOT NULL clause, verified here via the raw SQL string.
  it('svc-02-F1: SELECT query uses IS NOT NULL predicate (not != NULL)', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, selectQb } = build();
    await svc.pruneOnce();
    const whereArgs = selectQb.where.mock.calls[0] as [string, ...unknown[]];
    const sql = whereArgs[0];
    expect(sql).toMatch(/IS NOT NULL/i);
    // Must NOT contain the broken != NULL pattern
    expect(sql).not.toMatch(/!=\s*NULL/i);
  });

  // svc-02-F2: the SELECT query must carry the @cross-org comment so the
  // MissingOrgFilter guard does not false-positive on the now-covered alerts table.
  it('svc-02-F2: SELECT query carries @cross-org comment for MissingOrgFilter guard', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, selectQb } = build();
    await svc.pruneOnce();
    const commentArg = (selectQb.comment.mock.calls[0] as [string])[0];
    expect(commentArg).toMatch(/@cross-org:/i);
  });

  it('CRITICAL alerts are excluded by the WHERE predicate (severity != CRITICAL)', async () => {
    process.env[ALERTS_RETENTION_ENABLED_ENV] = 'true';
    const { svc, selectQb } = build();
    await svc.pruneOnce();
    const whereArgs = selectQb.where.mock.calls[0] as [string, { critical: string; cutoff: Date }];
    expect(whereArgs[0]).toMatch(/severity/i);
    expect(whereArgs[1].critical).toBeTruthy(); // CRITICAL enum value passed as parameter
  });
});
