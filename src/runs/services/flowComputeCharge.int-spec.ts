/**
 * The compute charge over the attempts of a run (svc-986-03, D44), with the real trigger of
 * AddFlowRunsComputeAttempts on a real, partitioned Postgres table. The statements are
 * those with which svc and the runner begin and end an attempt.
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { DataSource, type Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';
import { AddComputeChargedAtToFlowRuns1780470000000 } from '../../migrations/1780470000000-AddComputeChargedAtToFlowRuns.js';
import { AddFlowRunsComputeAttempts1781400000000 } from '../../migrations/1781400000000-AddFlowRunsComputeAttempts.js';
import { AddComputeLossAllowance1781480000000 } from '../../migrations/1781480000000-AddComputeLossAllowance.js';
import { CreateRefusedFlowComputeAndCreditLimitStates1781540000000 } from '../../migrations/1781540000000-CreateRefusedFlowComputeAndCreditLimitStates.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { FlowComputeRecord, UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import { type ComputeAttempt } from '../billableCompute.js';
import { UNCHARGED_TERMINAL_RUNS_SQL } from '../schedules/flowComputeSweep.schedule.js';
import { STOPPED_OVER_ALLOWANCE_SQL } from '../schedules/stoppedCompute.schedule.js';
import type { RefusedFlowCompute } from '../entities/refusedFlowCompute.entity.js';
import { FlowComputeChargeService, MAX_REFUSALS } from './flowComputeCharge.service.js';

const ORG = randomUUID();
let container: StartedTestContainer;
let ds: DataSource;
const migration = new AddFlowRunsComputeAttempts1781400000000();
const migrate = async (run: 'up' | 'down', on = ds.createQueryRunner()) => {
  try {
    await migration[run](on);
  } finally {
    await on.release();
  }
};

const allowance = async (run: 'up' | 'down') => {
  const on = ds.createQueryRunner();
  try {
    await new AddComputeLossAllowance1781480000000()[run](on);
  } finally {
    await on.release();
  }
};

beforeAll(async () => {
  container = await new GenericContainer('postgres:18-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf', POSTGRES_USER: 'kf', POSTGRES_PASSWORD: 'kf' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();
  ds = await new DataSource({ type: 'postgres', host: container.getHost(), port: container.getMappedPort(5432), username: 'kf', password: 'kf', database: 'kf' }).initialize();
  await ds.query(`CREATE TYPE run_status AS ENUM ('QUEUED','RUNNING','SUCCEEDED','FAILED','TIMED_OUT','CANCELLED')`);
  await ds.query(`CREATE TABLE "flow_runs" ("flowRunId" uuid, "organizationId" uuid, "flowId" uuid DEFAULT gen_random_uuid(), "status" run_status NOT NULL DEFAULT 'QUEUED', "attempt" int NOT NULL DEFAULT 1, "error" jsonb,
    "enqueuedAt" timestamptz NOT NULL DEFAULT now(), "startedAt" timestamptz, "finishedAt" timestamptz, "heartbeatAt" timestamptz, "enqueueNonce" text, "unwrittenNonce" text, "executionTargetAgentId" uuid,
    PRIMARY KEY ("flowRunId", "enqueuedAt")) PARTITION BY RANGE ("enqueuedAt")`);
  await ds.query(`CREATE TABLE "flow_runs_default" PARTITION OF "flow_runs" DEFAULT`);
  await ds.transaction((em) => new AddComputeChargedAtToFlowRuns1780470000000().up(em.queryRunner!));
  // For the migration of the refused runs.
  await ds.query(`CREATE TABLE "organizations" ("organizationId" uuid PRIMARY KEY)`);
  await ds.query(`CREATE TABLE "unsent_usage" ("body" jsonb NOT NULL)`);
  await ds.query(`CREATE TABLE "token_webhook_configs" ("organizationId" uuid PRIMARY KEY, "tokenSvcOrgId" text)`);
  await ds.query(`INSERT INTO "organizations" VALUES ($1)`, [ORG]);
  await ds.transaction((em) => new CreateRefusedFlowComputeAndCreditLimitStates1781540000000().up(em.queryRunner!));
  await migrate('up');
}, 120_000);
afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});
afterEach(() => ds.query(`DELETE FROM "flow_runs"`));

/** A run and what happens to it. Times are seconds; `ran` is how long the attempt has lasted when it ends. */
class Run {
  readonly id = randomUUID();
  private set = (values: string, params: unknown[] = []) => ds.query(`UPDATE "flow_runs" SET ${values} WHERE "flowRunId" = $1`, [this.id, ...params]);

