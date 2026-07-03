import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Flow, FlowRun, Organization, PermissionENUM, RunTriggerENUM, Trigger, TriggerKindENUM, type FlowGraph } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { SchedulePollerService } from '../../src/triggers/services/schedulePoller.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';

/**
 * End-to-end scheduled-trigger lifecycle against a real Postgres (svc_test).
 * This is the cross-package check that catches runner-pin staleness
 * (feedback_svc-runner-pin-stale-hides-new-components): the whole chain only
 * works if svc's pinned runner build exposes the `generic.schedule_trigger`
 * manifest AND TriggerSyncService + SchedulePollerService agree on the
 * componentId and config shape.
 *
 * Flow:
 *   1. PATCH /flows with a structured `generic.schedule_trigger` vertex
 *      (FLAT node.data — the shape add_trigger / the canvas inspector write).
 *      TriggerSyncService.rebuildForFlow mints a `triggers` row, kind=SCHEDULE,
 *      with a seeded nextFireAt (compiled cron + per-org floor of 900s).
 *   2. POST /publish — sets flow.publishedVersionId (the poller's fire gate).
 *   3. Force nextFireAt <= now (a real schedule would wait until 09:00).
 *   4. SchedulePollerService.runOnce() — one poll cycle: claims the due trigger
 *      atomically, inserts a FlowRun (triggeredBy=SCHEDULE) in the claim txn,
 *      advances nextFireAt past now. Exactly-once even under the live interval tick.
 *   5. Assert exactly one flow_runs row with triggeredBy=SCHEDULE.
 *
 * Vault is mocked (a schedule needs no secret, but VaultPolicyProvisioner runs
 * on bootstrap, so the client must be stubbed like the webhook suite does).
 */
