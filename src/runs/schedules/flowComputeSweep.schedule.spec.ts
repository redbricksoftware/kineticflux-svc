import { Logger } from '@nestjs/common';
import type { SchedulerRegistry } from '@nestjs/schedule';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { FlowComputeChargeService } from '../services/flowComputeCharge.service.js';
import { FlowComputeSweepSchedule } from './flowComputeSweep.schedule.js';

const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const RUN_1 = '11111111-1111-4111-8111-111111111111';
const RUN_2 = '22222222-2222-4222-8222-222222222222';
const RUN_3 = '33333333-3333-4333-8333-333333333333';

function harness(rows: Array<{ flowRunId: string; organizationId: string }> = []) {
  const query = jest.fn().mockResolvedValue(rows);
  const chargeForRun = jest.fn().mockResolvedValue('charged');
  const addInterval = jest.fn();
  const deleteInterval = jest.fn();
  const forget = jest.fn().mockResolvedValue([]);

  const sweep = new FlowComputeSweepSchedule(
    { query } as unknown as Repository<FlowRun>,
    { chargeForRun } as unknown as FlowComputeChargeService,
    { addInterval, deleteInterval } as unknown as SchedulerRegistry,
    { query: forget } as unknown as Repository<FlowRun>,
  );
  return { sweep, forget, query, chargeForRun, addInterval, deleteInterval };
}

/** `[sql, params]` of the sweep's single SELECT. */
function queryCall(query: jest.Mock): [string, unknown[]] {
  return query.mock.calls[0] as [string, unknown[]];
}

/** The SQL of that SELECT, whitespace-collapsed. */
function sqlOf(query: jest.Mock): string {
  return queryCall(query)[0].replace(/\s+/g, ' ');
}