  static async queued(onAgent = false, flowId: string = randomUUID(), organizationId = ORG): Promise<Run> {
    const run = new Run();
    await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId", "enqueueNonce", "executionTargetAgentId", "flowId") VALUES ($1, $2, gen_random_uuid(), $3, $4)`, [run.id, organizationId, onAgent ? randomUUID() : null, flowId]);
    return run;
  }
  async claimed(): Promise<this> {
    await this.set(`"status" = 'RUNNING', "startedAt" = now(), "heartbeatAt" = now(), "unwrittenNonce" = "enqueueNonce"`);
    return this;
  }
  /** Moves the beginning of the attempt into the past, on the clock of the worker and on that of the database. */
  private lasted = (seconds: number) =>
    this.set(`"startedAt" = "startedAt" - make_interval(secs => $2::int), "computeAttempts" = jsonb_set("computeAttempts", '{-1,start}', to_jsonb(("computeAttempts" -> -1 ->> 'start')::bigint - $2::int * 1000))`, [seconds]);
  async ends(ran: number, status = 'FAILED', error: unknown = { type: 'Error', message: 'x' }): Promise<void> {
    await this.lasted(ran);
    await this.set(`"status" = $2::run_status, "finishedAt" = now(), "error" = $3::jsonb`, [status, JSON.stringify(error)]);
  }
  /** The worker's `resetForRetry`. */
  async repeated(ran: number, kept?: number): Promise<void> {
    await this.lasted(ran);
    if (kept !== undefined) await this.set(`"keptComputeMs" = $2`, [kept * 1000]);
    await this.set(`"attempt" = "attempt" + 1, "status" = 'QUEUED', "startedAt" = NULL, "enqueueNonce" = gen_random_uuid()`);
  }
  /** The reaper's `revalidateAndRetry`. */
  async putBackByReaper(ran: number): Promise<void> {
    await this.lasted(ran);
    await this.set(`"attempt" = "attempt" + 1, "status" = 'QUEUED', "startedAt" = NULL, "enqueueNonce" = gen_random_uuid(), "unwrittenNonce" = NULL`);
  }
  /** The worker's `recordFirstWrite`. */
  writes = () => this.set(`"unwrittenNonce" = NULL, "wroteNonce" = "enqueueNonce"`);
  /** The same before a write that the reaper may repeat, such as a PUT. */
  writesHarmless = () => this.set(`"wroteNonce" = "enqueueNonce"`);
  /** Claimed, and lost by its worker, whose last sign of life was so many minutes ago. */
  async lost(minutesAgo = 0, ran = 60): Promise<void> {
    await this.lasted(ran);
    await this.set(`"startedAt" = "startedAt" - make_interval(mins => $2::int), "heartbeatAt" = "heartbeatAt" - make_interval(mins => $2::int)`, [minutesAgo]);
    await this.set(`"status" = 'FAILED', "finishedAt" = now(), "error" = '{"type": "worker_lost", "message": "x"}'`);
  }
  /** The worker's `recordStop`, when the signal comes. */
  isStopped = () => this.set(`"stoppedNonce" = "enqueueNonce"`);
  cancelledWhileWaiting = () => this.set(`"status" = 'CANCELLED', "finishedAt" = now()`);
  sql = (values: string) => this.set(values);
  attempts = async () => (await ds.query<Array<{ computeAttempts: ComputeAttempt[] | null }>>(`SELECT "computeAttempts" FROM "flow_runs" WHERE "flowRunId" = $1`, [this.id]))[0].computeAttempts;
}

