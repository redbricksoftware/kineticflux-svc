import type { Repository } from 'typeorm';
import { FlowDiagnosis, FlowDiagnosisStatusENUM } from '@kineticflux/shared-dto';
import { DiagnosisSweepService } from './diagnosisSweep.service.js';

function makeUpdateQb(executeImpl?: () => Promise<{ affected: number }>) {
  const calls: { set: unknown[]; where: Array<[string, unknown]>; andWhere: Array<[string, unknown]>; comment: string[] } = { set: [], where: [], andWhere: [], comment: [] };
  const qb: Record<string, unknown> = {};
  qb.update = () => qb;
  qb.set = (v: unknown) => {
    calls.set.push(v);
    return qb;
  };
  qb.where = (c: string, p: unknown) => {
    calls.where.push([c, p]);
    return qb;
  };
  qb.andWhere = (c: string, p: unknown) => {
    calls.andWhere.push([c, p]);
    return qb;
  };
  qb.comment = (c: string) => {
    calls.comment.push(c);
    return qb;
  };
  qb.execute = jest.fn(executeImpl ?? (async () => ({ affected: 2 })));
  return { qb, calls };
}

function build(executeImpl?: () => Promise<{ affected: number }>) {
  const { qb, calls } = makeUpdateQb(executeImpl);
  const diagWrite = { createQueryBuilder: jest.fn(() => qb) } as unknown as jest.Mocked<Repository<FlowDiagnosis>>;
  const svc = new DiagnosisSweepService(diagWrite);
  return { svc, diagWrite, calls };
}

describe('DiagnosisSweepService', () => {
  it('flips PENDING/RUNNING rows older than the threshold to FAILED/ORPHANED', async () => {
    const { svc, calls } = build();
    const res = await svc.reconcileOrphanedDiagnoses();
    expect(res.failedCount).toBe(2);
    expect(calls.set[0]).toEqual({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'ORPHANED' });
  });

  it('scopes the sweep to non-terminal statuses (PENDING + RUNNING only)', async () => {
    const { calls, svc } = build();
    await svc.reconcileOrphanedDiagnoses();
    const statusClause = calls.where.find(([c]) => c.includes('status'));
    expect(statusClause).toBeDefined();
    expect((statusClause![1] as { statuses: string[] }).statuses.sort()).toEqual([FlowDiagnosisStatusENUM.PENDING, FlowDiagnosisStatusENUM.RUNNING]);
  });

  it('bounds by createdDate older than the threshold (fresh rows are untouched by the predicate)', async () => {
    const { calls, svc } = build();
    const before = Date.now();
    await svc.reconcileOrphanedDiagnoses();
    const ageClause = calls.andWhere.find(([c]) => c.includes('createdDate'));
    expect(ageClause).toBeDefined();
    const threshold = (ageClause![1] as { threshold: Date }).threshold;
    // Threshold is ~10 minutes in the past.
    const ageMs = before - threshold.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(9 * 60 * 1000);
    expect(ageMs).toBeLessThanOrEqual(11 * 60 * 1000);
  });

  it('opts the cross-org sweep out of the missing-org-filter guard via the @cross-org comment', async () => {
    const { calls, svc } = build();
    await svc.reconcileOrphanedDiagnoses();
    expect(calls.comment.some((c) => c.includes('@cross-org'))).toBe(true);
  });

  it('onApplicationBootstrap runs the sweep and NEVER throws when the UPDATE rejects', async () => {
    const { svc } = build(async () => {
      throw new Error('db down at boot');
    });
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});