describe('FlowComputeSweepSchedule', () => {
  it('charges every eligible run, one org-scoped call per row', async () => {
    const h = harness([
      { flowRunId: RUN_1, organizationId: ORG_A },
      { flowRunId: RUN_2, organizationId: ORG_B },
    ]);

    await h.sweep.runOnce();

    expect(h.chargeForRun).toHaveBeenCalledTimes(2);
    expect(h.chargeForRun).toHaveBeenNthCalledWith(1, RUN_1, ORG_A);
    expect(h.chargeForRun).toHaveBeenNthCalledWith(2, RUN_2, ORG_B);
  });

  it('forgets on the primary, and a failure of that is no unhandled rejection', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness();
    h.forget.mockRejectedValueOnce(new Error('db down'));
    await expect(h.sweep.forgetRefusedRuns()).resolves.toBeUndefined();
    await h.sweep.forgetRefusedRuns();
    expect(h.forget).toHaveBeenCalledTimes(2);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('does nothing at all when no run is eligible', async () => {
    const h = harness([]);
    await h.sweep.runOnce();
    expect(h.chargeForRun).not.toHaveBeenCalled();
  });

  describe('the candidate query', () => {
    /**
     * The predicate must stay the shape of `idx_flow_runs_compute_uncharged`
     * (the migration's partial index): drop a clause and the sweep falls off the
     * index onto a sequential scan of every run ever executed.
     */
    it('selects exactly begun + finished + terminal + unmarked runs, oldest first, capped', async () => {
      const h = harness([]);
      await h.sweep.runOnce();

      const sql = sqlOf(h.query);
      expect(sql).toContain('"computeChargedAt" IS NULL');
      expect(sql).toContain('"startedAt" IS NOT NULL');
      expect(sql).toContain('"startedAt" IS NULL AND "computeAttempts" IS NOT NULL');
      expect(sql).toContain('"finishedAt" IS NOT NULL');
      expect(sql).toMatch(/ORDER BY runs."finishedAt" ASC/);
      expect(sql).toContain('LIMIT $1');
      expect(queryCall(h.query)[1]).toEqual([200, 120, null, null, []]);
    });

    it('covers every terminal status and no non-terminal one — a missing status is compute nobody ever bills', async () => {
      const h = harness([]);
      await h.sweep.runOnce();

      const sql = sqlOf(h.query);
      for (const status of ['SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED']) expect(sql).toContain(`'${status}'`);
      for (const status of ['QUEUED', 'RUNNING']) expect(sql).not.toContain(`'${status}'`);
    });

    /**
     * A run that just finished belongs to the live listener. Without the grace
     * window the sweep would race it on every tick and pay a token-svc
     * round-trip to be told the charge already exists.
     */
    it('leaves freshly-finished runs to the terminal listener via a grace window', async () => {
      const h = harness([]);
      await h.sweep.runOnce();
      expect(sqlOf(h.query)).toContain('"finishedAt" < NOW() - make_interval(secs => $2)');
    });

    /**
     * flow_runs is tenant-scoped, so svc's dev/CI org-filter guard rejects any
     * query on it without either an organizationId predicate or this marker.
     * A system sweep has no request org — it must carry the marker or it throws
     * on the very first tick in every non-production environment.
     */
    it('carries the cross-org marker the org-filter guard requires', async () => {
      const h = harness([]);
      await h.sweep.runOnce();
      expect(queryCall(h.query)[0]).toContain('@cross-org:');
    });
  });

  it('stops the batch on a transient failure — token-svc is down, the rest keeps until the next tick', async () => {
    const h = harness([
      { flowRunId: RUN_1, organizationId: ORG_A },
      { flowRunId: RUN_2, organizationId: ORG_A },
      { flowRunId: RUN_3, organizationId: ORG_A },
    ]);
    h.chargeForRun.mockResolvedValueOnce('charged').mockResolvedValueOnce('failed_transient');
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      await h.sweep.runOnce();
      expect(h.chargeForRun).toHaveBeenCalledTimes(2);
      expect(h.chargeForRun).not.toHaveBeenCalledWith(RUN_3, ORG_A);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  /**
   * The negative control for the break above, and the reason a refusal is
   * told apart from an outage. A refused run fails again, and the
   * batch is ordered oldest-first — treating it like an outage would park it at
   * the head of every future batch and silently starve every run behind it.
   */
  it('steps over a refused run instead of letting it starve the batch', async () => {
    const h = harness([
      { flowRunId: RUN_1, organizationId: ORG_A },
      { flowRunId: RUN_2, organizationId: ORG_A },
      { flowRunId: RUN_3, organizationId: ORG_A },
    ]);
    h.chargeForRun.mockResolvedValueOnce('refused_run');

    await h.sweep.runOnce();

    expect(h.chargeForRun).toHaveBeenCalledTimes(3);
  });

  describe('a full batch of rejected runs (token-svc-011-03)', () => {
    const batch = (organizationId: string, minute: number): Array<{ flowRunId: string; organizationId: string; finishedAt: string }> =>
      Array.from({ length: 200 }, (_, i) => ({ flowRunId: `${organizationId}-${minute}-${i}`, organizationId, finishedAt: `2026-08-01 00:0${minute}:00.123456+00` }));

    it('of one unknown organization is asked for once, and the sweep goes on behind it without that organization', async () => {
      const h = harness();
      h.query.mockResolvedValueOnce(batch(ORG_A, 0)).mockResolvedValueOnce([{ flowRunId: RUN_1, organizationId: ORG_B, finishedAt: '2026-08-01 00:01:00+00' }]);
      h.chargeForRun.mockImplementation((_run: string, org: string) => Promise.resolve(org === ORG_A ? 'refused_organization' : 'charged'));
      await h.sweep.runOnce();
      expect(h.chargeForRun.mock.calls).toEqual([
        [`${ORG_A}-0-0`, ORG_A],
        [RUN_1, ORG_B],
      ]);
      expect((h.query.mock.calls[1] as [string, unknown[]])[1]).toEqual([200, 120, '2026-08-01 00:00:00.123456+00', `${ORG_A}-0-199`, [ORG_A]]);
    });

    it('that are wrong each for itself is passed too', async () => {
      const h = harness();
      h.query.mockResolvedValueOnce(batch(ORG_A, 0)).mockResolvedValueOnce([{ flowRunId: RUN_1, organizationId: ORG_A, finishedAt: '2026-08-01 00:01:00+00' }]);
      h.chargeForRun.mockImplementation((run: string) => Promise.resolve(run === RUN_1 ? 'charged' : 'refused_run'));
      await h.sweep.runOnce();
      await h.sweep.runOnce(); // one pass takes 200 of them
      expect(h.chargeForRun).toHaveBeenLastCalledWith(RUN_1, ORG_A);
    });

    it('but a pass still ends after 200 runs that went through', async () => {
      const h = harness();
      h.query.mockResolvedValueOnce(batch(ORG_A, 0)).mockResolvedValueOnce(batch(ORG_A, 1));
      h.chargeForRun.mockResolvedValueOnce('refused_run');
      await h.sweep.runOnce();
      expect(h.chargeForRun).toHaveBeenCalledTimes(201);
    });

    it('takes 200 of them in a pass at most, and the next pass goes on behind them (svc-992-05)', async () => {
      const h = harness();
      const last = { flowRunId: RUN_1, organizationId: ORG_A, finishedAt: '2026-08-01 00:02:00+00' };
      h.query.mockResolvedValueOnce(batch(ORG_A, 0)).mockResolvedValueOnce([last]).mockResolvedValueOnce([]);
      h.chargeForRun.mockResolvedValue('refused_run');
      const after = (call: number): unknown[] => (h.query.mock.calls[call] as [string, unknown[]])[1].slice(2, 4);

      await h.sweep.runOnce();
      expect(h.chargeForRun).toHaveBeenCalledTimes(200);

      await h.sweep.runOnce();
      expect(h.chargeForRun).toHaveBeenCalledTimes(201);
      expect(after(1)).toEqual(['2026-08-01 00:00:00.123456+00', `${ORG_A}-0-199`]);

      // That was the end: the refused ones have their turn again.
      await h.sweep.runOnce();
      expect(after(2)).toEqual([null, null]);
    });

    it('after an outage the next pass starts with the run that met it', async () => {
      const h = harness();
      const rows = batch(ORG_A, 0);
      h.query.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
      h.chargeForRun.mockResolvedValueOnce('charged').mockResolvedValueOnce('failed_transient');
      await h.sweep.runOnce();
      await h.sweep.runOnce();
      expect((h.query.mock.calls[1] as [string, unknown[]])[1].slice(2, 4)).toEqual([rows[0].finishedAt, rows[0].flowRunId]);
    });
  });

  it.each(['skipped_already_charged', 'skipped_not_started', 'skipped_not_terminal', 'skipped_not_found'])('keeps going past a %s row', async (outcome) => {
    const h = harness([
      { flowRunId: RUN_1, organizationId: ORG_A },
      { flowRunId: RUN_2, organizationId: ORG_A },
    ]);
    h.chargeForRun.mockResolvedValueOnce(outcome);

    await h.sweep.runOnce();

    expect(h.chargeForRun).toHaveBeenCalledTimes(2);
  });

  /**
   * A second pass over an already-charged set must be inert. The sweep gets that
   * from the marker column (the rows leave the candidate query), and token-svc's
   * flowRunId key catches the replica-lag window where they have not yet.
   */
  it('is a no-op on a second pass once the rows are marked charged', async () => {
    const h = harness([{ flowRunId: RUN_1, organizationId: ORG_A }]);
    await h.sweep.runOnce();
    expect(h.chargeForRun).toHaveBeenCalledTimes(1);

    h.query.mockResolvedValue([]);
    await h.sweep.runOnce();
    expect(h.chargeForRun).toHaveBeenCalledTimes(1);
  });

  it('never throws when the candidate query fails — nothing is awaiting this timer', async () => {
    const h = harness([]);
    h.query.mockRejectedValue(new Error('read replica unavailable'));
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    try {
      await expect(h.sweep.runOnce()).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('skips a tick that would overlap a still-running one', async () => {
    const h = harness([{ flowRunId: RUN_1, organizationId: ORG_A }]);
    let release!: (outcome: string) => void;
    const inFlight = new Promise<string>((resolve) => {
      release = resolve;
    });
    h.chargeForRun.mockReturnValueOnce(inFlight);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    try {
      const first = h.sweep.runOnce();
      await new Promise((r) => setImmediate(r));
      expect(h.chargeForRun).toHaveBeenCalledTimes(1);

      await h.sweep.runOnce();
      expect(h.query).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();

      release('charged');
      await first;

      // The guard releases with the tick — it must not wedge the sweep shut.
      await h.sweep.runOnce();
      expect(h.query).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('registers its interval on init and clears it on destroy', () => {
    const h = harness();
    h.sweep.onModuleInit();
    expect(h.addInterval).toHaveBeenCalledWith('flow-compute-sweep', expect.anything());

    h.sweep.onModuleDestroy();
    expect(h.deleteInterval).toHaveBeenCalledWith('flow-compute-sweep');

    // Clear the real timer the init above armed.
    clearInterval((h.addInterval.mock.calls[0] as [string, NodeJS.Timeout])[1]);
  });

  it('survives a destroy with nothing registered (init never ran)', () => {
    const h = harness();
    h.deleteInterval.mockImplementation(() => {
      throw new Error('No interval was found with the given name');
    });
    expect(() => h.sweep.onModuleDestroy()).not.toThrow();
  });
});
