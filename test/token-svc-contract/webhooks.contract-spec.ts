/**
 * Webhooks: the real service sends them, over HTTP, to svc's own route, guard, alerts and
 * notifications on svc's own database. svc is on a private address here, which the token
 * service calls because WEBHOOK_ALLOWED_HOSTS names it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo, Server } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import express, { type Request } from 'express';
import { DataSource } from 'typeorm';
import { Alert, RoleMembership, User } from '@kineticflux/shared-dto';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { ENTITIES } from '../../src/entities.js';
import { AlertService } from '../../src/alerts/services/alerts.service.js';
import { NotificationService } from '../../src/notifications-center/services/notification.service.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { KFEventEmitterV2 } from '../../src/shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../src/shared/shared.constants.js';
import { TokenWebhookController } from '../../src/token-svc/controllers/token-webhook.controller.js';
import { TokenWebhookConfig } from '../../src/token-svc/entities/token-webhook-config.entity.js';
import { clientOf, closeDatabases, newOrganization, deployed, svcDatabase, until } from './kit.js';

const client = clientOf(deployed);
const secret = randomBytes(32).toString('hex');
const answers: number[] = [];
const emitted: unknown[][] = [];
const mails: unknown[] = [];
let ds: DataSource;
let app: INestApplication;
let base: string;

beforeAll(async () => {
  ds = await new DataSource({ type: 'postgres', url: svcDatabase, entities: ENTITIES }).initialize();
  const events = { emit: (name: string, payload: unknown) => emitted.push([name, payload]), sendMessage: () => Promise.resolve() };
  const notifications = new NotificationService(
    ds.getRepository(Notification),
    ds.getRepository(Notification),
    ds.getRepository(RoleMembership),
    ds.getRepository(User),
    events as never,
    { publish: () => Promise.resolve() } as never,
    { send: (mail: unknown) => Promise.resolve(void mails.push(mail)) } as never,
  );
  const moduleRef = await Test.createTestingModule({
    controllers: [TokenWebhookController],
    providers: [
      { provide: AlertService, useValue: new AlertService(ds.getRepository(Alert), ds, events as never) },
      { provide: NotificationService, useValue: notifications },
      { provide: KFEventEmitterV2, useValue: events },
      { provide: SHARED_REDIS_CLIENT, useValue: { set: () => Promise.resolve('OK') } },
      { provide: getRepositoryToken(TokenWebhookConfig, 'read'), useValue: { findOne: () => Promise.resolve({ alertWebhookSecretRefId: 'a', billingWebhookSecretRefId: 'b' }) } },
      { provide: SecretRefService, useValue: { resolve: () => Promise.resolve(secret) } },
    ],
  }).compile();
  app = moduleRef.createNestApplication({ bodyParser: false });
  // As in main.ts.
  app.use(express.json({ verify: (req, _res, buf) => void ((req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf)) }));
  app.use((_req: unknown, res: express.Response, next: () => void) => {
    res.on('finish', () => answers.push(res.statusCode));
    next();
  });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as AddressInfo).port}`;
  await client.adminPost('/v1/admin/credit/peg', { creditValueMicroCents: '1000000', effectiveFrom: '2020-01-01T00:00:00.000Z' });
});
afterAll(async () => {
  await app.close();
  await ds.destroy();
  await closeDatabases();
});
beforeEach(() => void (answers.length = emitted.length = mails.length = 0));

/** An organization in both, whose webhooks come to svc, with one user who looks after its budget. */
async function organization(): Promise<string> {
  const id = await newOrganization(client);
  await ds.query(`INSERT INTO "organizations" ("organizationId", "name", "slug") VALUES ($1::uuid, 'contract', $1::text)`, [id]);
  const [{ userId }] = await ds.query<Array<{ userId: string }>>(`INSERT INTO "users" ("emailOrUserName", "name", "notificationPreferences") VALUES ($1, 'Contract', '{"emailEnabled":true}') RETURNING "userId"`, [`${id}@example.com`]);
  const [{ roleId }] = await ds.query<Array<{ roleId: string }>>(`INSERT INTO "roles" ("name") VALUES ('Budget') RETURNING "roleId"`);
  await ds.query(`INSERT INTO "permissions" ("name", "permissionENUM") SELECT 'Budget', 'ORG_BUDGET_MANAGE' WHERE NOT EXISTS (SELECT 1 FROM "permissions" WHERE "permissionENUM" = 'ORG_BUDGET_MANAGE')`);
  await ds.query(`INSERT INTO "role_permissions" ("roleId", "permissionId") SELECT $1, "permissionId" FROM "permissions" WHERE "permissionENUM" = 'ORG_BUDGET_MANAGE' LIMIT 1`, [roleId]);
  await ds.query(`INSERT INTO "role_memberships" ("roleId", "userId", "organizationId") VALUES ($1, $2, $3)`, [roleId, userId, id]);
  await client.adminPut(`/v1/admin/organizations/${id}/webhooks`, {
    alertWebhookUrl: `${base}/webhooks/token-svc/${id}/alert`,
    alertWebhookSecret: secret,
    billingWebhookUrl: `${base}/webhooks/token-svc/${id}/billing`,
    billingWebhookSecret: secret,
  });
  return id;
}
/** Uses `credits` credits, at one cent each: a thousand tokens of output of this model cost a cent. */
const use = (orgId: string, credits: number) =>
  client.adminPost('/v1/admin/usage', { orgId, name: 'contract', occurredAt: new Date().toISOString(), llm: 'anthropic', model: 'claude-sonnet-5-6', inputTokens: '0', outputTokens: String(credits * 1_000), idempotencyKey: randomUUID() });
