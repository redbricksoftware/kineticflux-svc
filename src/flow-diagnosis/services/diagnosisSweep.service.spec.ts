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
  qb.execute = jest.fn(executeImpl ?? (() => Promise.resolve({ affected: 2 })));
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

  it('runs again every few minutes: at boot, what the restart killed is still too young (svc-052-01)', () => {
    const every = Reflect.getMetadata('SCHEDULE_INTERVAL_OPTIONS', DiagnosisSweepService.prototype.sweep) as { timeout: number } | undefined;
    expect(every?.timeout).toBeLessThanOrEqual(10 * 60 * 1000);
  });

  it('onApplicationBootstrap runs the sweep and NEVER throws when the UPDATE rejects', async () => {
    const { svc } = build(() => Promise.reject(new Error('db down at boot')));
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
  });
});

/**
 * SVC-DIAG-20: `DIAGNOSIS_ORPHAN_STALE_MS` used to be `parseInt(env ?? default)`,
 * which fails OPEN — a typo yields NaN, `new Date(Date.now() - NaN)` is an Invalid
 * Date, and the parameterized `"createdDate" < :threshold` then errors in the
 * driver. the handler of `sweep` swallows that, so the
 * sweep is permanently a silent no-op and orphaned diagnoses spin forever in the UI.
 * The knob now goes through `requirePosIntEnv` (the same helper the sibling
 * `runsReconciler` knobs use), which refuses to boot on a malformed operator value.
 *
 * The knob is read at module scope, so these cases must re-evaluate the module —
 * hence `resetModules()` + a fresh dynamic import per case.
 */
describe('DiagnosisSweepService — DIAGNOSIS_ORPHAN_STALE_MS parsing', () => {
  const prev = process.env.DIAGNOSIS_ORPHAN_STALE_MS;
  afterEach(() => {
    if (prev === undefined) delete process.env.DIAGNOSIS_ORPHAN_STALE_MS;
    else process.env.DIAGNOSIS_ORPHAN_STALE_MS = prev;
    jest.resetModules();
  });

  it.each(['10 minutes', '', 'abc', '0', '-1', '1.5'])('refuses to load on a malformed value (%p) instead of silently disabling the sweep', async (bad) => {
    process.env.DIAGNOSIS_ORPHAN_STALE_MS = bad;
    jest.resetModules();
    await expect(import('./diagnosisSweep.service.js')).rejects.toThrow(/DIAGNOSIS_ORPHAN_STALE_MS/);
  });

  it('honors a valid operator override', async () => {
    process.env.DIAGNOSIS_ORPHAN_STALE_MS = String(30 * 60 * 1000);
    jest.resetModules();
    const mod = await import('./diagnosisSweep.service.js');
    const { qb, calls } = makeUpdateQb();
    const svc = new mod.DiagnosisSweepService({ createQueryBuilder: jest.fn(() => qb) } as unknown as Repository<FlowDiagnosis>);
    const before = Date.now();
    await svc.reconcileOrphanedDiagnoses();
    const ageClause = calls.andWhere.find(([c]) => c.includes('createdDate'));
    const ageMs = before - (ageClause![1] as { threshold: Date }).threshold.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(29 * 60 * 1000);
    expect(ageMs).toBeLessThanOrEqual(31 * 60 * 1000);
  });
});
