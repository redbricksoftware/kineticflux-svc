/** Runtime and connector calls: what svc counts at the token service, from real rows of svc's own database. */
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { DataSource } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../src/entities.js';
import { UsageRetryProcessor, type UsageRetryJobData } from '../../src/runEvents/processors/usage-retry.processor.js';
import { RunEventsConsumerService } from '../../src/runEvents/services/runEventsConsumer.service.js';
import { RefusedFlowCompute } from '../../src/runs/entities/refusedFlowCompute.entity.js';
import { FlowComputeSweepSchedule } from '../../src/runs/schedules/flowComputeSweep.schedule.js';
import { FlowComputeChargeService } from '../../src/runs/services/flowComputeCharge.service.js';
import { UsageMetersService } from '../../src/token-svc/services/usageMeters.service.js';
import { clientOf, closeDatabases, configOf, deployed, meterEventsOf, newOrganization, rows, svcDatabase } from './kit.js';

const client = clientOf(deployed);
let ds: DataSource;
const MINUTE = 60_000;

beforeAll(async () => {
  ds = await new DataSource({ type: 'postgres', url: svcDatabase, entities: ENTITIES }).initialize();
});
afterAll(async () => {
  await ds.destroy();
  await closeDatabases();
});

const meters = () => new UsageMetersService(client, configOf(deployed));
const charges = () => new FlowComputeChargeService(ds.getRepository(FlowRun), ds.getRepository(FlowRun), meters(), { sendMessage: () => Promise.resolve() } as never, ds.getRepository(RefusedFlowCompute));
const sweep = (service = charges()) => new FlowComputeSweepSchedule(ds.getRepository(FlowRun), service, { addInterval: () => undefined } as never, ds.getRepository(FlowRun));

/** An organization that svc has, and the token service only if `known`. */
async function organization(known = true): Promise<string> {
  const id = known ? await newOrganization(client) : randomUUID();
  await ds.query(`INSERT INTO "organizations" ("organizationId", "name", "slug") VALUES ($1::uuid, 'contract', $1::text)`, [id]);
  return id;
}

async function endedRun(orgId: string, ms: number): Promise<string> {
  const [{ flowId }] = await ds.query<Array<{ flowId: string }>>(`INSERT INTO "flows" ("organizationId", "name") VALUES ($1, 'contract') RETURNING "flowId"`, [orgId]);
  const ended = new Date(Date.now() - 10 * MINUTE);
  const [{ flowRunId }] = await ds.query<Array<{ flowRunId: string }>>(
    `INSERT INTO "flow_runs" ("organizationId", "flowId", "status", "triggeredBy", "priorityTier", "flowSnapshot", "startedAt", "finishedAt") VALUES ($1, $2, 'SUCCEEDED', 'MANUAL_UI', 'DEFAULT', '{}', $3, $4) RETURNING "flowRunId"`,
    [orgId, flowId, new Date(ended.getTime() - ms), ended],
  );
  return flowRunId;
}
const uncharged = async (orgId: string): Promise<number> => {
  const [{ count }] = await ds.query<Array<{ count: number }>>(`SELECT COUNT(*)::int AS "count" FROM "flow_runs" WHERE "organizationId" = $1 AND "computeChargedAt" IS NULL`, [orgId]);
  return count;
};

describe('the runtime of a run', () => {
  it.each([
    [1, '1000000'],
    [5 * MINUTE, '1000000'],
    [5 * MINUTE + 1, '2000000'],
    [16 * MINUTE, '4000000'],
  ])('of %i ms is counted in started blocks of five minutes', async (ms, quantity) => {
    const orgId = await organization();
    const run = await endedRun(orgId, ms);
    expect(await charges().chargeForRun(run, orgId)).toBe('charged');
    expect(await meterEventsOf(deployed, orgId)).toMatchObject([{ slug: 'flow-compute', quantity_micro: quantity, billable: true, idempotency_key: run }]);
    expect(await uncharged(orgId)).toBe(0);
  });

  it('is counted once, also when svc stopped before it had noted that, and the sweep leaves nothing', async () => {
    const orgId = await organization();
    const runs = await Promise.all([endedRun(orgId, MINUTE), endedRun(orgId, MINUTE), endedRun(orgId, MINUTE)]);
    await charges().chargeForRun(runs[0], orgId);
    await ds.query(`UPDATE "flow_runs" SET "computeChargedAt" = NULL WHERE "flowRunId" = $1`, [runs[0]]);
    await Promise.all([sweep().runOnce(), sweep().runOnce()]);
    expect(await uncharged(orgId)).toBe(0);
    expect((await meterEventsOf(deployed, orgId)).map((e) => e.idempotency_key).sort()).toEqual([...runs].sort());
  });
});