const alertsOf = (orgId: string) =>
  ds.query<Array<{ kind: string; severity: string; title: string; sourceId: string; impact: Record<string, unknown> }>>(
    `SELECT "kind"::text, "severity"::text, "title", "sourceId", "impact" FROM "alerts" WHERE "organizationId" = $1 ORDER BY "createdAt"`,
    [orgId],
  );

const notificationsOf = (orgId: string) => ds.query<Array<{ type: string; title: string }>>(`SELECT "type"::text, "title" FROM "notifications" WHERE "organizationId" = $1 ORDER BY "createdAt"`, [orgId]);
/** The alerts, once there are `count` of them. */
const alertsWhen = (orgId: string, count: number) =>
  until(
    () => alertsOf(orgId),
    (alerts) => alerts.length >= count,
    10_000,
  );
const limitCredits = async (orgId: string, policy: Record<string, unknown>) => {
  await client.adminPatch(`/v1/admin/organizations/${orgId}/credit/policy`, policy);
  await client.adminPut(`/v1/admin/organizations/${orgId}/credit/metering`, { metered: true, reason: 'contract' });
};

it('a host that WEBHOOK_ALLOWED_HOSTS does not name is refused', async () => {
  const orgId = await newOrganization(client);
  await expect(client.adminPut(`/v1/admin/organizations/${orgId}/webhooks`, { alertWebhookUrl: 'http://localhost:3000/webhooks', alertWebhookSecret: secret })).rejects.toMatchObject({ status: 400 });
});

