/** Repeats of ADP against the real table of the deliveries (svc-1025-01). Run via `npm run test:int`. */
import { config as loadEnv } from 'dotenv';
loadEnv();

import type { Redis } from 'ioredis';
import { DataSource, type FindOneOptions, type Repository } from 'typeorm';
import { Flow, FlowRun, FlowVersion, Organization, RunStatusENUM, SecretRef, SignatureStrategyENUM, Trigger, TriggerKindENUM, uuidv7, WebhookDelivery } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import { AdpSharedSecretStrategy } from '../strategies/adpSharedSecret.strategy.js';
import type { TriggerSignatureService } from './triggerSignature.service.js';
import { WebhookDeliveryService } from './webhookDelivery.service.js';
import type { WebhookHandshakeService } from './webhookHandshake.service.js';
import type { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';
import { WebhookIngressService } from './webhookIngress.service.js';
import { WebhookReplayGuardService } from './webhookReplayGuard.service.js';

const SECRET = 'signing-secret';
const TAKEN = { vendorAnswer: { status: 202, body: { status: 'success', timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) as unknown } } };

describe('ADP deliveries — integration', () => {
  let ds: DataSource;
  let ids: { organizationId: string; flowId: string };
  let triggerId: string;
  let ingress: WebhookIngressService;
  const node = { id: '', data: { componentId: 'adp.adp_trigger', event_types: ['New Hire'] } };
  const enqueue = jest.fn((input: { flowRunId: string }) => Promise.resolve({ flowRunId: input.flowRunId, status: RunStatusENUM.QUEUED, enqueuedAt: new Date() }));
  const strategy = new AdpSharedSecretStrategy();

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
    const { organizationId } = await ds.getRepository(Organization).save({ name: 'adp', slug: `adp-${uuidv7()}` });
    const { flowId } = await ds.getRepository(Flow).save({ organizationId, name: 'adp', isActive: true });
    ids = { organizationId, flowId };
    const published = { flowVersionId: 'fv', data: { nodes: [node] } };
    const one = <T extends object>(row: object) => ({ findOne: () => Promise.resolve(row) }) as unknown as Repository<T>;
    ingress = new WebhookIngressService(
      { findOne: async (options: FindOneOptions<Trigger>) => ({ ...(await ds.getRepository(Trigger).findOne(options)), signingSecretRefId: 'ref' }) } as unknown as Repository<Trigger>,
      ds.getRepository(Trigger),
      one<SecretRef>({ secretRefId: 'ref' }),
      one<Flow>({ flowId, standardFields: { deletedDate: null }, publishedVersionId: 'fv' }),
      one<FlowVersion>(published),
      ds.getRepository(FlowRun),
      {} as VaultClient,
      { resolve: () => Promise.resolve(SECRET) } as unknown as SecretRefService,
      { enqueue } as unknown as RunsEnqueueService,
      { verify: (_id: SignatureStrategyENUM, args: Parameters<typeof strategy.verify>[0]) => strategy.verify(args) } as unknown as TriggerSignatureService,
      new WebhookDeliveryService(ds.getRepository(WebhookDelivery)),
      { sendMessage: () => Promise.resolve() } as unknown as KFEventEmitterV2,
      // Without Redis: the table decides alone.
      new WebhookReplayGuardService({ set: () => Promise.reject(new Error('down')), get: () => Promise.reject(new Error('down')), eval: () => Promise.reject(new Error('down')) } as unknown as Redis),
      {} as WebhookHandshakeService,
      { ignore: () => Promise.resolve() } as unknown as WebhookIgnoredEvents,
    );
  });
  afterAll(async () => {
    const { organizationId } = ids;
    await ds.getRepository(WebhookDelivery).delete({ organizationId });
    await ds.getRepository(Trigger).delete({ organizationId });
    await ds.getRepository(Flow).delete({ organizationId });
    await ds.getRepository(Organization).delete({ organizationId });
    await ds.destroy();
  });
  const newTrigger = async () => {
    node.id = uuidv7();
    const config = { signatureStrategy: SignatureStrategyENUM.ADP_SHARED_SECRET, signatureHeader: 'X-Adp-Signature', timestampHeader: null };
    ({ triggerId } = await ds.getRepository(Trigger).save({ ...ids, vertexId: node.id, kind: TriggerKindENUM.WEBHOOK, enabled: true, config } as Partial<Trigger>));
  };
  beforeEach(async () => {
    enqueue.mockClear();
    await newTrigger();
  });

  /** As ADP sends it: `attempt` changes what ADP writes anew each time. */
  const deliver = (attempt: number, { messageId = '0x:41', code = 'worker.hire', key = SECRET, inMessageOnly = false } = {}) => {
    const meta = { messageId, orgID: 'ORG', attempts: attempt, webhookAuditTrailID: `audit_${attempt}`, messageSentTime: `2026-12-23T10:0${attempt % 10}:00.000Z` };
    const events = [{ eventID: 'e1', eventNameCode: { codeValue: code } }];
    const rawBody = Buffer.from(JSON.stringify({ meta, message: { events }, ...(inMessageOnly ? {} : { events }) }));
    return ingress.ingress({ flowId: ids.flowId, triggerId, rawBody, headers: { authorization: `Bearer ${key}` }, query: {}, sourceIp: null, userAgent: null });
  };
  const daysPass = (days: number) => ds.query(`UPDATE "webhook_deliveries" SET "receivedAt" = "receivedAt" - make_interval(days => $2) WHERE "triggerId" = $1`, [triggerId, days]);

  it('ten repeats start one run, also days later, and each is answered as ADP wants it', async () => {
    for (let attempt = 1; attempt <= 10; attempt++) expect(await deliver(attempt)).toEqual(TAKEN);
    await daysPass(80);
    expect(await deliver(11)).toEqual(TAKEN);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('events that are in `message` only, as ADP sends them, start a run (runner-212-03)', async () => {
    expect(await deliver(1, { inMessageOnly: true })).toEqual(TAKEN);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('without a usable id, ten repeats start one run as well', async () => {
    for (let attempt = 1; attempt <= 10; attempt++) expect(await deliver(attempt, { messageId: 'x'.repeat(500) })).toEqual(TAKEN);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('two ids with the same content start two runs, and so does one id at two triggers', async () => {
    await deliver(1, { messageId: '0x:41' });
    await deliver(1, { messageId: '0x:42' });
    expect(enqueue).toHaveBeenCalledTimes(2);
    await newTrigger();
    await deliver(1, { messageId: '0x:41' });
    expect(enqueue).toHaveBeenCalledTimes(3);
  });

  it('a repeat after a failure of ours is not lost', async () => {
    enqueue.mockRejectedValueOnce(new Error('the database is away'));
    await expect(deliver(1)).rejects.toThrow('the database is away');
    expect(await deliver(2)).toEqual(TAKEN);
    expect(await deliver(3)).toEqual(TAKEN);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('while the run of the first is not made yet, a repeat is refused and not confirmed', async () => {
    let made = (): void => undefined;
    enqueue.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => (made = resolve));
      return { flowRunId: input.flowRunId, status: RunStatusENUM.QUEUED, enqueuedAt: new Date() };
    });
    const first = deliver(1);
    await expect(deliver(2)).rejects.toMatchObject({ status: 409 });
    made();
    expect(await first).toEqual(TAKEN);
  });

  it('who does not have the secret cannot use up an id', async () => {
    await expect(deliver(1, { key: 'wrong' })).rejects.toMatchObject({ status: 401 });
    await deliver(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('an event that is not selected is confirmed, and starts a run once it is', async () => {
    expect(await deliver(1, { code: 'worker.rehire' })).toEqual({ vendorAnswer: { ...TAKEN.vendorAnswer, status: 200 } });
    expect(enqueue).not.toHaveBeenCalled();
    expect(await deliver(2)).toEqual(TAKEN);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('an event whose type cannot be read is refused, not confirmed as one that is not selected', async () => {
    const send = (body: object) => ingress.ingress({ flowId: ids.flowId, triggerId, rawBody: Buffer.from(JSON.stringify(body)), headers: { authorization: `Bearer ${SECRET}` }, query: {}, sourceIp: null, userAgent: null });
    for (const body of [{ meta: { messageId: '0x:41' }, payload: {} }, { message: { items: [] } }, { events: [{ name: 'worker.hire' }] }]) await expect(send(body)).rejects.toMatchObject({ status: 422 });
    expect(await ds.getRepository(WebhookDelivery).findBy({ triggerId, organizationId: ids.organizationId })).toEqual(Array(3).fill(expect.objectContaining({ result: 'BAD_REQUEST', status: 422 })));
    expect(await send({})).toMatchObject({ vendorAnswer: { status: 200 } });
    // It comes again once the type can be read.
    expect(await deliver(2)).toEqual(TAKEN);
  });
});