const refusedRuns = {
  query: (sql: string, params: unknown[]) => ds.query(sql, params),
  delete: ({ flowRunId, organizationId }: RefusedFlowCompute) => ds.query(`DELETE FROM "refused_flow_compute" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [flowRunId, organizationId]),
} as unknown as Repository<RefusedFlowCompute>;

/** Charges a run as token-svc would, which keeps one event per idempotency key. */
function billing() {
  const debits = new Map<string, number>();
  const recordFlowCompute = jest.fn(({ flowRunId, durationMs }: FlowComputeRecord) => {
    const replayed = debits.has(flowRunId);
    if (!replayed) debits.set(flowRunId, Math.round(durationMs / 1000));
    return Promise.resolve({ blocks: 1, event: { id: flowRunId, replayed } });
  });
  const update = (_where: unknown, { computeChargedAt }: { computeChargedAt: Date }) => ds.query(`UPDATE "flow_runs" SET "computeChargedAt" = $2 WHERE "flowRunId" = $1`, [(_where as { flowRunId: string }).flowRunId, computeChargedAt]);
  const service = new FlowComputeChargeService(
    { update } as unknown as Repository<FlowRun>,
    { query: (sql: string, params: unknown[]) => ds.query(sql, params) } as unknown as Repository<FlowRun>,
    { recordFlowCompute } as unknown as UsageMetersService,
    { sendMessage: jest.fn() } as unknown as KFEventEmitterV2,
    refusedRuns,
  );
  return { charge: (run: Run) => service.chargeForRun(run.id, ORG), debit: (run: Run) => debits.get(run.id), recordFlowCompute };
}
async function chargeOf(run: Run): Promise<number | undefined> {
  const b = billing();
  await b.charge(run);
  return b.debit(run);
}
async function runWith(...repeated: number[]): Promise<Run> {
  const run = await Run.queued();
  for (const seconds of repeated) await (await run.claimed()).repeated(seconds);
  return run;
}

describe('the compute that a run is charged for', () => {
  it('is that of the longest of three attempts, also when the last one fails at once', async () => {
    const run = await runWith(10, 60);
    await (await run.claimed()).ends(5);
    expect(await chargeOf(run)).toBe(60);
  });

  it('is the longest of the first three and every further one in full', async () => {
    const run = await runWith(10, 60, 5, 7);
    await (await run.claimed()).ends(90, 'SUCCEEDED', null);
    expect(await chargeOf(run)).toBe(60 + 7 + 90);
  });

  it('is all work that was kept, and of what was repeated only the longest (D98)', async () => {
    const run = await Run.queued();
    await (await run.claimed()).repeated(60, 60);
    await (await run.claimed()).repeated(65, 60);
    await (await run.claimed()).ends(60, 'SUCCEEDED', null);
    expect(await run.attempts()).toMatchObject([{ kept: 60_000 }, { kept: 60_000 }, {}]);
    expect(await chargeOf(run)).toBe(180);
  });

  it('is its own for a run that somebody has started again: that is a new run and no attempt', async () => {
    const flow = randomUUID();
    const first = await Run.queued(false, flow);
    await (await first.claimed()).repeated(10, 4);
    await (await first.claimed()).ends(30);
    const again = await (await Run.queued(false, flow)).claimed();
    await again.ends(20, 'SUCCEEDED', null);
    expect([await chargeOf(first), await chargeOf(again)]).toEqual([34, 20]);
  });

  it('takes no more for kept than the attempt has computed, and only from the attempt that says it', async () => {
    const run = await Run.queued();
    await (await run.claimed()).repeated(10, 9000);
    await (await run.claimed()).repeated(20);
    await (await run.claimed()).ends(5);
    const [first, second] = (await run.attempts())!;
    expect(first.kept).toBe(first.ms);
    expect(second.kept).toBeUndefined();
    expect(await chargeOf(run)).toBe(10 + 20);
    expect(await ds.query(`SELECT "keptComputeMs" FROM "flow_runs" WHERE "flowRunId" = $1`, [run.id])).toEqual([{ keptComputeMs: null }]);
  });

  it('is that of a lost attempt up to its last sign of life, when it had begun to write (D96)', async () => {
    const now = await (await Run.queued()).claimed();
    await now.writes();
    await now.lost(30);
    expect(await now.attempts()).toMatchObject([{ ms: 60_000, wrote: true, lost: true }]);
    expect(await chargeOf(now)).toBe(60);

    const before = await (await Run.queued()).claimed();
    await before.writes();
    await before.repeated(10);
    await (await before.claimed()).lost();
    expect(await chargeOf(before)).toBe(60);
  });

  it('is that of a lost attempt that only made writes which can be repeated, however the reaper ends it (D96)', async () => {
    const failed = await (await Run.queued()).claimed();
    await failed.writesHarmless();
    await failed.lost();
    expect(await failed.attempts()).toMatchObject([{ ms: 60_000, wrote: true, lost: true }]);
    expect(await chargeOf(failed)).toBe(60);

    // The mark of the first attempt says nothing about the second.
    const repeated = await (await Run.queued()).claimed();
    await repeated.writesHarmless();
    await repeated.putBackByReaper(30);
    await (await repeated.claimed()).ends(5);
    expect(await repeated.attempts()).toMatchObject([{ attempt: 1, wrote: true, lost: true }, { attempt: 2 }]);
    expect((await repeated.attempts())!.map((a) => [a.free, a.wrote])).toEqual([
      [undefined, true],
      [undefined, undefined],
    ]);
    expect(await chargeOf(repeated)).toBe(30);
  });

  it('is that of a lost attempt of a runner that knows only the older mark', async () => {
    const run = await (await Run.queued()).claimed();
    await run.sql(`"unwrittenNonce" = NULL`);
    await run.lost();
    expect(await chargeOf(run)).toBe(60);
  });

  it('is that of a lost attempt when its flow was lost before, but not at the same moment (D96, D113)', async () => {
    const flow = randomUUID();
    const lose = async (minutesAgo: number, flowId = flow) => {
      const run = await (await Run.queued(false, flowId)).claimed();
      await run.lost(minutesAgo);
      return chargeOf(run);
    };
    expect([await lose(30), await lose(29), await lose(21)]).toEqual([undefined, undefined, undefined]);
    // Within 10 minutes of the one before, but not of the first.
    expect(await lose(19)).toBe(60);
    expect(await lose(0)).toBe(60);
    expect(await lose(0, randomUUID())).toBeUndefined();
    // Found late: it was the first.
    expect(await lose(45)).toBeUndefined();
  });

  it('looks for earlier losses in the run itself too, and not further back than 90 days', async () => {
    const run = await (await Run.queued()).claimed();
    await run.sql(`"heartbeatAt" = now() - interval '20 minutes'`);
    await run.putBackByReaper(0);
    await (await run.claimed()).lost();
    expect(await chargeOf(run)).toBe(60);

    for (const [days, charged] of [
      [89, 60],
      [91, undefined],
    ]) {
      const flow = randomUUID();
      const old = await (await Run.queued(false, flow)).claimed();
      await old.lost(60);
      await old.sql(`"enqueuedAt" = now() - interval '${days} days'`);
      const next = await (await Run.queued(false, flow)).claimed();
      await next.lost();
      expect(await chargeOf(next)).toBe(charged);
    }
  });

  it('finds earlier losses through their index, which other runs are not in', async () => {
    const flow = randomUUID();
    await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId", "flowId", "computeAttempts") SELECT gen_random_uuid(), $1, $2, '[{"attempt": 1, "ms": 5}]' FROM generate_series(1, 20000)`, [ORG, flow]);
    await (await (await Run.queued(false, flow)).claimed()).lost(30);
    await ds.query(`ANALYZE "flow_runs"`);
    const plan = JSON.stringify(await ds.query(`EXPLAIN (ANALYZE) SELECT FROM "flow_runs" r WHERE r."flowId" = '${flow}' AND r."computeAttempts" @> '[{"lost": true}]' AND r."enqueuedAt" > now() - interval '90 days'`));
    expect(plan).toMatch(/Index (Only )?Scan using flow_runs_default_lost/);
    expect(plan).toMatch(/actual[^)]*rows=1(\.00)? /);
  });

  it('leaves out what the platform lost, and does not count it as an attempt', async () => {
    const run = await runWith(10);
    await (await run.claimed()).putBackByReaper(300);
    await (await run.claimed()).repeated(60);
    await (await run.claimed()).ends(5);
    expect(await run.attempts()).toMatchObject([{ attempt: 1 }, { attempt: 2, lost: true }, { attempt: 3 }, { attempt: 4 }]);
    expect(await chargeOf(run)).toBe(60);
  });

  it('leaves out a last attempt that the platform lost, and is nothing when there was no other', async () => {
    const lost = { type: 'worker_lost', message: 'no heartbeat within 60s' };
    const second = await runWith(10);
    await (await second.claimed()).ends(300, 'FAILED', lost);
    expect(await chargeOf(second)).toBe(10);

    const only = await runWith();
    await (await only.claimed()).ends(300, 'FAILED', lost);
    expect(await chargeOf(only)).toBeUndefined();
  });

  it('does not take the error of a step for a loss', async () => {
    const run = await runWith();
    await (await run.claimed()).ends(60, 'FAILED', { type: 'worker_lost', message: 'x', details: { vertexId: 'v' } });
    expect(await chargeOf(run)).toBe(60);
  });

  it('counts a cancel in the second attempt, and one that comes before it begins', async () => {
    const during = await runWith(10);
    await (await during.claimed()).ends(20, 'CANCELLED', null);
    expect(await chargeOf(during)).toBe(20);

    const before = await runWith(10);
    await before.cancelledWhileWaiting();
    expect(await chargeOf(before)).toBe(10);
  });

  it('is nothing for a run that never began', async () => {
    const run = await runWith();
    await run.cancelledWhileWaiting();
    expect(await chargeOf(run)).toBeUndefined();
  });

  it('counts the attempt of an agent that is gone, up to its last sign of life, and no word of the agent makes it free', async () => {
    const gone = await (await Run.queued(true)).claimed();
    await gone.sql(`"heartbeatAt" = "startedAt" - interval '340 seconds'`);
    await gone.ends(400, 'FAILED', { type: 'agent_stale_heartbeat', message: 'x' });
    expect(await chargeOf(gone)).toBe(60);

    const claims = await (await Run.queued(true)).claimed();
    await claims.ends(60, 'FAILED', { type: 'worker_lost', message: 'x' });
    expect(await chargeOf(claims)).toBe(60);
  });

  it('is what the run shows, unless the clocks of the worker make that impossible', async () => {
    const uploads = await runWith();
    await uploads.claimed();
    await uploads.sql(`"startedAt" = "startedAt" - interval '60 seconds', "computeAttempts" = jsonb_build_array(jsonb_build_object('attempt', 1, 'start', floor(extract(epoch FROM now() - interval '90 seconds') * 1000)))`);
    await uploads.sql(`"status" = 'SUCCEEDED', "finishedAt" = now()`);
    expect(await chargeOf(uploads)).toBe(60);

    for (const finishedAt of [`now() - interval '1 day'`, `now() + interval '1 day'`]) {
      const run = await (await runWith()).claimed();
      await run.sql(`"computeAttempts" = jsonb_build_array(jsonb_build_object('attempt', 1, 'start', floor(extract(epoch FROM now() - interval '30 seconds') * 1000)))`);
      await run.sql(`"status" = 'SUCCEEDED', "finishedAt" = ${finishedAt}`);
      expect(await chargeOf(run)).toBe(30);
    }
  });

  it('is debited once by the event, the same event again and the sweep, at once and later, in the same amount', async () => {
    const run = await runWith(10, 60);
    await (await run.claimed()).ends(5);
    const b = billing();
    await Promise.all([b.charge(run), b.charge(run), b.charge(run)]);
    expect(new Set(b.recordFlowCompute.mock.calls.map(([body]) => body.durationMs)).size).toBe(1);
    expect(b.debit(run)).toBe(60);
    expect(await b.charge(run)).toBe('skipped_already_charged');
  });

  it('is found by the sweep when no event arrived, also for a run without a start, and a free one only once', async () => {
    const waiting = await runWith(10);
    await waiting.cancelledWhileWaiting();
    const free = await runWith();
    await (await free.claimed()).ends(60, 'FAILED', { type: 'worker_lost', message: 'x' });
    await (await runWith()).cancelledWhileWaiting();
    const picked = async () => (await ds.query<Array<{ flowRunId: string }>>(UNCHARGED_TERMINAL_RUNS_SQL, [10, 0, null, null, []])).map((r) => r.flowRunId);

    expect(await picked()).toEqual([waiting.id, free.id]);
    const b = billing();
    expect([await b.charge(waiting), await b.charge(free)]).toEqual(['charged', 'free_platform_fault']);
    expect(await picked()).toEqual([]);
  });
});