describe('alerts', () => {
  afterEach(() => expect(answers.filter((status) => status !== 200)).toEqual([]));

  it('for 80 percent of the credits, then for all of them', async () => {
    const orgId = await organization();
    await limitCredits(orgId, { allotmentCredits: '1000', thresholdPercents: [80] });
    await use(orgId, 850);
    expect(await alertsWhen(orgId, 1)).toMatchObject([{ kind: 'BUDGET_THRESHOLD_WARNING', severity: 'WARNING', title: '80% of the credits of this period are used' }]);
    await use(orgId, 300);
    expect((await alertsWhen(orgId, 2))[1]).toMatchObject({ kind: 'BUDGET_THRESHOLD_CUTOFF', severity: 'CRITICAL' });
    expect(await notificationsOf(orgId)).toMatchObject([{ type: 'CREDIT_THRESHOLD' }, { type: 'CREDIT_CUTOFF' }]);
    expect(mails).toHaveLength(2);
  });

  it('for the limit of a day', async () => {
    const orgId = await organization();
    await limitCredits(orgId, { allotmentCredits: '100000', thresholdPercents: [], dailyCutoffCredits: '100' });
    await use(orgId, 150);
    expect(await alertsWhen(orgId, 1)).toMatchObject([{ kind: 'BUDGET_THRESHOLD_CUTOFF', severity: 'CRITICAL', title: 'The daily credit limit is reached, AI usage is stopped until 00:00 UTC' }]);
    expect(await notificationsOf(orgId)).toMatchObject([{ type: 'CREDIT_CUTOFF' }]);
  });

  it('for the caps of a meter', async () => {
    const orgId = await organization();
    const meterSlug = `contract-${randomUUID()}`;
    await client.adminPost('/v1/admin/meters', { slug: meterSlug, displayName: 'Contract', unit: 'piece', aggregation: 'SUM' });
    await client.adminPost(`/v1/admin/organizations/${orgId}/meter-caps`, { meterSlug, window: 'MONTH', softCap: '10', hardCap: '20', thresholdPercents: [] });
    const count = (quantity: string) => client.adminPost('/v1/admin/meter-events', { orgId, meterSlug, quantity, occurredAt: new Date().toISOString(), idempotencyKey: randomUUID() });
    await count('12');
    expect(await alertsWhen(orgId, 1)).toMatchObject([{ kind: 'BUDGET_THRESHOLD_WARNING', severity: 'WARNING' }]);
    await count('8');
    expect((await alertsWhen(orgId, 2))[1]).toMatchObject({ kind: 'BUDGET_THRESHOLD_CUTOFF', severity: 'CRITICAL' });
    expect(await notificationsOf(orgId)).toHaveLength(2);
  });

  it('sent again make no second alert, notification or mail', async () => {
    const orgId = await organization();
    await limitCredits(orgId, { allotmentCredits: '1000', thresholdPercents: [80] });
    await use(orgId, 850);
    await alertsWhen(orgId, 1);
    const [delivery] = (
      await until(
        () => client.adminGet<{ items: Array<{ id: string; status: string }> }>(`/v1/admin/organizations/${orgId}/webhooks/deliveries`),
        ({ items }) => items[0]?.status === 'DELIVERED',
        10_000,
      )
    ).items;
    // The same event, signed anew.
    for (let i = 0; i < 2; i++) await client.adminPost(`/v1/admin/organizations/${orgId}/webhooks/deliveries/${delivery.id}/replay`, {});
    expect(answers).toEqual([200, 200, 200]);
    expect(await alertsOf(orgId)).toHaveLength(1);
    expect(await notificationsOf(orgId)).toHaveLength(1);
    expect(mails).toHaveLength(1);
  });

  it('a test is confirmed and makes no alert', async () => {
    const orgId = await organization();
    expect(await client.adminPost(`/v1/admin/organizations/${orgId}/webhooks/test`, {})).toMatchObject({ delivered: true });
    expect(await alertsOf(orgId)).toEqual([]);
  });
});

it('the export of a month reaches svc once', async () => {
  const orgId = await organization();
  const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  await client.adminPost(`/v1/admin/organizations/${orgId}/billing-export/run?period=${lastMonth}`, {});
  await until(
    () => Promise.resolve(emitted),
    (events) => events.length > 0,
    10_000,
  );
  expect(emitted).toMatchObject([
    ['token_webhook.billing.received', { organizationId: orgId, currency: 'USD', totalCents: '0', eventCount: '0', period: { start: expect.stringContaining(lastMonth) as unknown }, lineItemsUrl: expect.any(String) as unknown }],
  ]);
  expect(answers).toEqual([200]);
});