describe('Scheduled trigger sync + poll (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let user: BootstrappedUser;
  let poller: SchedulePollerService;

  function makeScheduleGraph(vertexId: string): FlowGraph {
    return {
      nodes: [
        {
          id: vertexId,
          type: 'component',
          position: { x: 0, y: 0 },
          // FLAT structured-schedule fields = the schedule component's declared
          // inputs, exactly as add_trigger and the generic node inspector write
          // them. NO `mode` key (not a declared input → UNKNOWN_INPUT on save;
          // TriggerSyncService defaults absent mode to 'structured').
          // daily@09:00 → cron "0 9 * * *", a 24h gap that clears the 900s floor.
          data: {
            componentId: 'generic.schedule_trigger',
            frequency: 'daily',
            atTime: '09:00',
            timezone: 'America/New_York',
          },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  function makeSecondsScheduleGraph(vertexId: string): FlowGraph {
    return {
      nodes: [
        {
          id: vertexId,
          type: 'component',
          position: { x: 0, y: 0 },
          // Sub-minute: frequency='seconds', interval=30 → 6-field cron
          // "*/30 * * * * *". Requires the org floor lowered to <=30s.
          data: {
            componentId: 'generic.schedule_trigger',
            frequency: 'seconds',
            interval: 30,
            timezone: 'UTC',
          },
        },
      ] as FlowGraph['nodes'],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn(() => Promise.resolve()),
        read: jest.fn(() => Promise.resolve('')),
        delete: jest.fn(() => Promise.resolve()),
        writePolicy: jest.fn(() => Promise.resolve()),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    poller = module.get(SchedulePollerService);
    org = await seedOrgAndFlow(ds);
    user = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH]);
  }, 60_000);

  afterAll(async () => {
    if (org) {
      // FlowRun + Trigger before the org delete (which cascades flow_versions);
      // then the bootstrapped user last (flow_versions FK its createdByUserId).
      await ds.getRepository(FlowRun).delete({ organizationId: org.org.organizationId });
      await ds.getRepository(Trigger).delete({ organizationId: org.org.organizationId });
      await deleteSeededOrg(ds, org.org.organizationId);
    }
    if (user) await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  it('PATCH mints a SCHEDULE trigger with nextFireAt; publish + poll fires exactly one run', async () => {
    const vertexId = `sched-${Date.now()}-1`;

    // 1. PATCH the draft with a structured schedule vertex → triggerSync mints the row.
    await request(httpServer(app))
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ data: makeScheduleGraph(vertexId) })
      .expect(200);

    const trigger = await ds.getRepository(Trigger).findOneOrFail({
      where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, vertexId },
    });
    expect(trigger.kind).toBe(TriggerKindENUM.SCHEDULE);
    expect(trigger.enabled).toBe(true);
    expect(trigger.nextFireAt).toBeInstanceOf(Date);

    // 2. Publish — the poller only fires triggers on a flow with publishedVersionId.
    await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/publish`).set('Authorization', `Bearer ${user.accessToken}`).expect(200);

    const published = await ds.getRepository(Flow).findOneOrFail({ where: { flowId: org.flow.flowId, organizationId: org.org.organizationId } });
    expect(published.publishedVersionId).toBeTruthy();

    // 3. Force the trigger due (a real daily@09:00 schedule would wait).
    await ds.getRepository(Trigger).update({ triggerId: trigger.triggerId }, { nextFireAt: new Date(Date.now() - 1000) });

    // 4. One poll cycle. The atomic claim advances nextFireAt past `now`, so the
    //    concurrent live interval tick (every ~10s) can fire it at most once total.
    await poller.runOnce(new Date());

    // 5. Exactly one scheduled run for this flow.
    const runs = await ds.getRepository(FlowRun).find({
      where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, triggeredBy: RunTriggerENUM.SCHEDULE },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0].triggerId).toBe(trigger.triggerId);

    // 6. nextFireAt advanced into the future (no immediate re-fire next tick).
    const afterFire = await ds.getRepository(Trigger).findOneOrFail({ where: { triggerId: trigger.triggerId } });
    expect(afterFire.nextFireAt!.getTime()).toBeGreaterThan(Date.now());
  }, 30_000);

  it('a sub-minute (30s) schedule is accepted under a lowered floor and fires one run', async () => {
    // Platform admin lowered this org's floor to 30s (the system hard floor).
    await ds.getRepository(Organization).update({ organizationId: org.org.organizationId }, { runsMinScheduleIntervalSeconds: 30 });

    const vertexId = `sched-sec-${Date.now()}`;

    // PATCH a flow carrying frequency='seconds' — exercises the bumped runner
    // pin's new dropdown option (catches runner-pin staleness) + the seconds
    // compile path + the lowered floor in compileAndSeedSchedule.
    await request(httpServer(app))
      .patch(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({ data: makeSecondsScheduleGraph(vertexId) })
      .expect(200);

    const trigger = await ds.getRepository(Trigger).findOneOrFail({
      where: { organizationId: org.org.organizationId, flowId: org.flow.flowId, vertexId },
    });
    expect(trigger.kind).toBe(TriggerKindENUM.SCHEDULE);
    expect((trigger.config as { cron?: string }).cron).toBe('*/30 * * * * *');
    expect(trigger.nextFireAt).toBeInstanceOf(Date);

    // Publish, force due, run one poll cycle.
    await request(httpServer(app)).post(`/organizations/${org.org.organizationId}/flows/${org.flow.flowId}/publish`).set('Authorization', `Bearer ${user.accessToken}`).expect(200);
    await ds.getRepository(Trigger).update({ triggerId: trigger.triggerId }, { nextFireAt: new Date(Date.now() - 1000) });
    await poller.runOnce(new Date());

    // Exactly one run for THIS trigger (the suite's first test left a run on a
    // different trigger, so scope by triggerId).
    const runs = await ds.getRepository(FlowRun).find({ where: { organizationId: org.org.organizationId, triggerId: trigger.triggerId } });
    expect(runs).toHaveLength(1);
    expect(runs[0].triggeredBy).toBe(RunTriggerENUM.SCHEDULE);

    // nextFireAt advanced to the next :00/:30 second mark (within ~30s, in the future).
    const afterFire = await ds.getRepository(Trigger).findOneOrFail({ where: { triggerId: trigger.triggerId } });
    expect(afterFire.nextFireAt!.getTime()).toBeGreaterThan(Date.now());
  }, 30_000);
});