describe('a run that token-svc refuses', () => {
  const picked = async () => (await ds.query<Array<{ flowRunId: string }>>(UNCHARGED_TERMINAL_RUNS_SQL, [10, 0, null, null, []])).map((r) => r.flowRunId);
  /** Seconds until its next turn, null once there is none. */
  const wait = async (run: Run) => (await ds.query<Array<{ s: number | null }>>(`SELECT EXTRACT(EPOCH FROM "nextAttemptAt" - now())::float AS s FROM "refused_flow_compute" WHERE "flowRunId" = $1`, [run.id]))[0]?.s;
  const due = (run: Run) => ds.query(`UPDATE "refused_flow_compute" SET "nextAttemptAt" = now() - interval '1 second' WHERE "flowRunId" = $1`, [run.id]);
  const ended = async () => {
    const run = await (await Run.queued()).claimed();
    await run.ends(60);
    return run;
  };
  beforeEach(() => ['warn', 'error'].forEach((level) => jest.spyOn(Logger.prototype, level as 'warn').mockImplementation(() => undefined)));
  afterEach(() => jest.restoreAllMocks());

  it('waits longer after each refusal, up to a day, and is left alone after the last', async () => {
    const run = await ended();
    const b = billing();
    b.recordFlowCompute.mockRejectedValue(new NotFoundException());
    const waits: number[] = [];
    for (let n = 1; n < MAX_REFUSALS; n++) {
      expect(await picked()).toEqual([run.id]);
      expect(await b.charge(run)).toBe('refused_organization');
      waits.push(Math.round((await wait(run))! / 60));
      expect(await picked()).toEqual([]);
      await due(run);
    }
    expect(waits).toEqual([15, 30, 60, 120, 240, 480, 960, 1440, 1440]);

    await b.charge(run);
    expect(await wait(run)).toBeNull();
    expect(await picked()).toEqual([]);
    expect(b.recordFlowCompute).toHaveBeenCalledTimes(MAX_REFUSALS);

    // Without the row it has its turn again.
    await ds.query(`DELETE FROM "refused_flow_compute"`);
    expect(await picked()).toEqual([run.id]);
  });

  it('is charged at its next turn once token-svc takes it, and nothing of the refusal stays', async () => {
    const run = await ended();
    const b = billing();
    b.recordFlowCompute.mockRejectedValueOnce(new BadRequestException('meter is inactive'));
    expect(await b.charge(run)).toBe('refused_run');
    await due(run);
    expect(await b.charge(run)).toBe('charged');
    expect(b.debit(run)).toBe(60);
    expect(await wait(run)).toBeUndefined();
    expect(await picked()).toEqual([]);
  });
});

