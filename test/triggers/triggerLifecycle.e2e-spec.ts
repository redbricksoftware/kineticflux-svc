import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { Flow, type FlowGraph, PermissionENUM, Role, RoleENUM, RoleMembership, Trigger, TriggerDisabledReasonENUM, TriggerKindENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { GlobalExceptionFilter } from '../../src/exception.filter.js';
import { FlowWithTriggerSecretsDTO } from '../../src/flows/dto/flowWithTriggerSecrets.dto.js';
import { TRIGGER_POLL_QUEUE } from '../../src/triggers/services/triggerPollScheduler.service.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from '../helpers/seedFixtures.js';
import { prodValidationPipe } from '../helpers/validationPipe.js';

/**
 * A step has one Trigger row, and the published version runs on it: only what goes
 * live may change it, and what the product switched off comes back with the step or
 * the flow (svc-056-01, 058-01, 081-01, 117-01, 117-02).
 */
describe('Triggers of a flow from creation to restore (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let org: SeededFixture;
  let editor: BootstrappedUser;
  let admin: BootstrappedUser;
  let base: string;

  const step = (id: string, data: object) => ({ id, type: 'component', position: { x: 0, y: 0 }, data });
  const hook = (requireSignature: boolean) => step('hook', { componentId: 'generic.webhook_trigger', requireSignature });
  const daily = (atTime: string) => step('daily', { componentId: 'generic.schedule_trigger', frequency: 'daily', atTime, timezone: 'UTC' });
  const graph = (...nodes: object[]) => ({ nodes, edges: [], viewport: { x: 0, y: 0, zoom: 1 } }) as unknown as FlowGraph;

  const as = (user: BootstrappedUser, method: 'post' | 'patch' | 'delete', path: string) => request(httpServer(app))[method](path).set('Authorization', `Bearer ${user.accessToken}`);
  const create = async (...nodes: object[]) =>
    jsonBody<FlowWithTriggerSecretsDTO>(
      await as(editor, 'post', base)
        .send({ name: 'Flow', data: graph(...nodes) })
        .expect(201),
    );
  const save = (flowId: string, ...nodes: object[]) =>
    as(editor, 'patch', `${base}/${flowId}`)
      .send({ data: graph(...nodes) })
      .expect(200);
  const publish = (flowId: string) => as(editor, 'post', `${base}/${flowId}/publish`).expect(200);
  const triggers = async (flowId: string): Promise<Record<string, Trigger>> => Object.fromEntries((await ds.getRepository(Trigger).find({ where: { flowId, organizationId: org.org.organizationId } })).map((t) => [t.vertexId, t]));
  const until = async (what: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await what()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('did not happen');
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({ write: jest.fn(() => Promise.resolve()), read: jest.fn(() => Promise.resolve('')), delete: jest.fn(() => Promise.resolve()), writePolicy: jest.fn(() => Promise.resolve()) })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = module.get(DataSource);
    org = await seedOrgAndFlow(ds);
    base = `/organizations/${org.org.organizationId}/flows`;
    editor = await bootstrapTestUser(ds, org.org.organizationId, module.get(JwtService), [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_PUBLISH, PermissionENUM.FLOW_DELETE]);
    admin = await bootstrapPlatformUser(ds, module.get(JwtService), [PermissionENUM.PLATFORM_ADMIN]);
    // PlatformAdminGuard asks the database, not the token.
    const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.PLATFORM_ADMIN });
    await ds.getRepository(RoleMembership).insert({ userId: admin.user.userId, organizationId: null, roleId, isActive: true });
  }, 60_000);

  afterAll(async () => {
    if (org) {
      await ds.getRepository(Trigger).delete({ organizationId: org.org.organizationId });
      await deleteSeededOrg(ds, org.org.organizationId);
    }
    if (editor) await deleteBootstrappedUser(ds, editor);
    if (admin) await ds.getRepository(RoleMembership).delete({ userId: admin.user.userId });
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app.close();
  });

  it('a flow made from a graph has its triggers at once, and so has a copy, each with its own secrets', async () => {
    const flow = await create(hook(true), daily('09:00'));
    expect(flow.triggerSecrets?.hook.signingSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(await triggers(flow.flowId)).toMatchObject({ hook: { enabled: true }, daily: { enabled: true, config: { cron: '0 9 * * *' } } });

    const copy = jsonBody<FlowWithTriggerSecretsDTO>(await as(editor, 'post', `${base}/${flow.flowId}/duplicate`).expect(201));
    expect(copy.triggerSecrets?.hook.signingSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(copy.triggerSecrets?.hook.signingSecret).not.toBe(flow.triggerSecrets?.hook.signingSecret);
    await publish(copy.flowId);
    expect(await triggers(copy.flowId)).toMatchObject({ hook: { enabled: true }, daily: { enabled: true, config: { cron: '0 9 * * *' } } });
  });

  it('a draft changes nothing about the live triggers until it is published, and a revert brings them back', async () => {
    const flow = await create(hook(true), daily('09:00'));
    const { publishedVersionId } = jsonBody<{ publishedVersionId: string }>(await publish(flow.flowId));
    const live = await triggers(flow.flowId);

    await save(flow.flowId, hook(false), step('second', { componentId: 'generic.webhook_trigger', requireSignature: false }));
    const { second, ...unchanged } = await triggers(flow.flowId);
    expect(second).toMatchObject({ enabled: true });
    for (const id of ['hook', 'daily']) {
      const { enabled, config, nextFireAt, triggerId } = live[id];
      expect(unchanged[id]).toMatchObject({ enabled, config, nextFireAt, triggerId });
    }
    expect(unchanged.daily.enabled).toBe(true);

    await publish(flow.flowId);
    expect(await triggers(flow.flowId)).toMatchObject({
      hook: { enabled: true, config: { signatureStrategy: 'API_KEY' } },
      daily: { enabled: false, disabledReason: TriggerDisabledReasonENUM.VERTEX_REMOVED },
    });

    await ds.getRepository(Trigger).update({ triggerId: live.daily.triggerId }, { nextFireAt: new Date(0) });
    await as(editor, 'post', `${base}/${flow.flowId}/revert/${publishedVersionId}`).expect(200);
    const back = await triggers(flow.flowId);
    expect(back).toMatchObject({
      hook: { triggerId: live.hook.triggerId, config: { signatureStrategy: 'HMAC_SHA256' } },
      daily: { triggerId: live.daily.triggerId, enabled: true, disabledReason: null },
      second: { enabled: false },
    });
    expect(back.daily.nextFireAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('a trigger that a person switched off stays off when its step goes and comes back', async () => {
    const flow = await create(hook(false));
    const { hook: row } = await triggers(flow.flowId);
    await as(editor, 'patch', `${base}/${flow.flowId}/triggers/${row.triggerId}`).send({ enabled: false }).expect(200);
    await save(flow.flowId, daily('09:00'));
    await publish(flow.flowId);
    await save(flow.flowId, hook(false));
    await publish(flow.flowId);
    expect((await triggers(flow.flowId)).hook).toMatchObject({ enabled: false, disabledReason: null });
  });

  it('a restored flow has the triggers that it had, except one that a person switched off', async () => {
    const flow = await create(hook(false), daily('09:00'));
    const { hook: row } = await triggers(flow.flowId);
    await as(editor, 'patch', `${base}/${flow.flowId}/triggers/${row.triggerId}`).send({ enabled: false }).expect(200);

    await as(editor, 'delete', `${base}/${flow.flowId}`).expect(204);
    await until(async () => (await triggers(flow.flowId)).daily.disabledReason === TriggerDisabledReasonENUM.FLOW_DELETED);
    await as(admin, 'post', `/admin/organizations/${org.org.organizationId}/flows/${flow.flowId}/restore`).expect(200);
    await until(async () => (await triggers(flow.flowId)).daily.enabled);
    expect(await triggers(flow.flowId)).toMatchObject({ daily: { disabledReason: null }, hook: { enabled: false, disabledReason: null } });
    expect((await ds.getRepository(Flow).findOneByOrFail({ flowId: flow.flowId, organizationId: org.org.organizationId })).publishedVersionId).toBe(flow.publishedVersionId);
  });

  // svc-957-01: Nest could not tell what to inject, @Optional() hid it, and Redis learned of nothing before the next start.
  it('the polls of a trigger follow each change at once', async () => {
    const organizationId = org.org.organizationId;
    const flow = await create(hook(false));
    const repo = ds.getRepository(Trigger);
    // No API creates such a trigger yet.
    const { triggerId } = await repo.save(repo.create({ organizationId, flowId: flow.flowId, vertexId: 'queue', kind: TriggerKindENUM.POLLING, enabled: false, config: { pollIntervalMs: 60_000 } }));
    const every = async () => (await app.get<Queue>(getQueueToken(TRIGGER_POLL_QUEUE), { strict: false }).getJobScheduler(triggerId))?.every;
    const url = `${base}/${flow.flowId}/triggers/${triggerId}`;
    const patch = (enabled: boolean) => as(editor, 'patch', url).send({ enabled }).expect(200);

    await patch(true);
    expect(await every()).toBe(60_000);
    await repo.update({ triggerId, organizationId }, { config: { pollIntervalMs: 120_000 } });
    await patch(true);
    expect(await every()).toBe(120_000);
    await patch(false);
    expect(await every()).toBeUndefined();

    await patch(true);
    await as(editor, 'delete', `${base}/${flow.flowId}`).expect(204);
    await until(async () => (await every()) === undefined);
    await as(admin, 'post', `/admin/organizations/${organizationId}/flows/${flow.flowId}/restore`).expect(200);
    await until(async () => (await every()) === 120_000);

    await as(editor, 'delete', url).expect(204);
    expect(await every()).toBeUndefined();
  });
});