describe('a run that the token service refuses', () => {
  const setMeter = (isActive: boolean) => rows(deployed.database, `UPDATE meters SET is_active = $1 WHERE slug = 'flow-compute'`, [isActive]);
  const refusals = (orgId: string) => ds.getRepository(RefusedFlowCompute).findBy({ organizationId: orgId });
  /** A pass whose attempts are counted. */
  const pass = async () => {
    const service = charges();
    const attempts = jest.spyOn(service, 'chargeForRun');
    await sweep(service).runOnce();
    return attempts.mock.calls.length;
  };
  afterEach(() => ds.query(`UPDATE "flow_runs" SET "computeChargedAt" = now() WHERE "computeChargedAt" IS NULL`));

  it('for an unknown organization is tried once for all its runs in a pass, and each waits then', async () => {
    const orgId = await organization(false);
    const known = await organization();
    await endedRun(orgId, MINUTE);
    await endedRun(orgId, MINUTE);
    await endedRun(known, MINUTE);
    expect(await pass()).toBe(2);
    expect(await uncharged(known)).toBe(0);
    expect(await pass()).toBe(1);
    expect(await pass()).toBe(0);
    expect(await refusals(orgId)).toHaveLength(2);

    // Once it is set up, the runs are counted at their next turn.
    await client.adminPost('/v1/admin/organizations', { id: orgId, name: 'late' });
    await ds.query(`UPDATE "refused_flow_compute" SET "nextAttemptAt" = now() - interval '1 second'`);
    await pass();
    expect(await uncharged(orgId)).toBe(0);
    expect(await refusals(orgId)).toEqual([]);
    expect(await meterEventsOf(deployed, orgId)).toHaveLength(2);
  });

  it('for a meter that is switched off waits', async () => {
    const orgId = await organization();
    await endedRun(orgId, MINUTE);
    await setMeter(false);
    try {
      expect(await pass()).toBe(1);
      expect(await pass()).toBe(0);
      expect(await refusals(orgId)).toMatchObject([{ refusals: 1, lastRefusal: expect.any(String) as unknown }]);
    } finally {
      await setMeter(true);
    }
  });

  it('for a hard cap waits too', async () => {
    const orgId = await organization();
    // The event that would reach the cap is refused, not the one after it.
    await client.adminPost(`/v1/admin/organizations/${orgId}/meter-caps`, { meterSlug: 'flow-compute', window: 'DAY', hardCap: '2', enforceHardCap: true });
    const [first, second] = [await endedRun(orgId, MINUTE), await endedRun(orgId, MINUTE)];
    expect(await charges().chargeForRun(first, orgId)).toBe('charged');
    expect(await charges().chargeForRun(second, orgId)).toBe('refused_run');
    expect(await pass()).toBe(0);
    expect(await meterEventsOf(deployed, orgId)).toHaveLength(1);
  });

  it('is counted when only the meters were missing, which are made then', async () => {
    const orgId = await organization();
    const run = await endedRun(orgId, MINUTE);
    await rows(deployed.database, `UPDATE meters SET slug = 'renamed-' || id WHERE slug = 'flow-compute'`);
    expect(await charges().chargeForRun(run, orgId)).toBe('charged');
    expect(await meterEventsOf(deployed, orgId)).toMatchObject([{ slug: 'flow-compute', idempotency_key: run }]);
  });
});

describe('the calls of connectors', () => {
  it('are counted once each, and are free', async () => {
    const orgId = await organization();
    const runId = randomUUID();
    const calls = [1, 2].map((callSeq) => ({ connectorSlug: 'slack', method: 'POST', endpoint: '/chat.postMessage', statusCode: 200, occurredAt: new Date().toISOString(), vertexId: 'step', callSeq }));
    const jobs = (RunEventsConsumerService.prototype as unknown as { connectorUsageJobs: (...args: unknown[]) => UsageRetryJobData[] }).connectorUsageJobs(calls, orgId, runId);
    const refused: unknown[] = [];
    const processor = new UsageRetryProcessor(client, {} as never, { insertRejection: (r: unknown) => Promise.resolve(void refused.push(r)) } as never, {} as never, meters());
    for (const data of [...jobs, ...jobs]) await processor.process({ data: JSON.parse(JSON.stringify(data)) as UsageRetryJobData, attemptsMade: 0, opts: { attempts: 6 }, timestamp: Date.now() } as Job<UsageRetryJobData>);
    expect(refused).toEqual([]);
    const events = await meterEventsOf(deployed, orgId);
    expect(events).toHaveLength(2);
    expect(events).toMatchObject([1, 2].map((n) => ({ slug: 'connector-calls', quantity_micro: '1000000', billable: false, idempotency_key: `${runId}:step:${n}`, dimensions: { connectorSlug: 'slack', statusCode: 200, flowRunId: runId } })));
  });
});