describe('the allowance for what is lost (D117)', () => {
  const HOUR = 3600;
  let org = randomUUID();
  beforeAll(async () => {
    await ds.query(`CREATE TABLE "platform_settings" ("key" text PRIMARY KEY, "value" text NOT NULL)`);
    await allowance('up');
  });
  afterAll(() => allowance('down'));
  beforeEach(() => {
    org = randomUUID();
  });
  afterEach(() => ds.query(`DELETE FROM "platform_settings"`));
  const claimed = async (flow?: string, of = org) => (await Run.queued(false, flow, of)).claimed();
  /** A run that is lost after so many minutes, of a flow of its own unless one is given. */
  const lost = async (minutes: number, flow?: string, of = org) => {
    const run = await claimed(flow, of);
    await run.lost(0, minutes * 60);
    return run;
  };
  /** The minutes that are charged for a run of this organization. */
  const charged = async (run: Run) => {
    const debits: number[] = [];
    const service = new FlowComputeChargeService(
      { update: jest.fn() } as unknown as Repository<FlowRun>,
      { query: (sql: string, params: unknown[]) => ds.query(sql, params) } as unknown as Repository<FlowRun>,
      { recordFlowCompute: ({ durationMs }: FlowComputeRecord) => (debits.push(durationMs), Promise.resolve({ blocks: 1, event: { id: 'x', replayed: false } })) } as unknown as UsageMetersService,
      { sendMessage: jest.fn() } as unknown as KFEventEmitterV2,
      refusedRuns,
    );
    await service.chargeForRun(run.id, org);
    return debits.length > 0 ? Math.round(debits[0] / 60_000) : 0;
  };

  it('is 600 minutes for all flows of an organization together, and what goes beyond is charged', async () => {
    const flow = randomUUID();
    const runs = [await lost(300, flow), await lost(200, flow), await lost(70), await lost(50), await lost(40)];
    expect([await charged(runs[0]), await charged(runs[1]), await charged(runs[2]), await charged(runs[3]), await charged(runs[4])]).toEqual([0, 0, 0, 20, 40]);
    // The usage record tells why.
    const [partly] = (await runs[3].attempts())!;
    expect(partly).toMatchObject({ lost: true, overAllowance: expect.closeTo(20 * 60_000, -4) as number });
    expect(partly.free).toBeUndefined();

    org = randomUUID();
    expect(await charged(await lost(500))).toBe(0);
  });

  it('is used up by the losses within one run too', async () => {
    const run = await claimed();
    await run.putBackByReaper(9 * HOUR);
    await run.claimed();
    await run.lost(0, 2 * HOUR);
    expect(await charged(run)).toBe(60);
  });

  it('is there again after 30 days', async () => {
    const old = await lost(600);
    expect(await charged(await lost(10))).toBe(10);
    await old.sql(`"computeAttempts" = jsonb_set("computeAttempts", '{0,seen}', to_jsonb((("computeAttempts" -> 0 ->> 'seen')::bigint - 30 * 86400000::bigint)))`);
    expect(await charged(await lost(10))).toBe(0);
  });

  it('is not used up by attempts that were charged anyway, nor by those that end because our worker is stopped', async () => {
    const wrote = await claimed();
    await wrote.writes();
    await wrote.lost(0, 10 * HOUR);
    expect(await charged(wrote)).toBe(600);

    const stopped = await claimed();
    await stopped.isStopped();
    await stopped.lost(0, 10 * HOUR);
    expect(await stopped.attempts()).toMatchObject([{ lost: true, free: true, stopped: true }]);
    expect([await charged(stopped), await charged(await lost(600))]).toEqual([0, 0]);

    // Used up. A stop of ours is free all the same, but only of the attempt that it ended.
    const again = await claimed();
    await again.isStopped();
    await again.putBackByReaper(HOUR);
    await again.claimed();
    await again.lost(0, HOUR / 2);
    expect(await again.attempts()).toMatchObject([{ free: true, stopped: true }, { overAllowance: expect.any(Number) as number }]);
    expect(await charged(again)).toBe(30);
  });

  it('does not matter to an attempt that our worker stopped before it had written: that is always free, and one that had written is charged', async () => {
    const flow = randomUUID();
    const before = await claimed(flow);
    await before.lost(30);
    const stopped = await claimed(flow);
    await stopped.isStopped();
    await stopped.lost();
    expect(await stopped.attempts()).toMatchObject([{ lost: true, free: true, stopped: true }]);
    expect(await charged(stopped)).toBe(0);

    for (const write of ['writes', 'writesHarmless'] as const) {
      const wrote = await claimed();
      await wrote[write]();
      await wrote.isStopped();
      await wrote.lost();
      expect(await wrote.attempts()).toEqual([expect.objectContaining({ wrote: true, stopped: true })]);
      expect(await charged(wrote)).toBe(1);
    }

    // What an earlier attempt of the run wrote is not what the stop has lost.
    const later = await claimed();
    await later.writes();
    await later.repeated(60);
    await later.claimed();
    await later.isStopped();
    await later.lost(0, 600);
    expect(await charged(later)).toBe(1);
  });

  it('does not make the next loss of the flow a second one', async () => {
    const flow = randomUUID();
    for (const write of [false, true]) {
      const stopped = await claimed(flow);
      if (write) await stopped.writes();
      await stopped.isStopped();
      await stopped.lost(60);
    }
    expect(await charged(await lost(10, flow))).toBe(0);
    // That one was a loss of the flow.
    await ds.query(`UPDATE "flow_runs" SET "computeAttempts" = jsonb_set("computeAttempts", '{0,seen}', to_jsonb(("computeAttempts" -> 0 ->> 'seen')::bigint - 3600000)) WHERE "flowId" = $1`, [flow]);
    expect(await charged(await lost(10, flow))).toBe(10);
  });

  it('is used up only by the part of a loss that was free', async () => {
    const old = await lost(590);
    expect(await charged(await lost(30))).toBe(20);
    await old.sql(`"computeAttempts" = jsonb_set("computeAttempts", '{0,seen}', to_jsonb((("computeAttempts" -> 0 ->> 'seen')::bigint - 30 * 86400000::bigint)))`);
    expect(await charged(await lost(595))).toBe(5);
  });

  it('is what the free minutes of stopped workers are held against, for the log', async () => {
    const stop = async (minutes: number, of: typeof org, wrote = false) => {
      const run = await claimed(undefined, of);
      if (wrote) await run.writes();
      await run.isStopped();
      await run.lost(0, minutes * 60);
      return run;
    };
    const [over, within, other] = [randomUUID(), randomUUID(), randomUUID()];
    for (let i = 0; i < 11; i++) await stop(60, over);
    for (let i = 0; i < 9; i++) await stop(60, within);
    // Charged, long ago, or no stop.
    await stop(600, within, true);
    await (await stop(600, within)).sql(`"computeAttempts" = jsonb_set("computeAttempts", '{0,seen}', '1000')`);
    await lost(700, undefined, other);
    const seen = () => ds.query<Array<{ organizationId: string }>>(STOPPED_OVER_ALLOWANCE_SQL);
    expect(await seen()).toEqual([{ organizationId: over, stops: 11, minutes: 660, allowance: 600 }]);
    await ds.query(`INSERT INTO "platform_settings" VALUES ('compute_loss_allowance_minutes', ' 500 ')`);
    expect((await seen()).map((r) => r.organizationId)).toEqual([over, within]);
    await ds.query(`UPDATE "platform_settings" SET "value" = 'many'`);
    expect(await seen()).toHaveLength(1);
  });

  it('says nothing of a stop in an attempt that came to its end', async () => {
    const run = await claimed();
    await run.isStopped();
    await run.ends(60, 'SUCCEEDED', null);
    expect(await run.attempts()).toEqual([{ attempt: 1, ms: expect.any(Number) as number, wrote: undefined }].map(({ wrote: _, ...a }) => a));
  });

  it.each([
    ['120', 30],
    [' 0 ', 150],
    ['', 0],
    ['-5', 0],
    ['many', 0],
  ])('is what the platform setting %j says, and 600 if that is no number', async (value, minutes) => {
    await ds.query(`INSERT INTO "platform_settings" VALUES ('compute_loss_allowance_minutes', $1)`, [value]);
    expect(await charged(await lost(150))).toBe(minutes);
  });

  it('is not used twice by losses at the same moment', async () => {
    const runs = await Promise.all(Array.from({ length: 8 }, () => claimed()));
    await Promise.all(runs.map((run) => run.lost(0, 3 * HOUR)));
    const all = await Promise.all(runs.map(charged));
    expect(all.reduce((a, b) => a + b, 0)).toBe(8 * 180 - 600);
  });

  it('is found through its index, and goes away alone', async () => {
    await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId", "computeAttempts") SELECT gen_random_uuid(), $1, '[{"attempt": 1, "ms": 5}]' FROM generate_series(1, 20000)`, [org]);
    await lost(30);
    await ds.query(`ANALYZE "flow_runs"`);
    const plan = JSON.stringify(await ds.query(`EXPLAIN SELECT FROM "flow_runs" r WHERE r."organizationId" = '${org}' AND r."computeAttempts" @> '[{"lost": true}]' AND r."enqueuedAt" > now() - interval '90 days'`));
    expect(plan).toMatch(/Index (Only )?Scan using flow_runs_default_orglost/);

    await allowance('down');
    expect(await charged(await lost(6000))).toBe(0);
    await allowance('up');
    await allowance('up');
    expect(await charged(await lost(60))).toBe(60);
  });
});

