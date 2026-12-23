/** The claim of an accepted webhook against a real Postgres (svc-1007-01). Run via `npm run test:int`. */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { DataSource, type Repository } from 'typeorm';
import { Flow, Organization, Trigger, TriggerKindENUM, uuidv7, WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { type ClaimAcceptedArgs, WebhookDeliveryService } from './webhookDelivery.service.js';

describe('WebhookDeliveryService.claimAccepted — integration', () => {
  const WINDOW_MS = 300_000;
  let ds: DataSource;
  let repo: Repository<WebhookDelivery>;
  let service: WebhookDeliveryService;
  let organizationId: string;
  let flowId: string;
  let triggerId: string;

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux',
      entities: ENTITIES,
    }).initialize();
    repo = ds.getRepository(WebhookDelivery);
    service = new WebhookDeliveryService(repo);
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'claim', slug: `claim-${uuidv7()}` }));
    ({ flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'claim', isActive: true }));
  });
  afterAll(async () => {
    await repo.delete({ organizationId });
    await ds.getRepository(Trigger).delete({ organizationId });
    await ds.getRepository(Flow).delete({ organizationId });
    await ds.getRepository(Organization).delete({ organizationId });
    await ds.destroy();
  });
  beforeEach(async () => {
    ({ triggerId } = await ds.getRepository(Trigger).save({ organizationId, flowId, vertexId: uuidv7(), kind: TriggerKindENUM.WEBHOOK, enabled: true, config: {} } as Partial<Trigger>));
  });

  const claim = (bodyHash: string | null, vendorEventId: string | null, more: Partial<ClaimAcceptedArgs> = {}) =>
    service.claimAccepted({ organizationId, triggerId, flowId, bodyHash, vendorEventId, status: 202, sourceIp: null, userAgent: null, sigHeader: null, eventType: null, dedupWindowMs: WINDOW_MS, ...more });
  const won = async (...args: Parameters<typeof claim>): Promise<string> => {
    const result = await claim(...args);
    if (!result.won) throw new Error('not won');
    return result.webhookDeliveryId;
  };
  const daysPass = (days: number) => ds.query(`UPDATE "webhook_deliveries" SET "receivedAt" = "receivedAt" - make_interval(days => $2) WHERE "triggerId" = $1`, [triggerId, days]);

  it.each([
    ['the body is another', 'body-2'],
    ['the body is the same', 'body-1'],
    ['the address keeps no hash of the body', null],
  ])('an event that has its run is known 80 days later: %s', async (_name, laterBody) => {
    const run = uuidv7();
    await service.attachRunToClaim(await won(laterBody === null ? null : 'body-1', 'evt-1'), run, 5);
    await daysPass(80);
    expect(await claim(laterBody, 'evt-1')).toEqual({ won: false, prior: expect.objectContaining({ flowRunId: run }) as unknown });
    expect(await repo.countBy({ triggerId })).toBe(1);
  });

  it('another event with the same body starts a run once the window for the body has passed, and is known from then on', async () => {
    await service.attachRunToClaim(await won('body-1', 'evt-1'), uuidv7(), 5);
    expect((await claim('body-1', 'evt-2')).won).toBe(false);
    await daysPass(1);
    await service.attachRunToClaim(await won('body-1', 'evt-2'), uuidv7(), 5);
    await daysPass(1);
    expect((await claim('body-1', 'evt-2')).won).toBe(false);
    // And the first one still is.
    expect((await claim('body-1', 'evt-1')).won).toBe(false);
    expect((await claim('body-3', 'evt-1')).won).toBe(false);
  });

  it('without an id only the body counts, for the window', async () => {
    await service.attachRunToClaim(await won('body-1', null), uuidv7(), 5);
    expect((await claim('body-1', null)).won).toBe(false);
    await daysPass(1);
    expect((await claim('body-1', null)).won).toBe(true);
    expect((await claim(null, null)).won).toBe(true);
    expect((await claim(null, null)).won).toBe(true);
  });

  it('the same id at another trigger is another event', async () => {
    await won('body-1', 'evt-1');
    ({ triggerId } = await ds.getRepository(Trigger).save({ organizationId, flowId, vertexId: uuidv7(), kind: TriggerKindENUM.WEBHOOK, enabled: true, config: {} } as Partial<Trigger>));
    expect((await claim('body-1', 'evt-1')).won).toBe(true);
  });

  it('an event that got no run can come again at once', async () => {
    await service.releaseClaim(await won('body-1', 'evt-1'), { result: WebhookDeliveryResultENUM.ERROR, status: 500, latencyMs: 5 });
    expect((await claim('body-2', 'evt-1')).won).toBe(true);
  });

  it.each([['body-1'], ['body-2'], [null]])('an event whose server stopped before the run was made can come again after the window, for the same run (%s)', async (laterBody) => {
    const first = await won(laterBody === null ? null : 'body-1', 'evt-1');
    expect(await claim(laterBody, 'evt-1')).toMatchObject({ won: false, prior: { webhookDeliveryId: first, flowRunId: null } });
    await daysPass(1);
    const results = await Promise.all(Array.from({ length: 5 }, () => claim(laterBody, 'evt-1')));
    // Each may try, for the run has one id and is made once.
    expect(new Set(results.map((r) => r.won && r.flowRunId)).size).toBe(1);
    expect(results[0]).toMatchObject({ won: true, webhookDeliveryId: first });
  });

  it('whoever takes over after the server stopped gets the id of the run that it may have made (svc-1007-01)', async () => {
    const first = await claim('body-1', 'evt-1');
    if (!first.won) throw new Error('not won');
    expect(first.flowRunId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const again = await claim('body-2', 'evt-1', { dedupWindowMs: 1 });
    expect(again).toEqual(first);
    // One that failed after another has made the run does not undo it.
    await service.attachRunToClaim(first.webhookDeliveryId, first.flowRunId, 5);
    await service.releaseClaim(first.webhookDeliveryId, { result: WebhookDeliveryResultENUM.ERROR, status: 500, latencyMs: 5 });
    expect(await repo.findOneByOrFail({ webhookDeliveryId: first.webhookDeliveryId, organizationId })).toMatchObject({ result: 'ACCEPTED', flowRunId: first.flowRunId });
  });

  it('a body that comes again after the window has a run of its own', async () => {
    const [one, two] = [await claim('body-1', null, { dedupWindowMs: 1 }), await new Promise((resolve) => setTimeout(resolve, 20)).then(() => claim('body-1', null, { dedupWindowMs: 1 }))];
    if (!one.won || !two.won) throw new Error('not won');
    expect(two.webhookDeliveryId).toBe(one.webhookDeliveryId);
    expect(two.flowRunId).not.toBe(one.flowRunId);
  });

  it('of many at the same moment one wins', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => claim(`body-${i % 4}`, 'evt-1')));
    expect(results.filter((r) => r.won)).toHaveLength(1);
    expect(await repo.countBy({ triggerId })).toBe(1);
  });

  it('another error of the database is not taken for a repeat', async () => {
    await expect(claim('body-1', 'evt-1', { organizationId: uuidv7() })).rejects.toThrow(/foreign key/);
  });
});