describe('a run from before the migration', () => {
  it('is charged as before, and one that was running then, for the attempt that ended after it', async () => {
    await migrate('down');
    const over = await runWith();
    await over.sql(`"status" = 'RUNNING', "startedAt" = now() - interval '40 seconds'`);
    await over.sql(`"status" = 'FAILED', "finishedAt" = now()`);
    const running = await runWith();
    await running.sql(`"status" = 'RUNNING', "startedAt" = now() - interval '50 seconds'`);
    await migrate('up');

    expect(await chargeOf(over)).toBe(40);
    await running.sql(`"status" = 'QUEUED', "attempt" = 2, "startedAt" = NULL`);
    await (await running.claimed()).ends(5);
    expect(await chargeOf(running)).toBe(50);
  });
});

describe('the migration', () => {
  const indexes = async () =>
    (
      await ds.query<Array<{ made: number; invalid: number }>>(
        `SELECT count(*)::int AS made, count(*) FILTER (WHERE NOT indisvalid)::int AS invalid FROM pg_index WHERE pg_get_indexdef(indexrelid) LIKE '%computeAttempts%' AND indrelid::regclass::text LIKE 'flow_runs%'`,
      )
    )[0];

  it('builds its indexes while runs go on, and goes on from where it was stopped', async () => {
    const all = await indexes();
    expect(all).toEqual({ made: 4, invalid: 0 });
    await migrate('down');
    expect(await indexes()).toEqual({ made: 0, invalid: 0 });
    const run = await Run.queued();

    // The first build waits for a run that is being written, and is stopped there. Other runs are written meanwhile.
    const [other, builder, writer] = [ds.createQueryRunner(), ds.createQueryRunner(), ds.createQueryRunner()];
    let written = false;
    const query = async (sql: string, params?: unknown[]): Promise<unknown> => {
      if (!sql.startsWith('CREATE INDEX CONCURRENTLY')) return builder.query(sql, params);
      await other.query('BEGIN');
      await other.query(`UPDATE "flow_runs" SET "attempt" = "attempt" WHERE "flowRunId" = $1`, [run.id]);
      await builder.query(`SET statement_timeout = '1500ms'`);
      const building = builder.query(sql);
      building.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await writer.query(`SET statement_timeout = '500ms'`);
      await writer.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId") VALUES (gen_random_uuid(), $1)`, [ORG]);
      written = true;
      return building;
    };
    await expect(migration.up({ query } as never)).rejects.toMatchObject({ code: '57014' });
    expect(written).toBe(true);
    await other.query('ROLLBACK');
    for (const runner of [other, builder, writer]) {
      await runner.query('RESET statement_timeout');
      await runner.release();
    }

    await migrate('up');
    expect(await indexes()).toEqual(all);
    await migrate('up');
    expect(await indexes()).toEqual(all);
    await (await run.claimed()).ends(5);
    expect(await chargeOf(run)).toBe(5);
  }, 60_000);
});
