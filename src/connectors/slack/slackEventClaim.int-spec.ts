/**
 * Integration tests for the Slack delivery-claim state machine (roulette 1-4),
 * against a real Postgres testcontainer.
 *
 * The unit spec drives `ds.query` through a hand-written stand-in that MODELS
 * the PK conflict, the takeover predicate and the completion column. That
 * proves the controller's decisions given those semantics — and nothing about
 * whether Postgres agrees with them. Two of this repo's own bugs lived exactly
 * in that gap (SVC-BUG-NUL: a lock key with a literal NUL that a mocked query
 * accepted and Postgres rejected; a 23505 guard for a constraint that could
 * never fire), so the statements are exercised here for real:
 *
 *  - `ON CONFLICT … DO NOTHING RETURNING` yields a row ONLY to the inserter.
 *  - `now() - $3::interval` accepts the interval as a bound TEXT parameter —
 *    a cast Postgres has to make, not the fake.
 *  - The takeover UPDATE's predicate is the arbiter, so two racing retries
 *    cannot both take an abandoned claim over.
 *
 * The REAL controller is driven end-to-end (real signatures, real SQL); only
 * the repos, Vault and the enqueue are doubles.
 */
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource, Repository } from 'typeorm';
import { createHmac, randomUUID } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Trigger, TriggerKindENUM, StandardFields, Organization, Flow } from '@kineticflux/shared-dto';
import type { Relation } from 'typeorm';
import { SlackEventsTriggerController } from './slack-events-trigger.controller.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { VendorWebhookDeliveries } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';

const SIGNING_SECRET = 'int-signing-secret-1234567890abcd';
const ORG_ID = randomUUID();
const TRIGGER_ID = randomUUID();
const FLOW_ID = randomUUID();
const VERTEX_ID = 'vertex-slack-int';

let container: StartedTestContainer;
let ds: DataSource;

beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withExposedPorts(5432)
    .withEnvironment({ POSTGRES_DB: 'kf_test', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'password' })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  ds = new DataSource({
    type: 'postgres',
    host: container.getHost(),
    port: container.getMappedPort(5432),
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    entities: [],
    logging: false,
  });
  await ds.initialize();

  // Schema as the migrations leave it: composite PK (svc-15-F2) + the
  // completion column added by AddSlackProcessedEventsEnqueuedAt.
  await ds.query(`
    CREATE TABLE "slack_processed_events" (
      "triggerId"    uuid        NOT NULL,
      "eventId"      text        NOT NULL,
      "processedAt"  TIMESTAMPTZ NOT NULL DEFAULT now(),
      "enqueuedAt"   TIMESTAMPTZ,
      PRIMARY KEY ("triggerId", "eventId")
    )
  `);
}, 180_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

beforeEach(async () => {
  await ds.query('DELETE FROM "slack_processed_events"');
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function triggerRow(): Trigger {
  return {
    triggerId: TRIGGER_ID,
    organizationId: ORG_ID,
    flowId: FLOW_ID,
    vertexId: VERTEX_ID,
    kind: TriggerKindENUM.WEBHOOK,
    name: null,
    enabled: true,
    config: { sessionKeyStrategy: 'THREAD', eventTypes: ['app_mention', 'message'] },
    signingSecretRefId: randomUUID(),
    pollingSecretRefId: null,
    lastTriggeredAt: null,
    nextFireAt: null,
    standardFields: {} as unknown as StandardFields,
    organization: {} as unknown as Relation<Organization>,
    flow: {} as unknown as Relation<Flow>,
    signingSecretRef: null,
    pollingSecretRef: null,
  };
}

/** `eventId`: what is claimed, which names the message. */
function body(eventId: string): string {
  return JSON.stringify({
    type: 'event_callback',
    team_id: 'T_INT',
    event_id: eventId,
    authorizations: [{ user_id: 'U_BOT' }],
    event: { type: 'app_mention', user: 'U_HUMAN', channel: 'C_INT', ts: eventId.split(':')[3], text: 'hello', channel_type: 'channel' },
  });
}

interface Harness {
  deliver: (eventId: string) => Promise<unknown>;
  enqueue: jest.Mock;
  /**
   * Parks the NEXT enqueue until released, so a racing delivery is guaranteed
   * to observe the claim while its owner is genuinely still in flight. Without
   * this the mocked enqueue completes before the racer's first round trip and
   * the race under test never happens.
   */
  parkNextEnqueue: () => { release: () => void; started: Promise<void> };
}

/** A controller wired to the REAL DataSource; everything else is a double. */
function makeHarness(): Harness {
  const enqueue = jest.fn().mockResolvedValue({ flowRunId: randomUUID() });
  const controller = new SlackEventsTriggerController(
    { findOne: jest.fn().mockResolvedValue(triggerRow()) } as unknown as Repository<Trigger>,
    { update: jest.fn().mockResolvedValue({ affected: 1 }) } as unknown as Repository<Trigger>,
    { resolve: jest.fn().mockResolvedValue(SIGNING_SECRET) } as unknown as SecretRefService,
    { enqueue } as unknown as RunsEnqueueService,
    ds,
    { filterSettings: (t: Trigger) => Promise.resolve(t.config), accepted: jest.fn(), ignore: jest.fn(), failed: jest.fn() } as unknown as VendorWebhookDeliveries,
  );

  return {
    enqueue,
    parkNextEnqueue: (): { release: () => void; started: Promise<void> } => {
      let release!: () => void;
      let markStarted!: () => void;
      const parked = new Promise<void>((r) => (release = r));
      const started = new Promise<void>((r) => (markStarted = r));
      enqueue.mockImplementationOnce(async () => {
        markStarted();
        await parked;
        return { flowRunId: randomUUID() };
      });
      return { release: () => release(), started };
    },
    deliver: (eventId: string): Promise<unknown> => {
      const raw = body(eventId);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = `v0=${createHmac('sha256', SIGNING_SECRET).update(`v0:${ts}:${raw}`, 'utf8').digest('hex')}`;
      const req = { rawBody: Buffer.from(raw, 'utf8'), headers: {} } as unknown as RawBodyRequest<Request>;
      return controller.ingress(TRIGGER_ID, req, sig, ts);
    },
  };
}

async function claimRow(eventId: string): Promise<{ enqueuedAt: Date | null } | undefined> {
  const rows = await ds.query<Array<{ enqueuedAt: Date | null }>>('SELECT "enqueuedAt" FROM "slack_processed_events" WHERE "triggerId" = $1 AND "eventId" = $2', [TRIGGER_ID, eventId]);
  return rows[0];
}

/** Backdates a claim so the takeover window has genuinely elapsed. */
async function backdate(eventId: string, interval: string): Promise<void> {
  await ds.query(`UPDATE "slack_processed_events" SET "processedAt" = now() - $3::interval WHERE "triggerId" = $1 AND "eventId" = $2`, [TRIGGER_ID, eventId, interval]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Slack delivery claim against real Postgres', () => {
  it('claims, enqueues, and confirms — the row ends CONFIRMED', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:HAPPY';

    await expect(h.deliver(eventId)).resolves.toBeUndefined();

    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect((await claimRow(eventId))?.enqueuedAt).toBeInstanceOf(Date);
  });

  it('a retry after a confirmed claim is answered 200 with no second run', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:DUP';

    await h.deliver(eventId);
    await expect(h.deliver(eventId)).resolves.toBeUndefined();

    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it('a retry while the claim is UNCONFIRMED gets 503 — the interval cast is real Postgres, not a fake', async () => {
    // The takeover predicate binds '2 minutes' as a TEXT parameter and casts it
    // with $3::interval. A malformed literal would throw HERE, not in the unit
    // spec's stand-in.
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:INFLIGHT';

    // Claim it and leave it unconfirmed, exactly as a delivery still inside
    // enqueue() (or one whose process died) would.
    await ds.query('INSERT INTO "slack_processed_events" ("triggerId","eventId") VALUES ($1,$2)', [TRIGGER_ID, eventId]);

    await expect(h.deliver(eventId)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(h.enqueue).not.toHaveBeenCalled();
    // Nothing was consumed: the claim is untouched and still unconfirmed.
    expect((await claimRow(eventId))?.enqueuedAt).toBeNull();
  });

  it('takes over a claim abandoned past the window and runs it', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:TAKEOVER';

    await ds.query('INSERT INTO "slack_processed_events" ("triggerId","eventId") VALUES ($1,$2)', [TRIGGER_ID, eventId]);
    await backdate(eventId, '10 minutes');

    await expect(h.deliver(eventId)).resolves.toBeUndefined();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect((await claimRow(eventId))?.enqueuedAt).toBeInstanceOf(Date);
  });

  it('does NOT take over a CONFIRMED claim, however old it is', async () => {
    // Negative control for the takeover: age alone must never re-run a
    // delivery whose run already exists, or the 2h retention window would
    // become a duplicate-run window.
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:OLD_CONFIRMED';

    await ds.query('INSERT INTO "slack_processed_events" ("triggerId","eventId","enqueuedAt") VALUES ($1,$2, now())', [TRIGGER_ID, eventId]);
    await backdate(eventId, '10 minutes');

    await expect(h.deliver(eventId)).resolves.toBeUndefined();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('two racing retries cannot BOTH take over one abandoned claim', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:RACE';

    await ds.query('INSERT INTO "slack_processed_events" ("triggerId","eventId") VALUES ($1,$2)', [TRIGGER_ID, eventId]);
    await backdate(eventId, '10 minutes');

    // The first retry is held INSIDE enqueue() so the second must decide while
    // the taken-over claim is genuinely unconfirmed. Otherwise the winner
    // confirms before the loser's first round trip and the race under test
    // never happens.
    const parked = h.parkNextEnqueue();
    const winner = h.deliver(eventId);
    await parked.started;

    // The conditional UPDATE is the only thing that can stop this one taking
    // the same claim over: it is unconfirmed, and it WAS old enough a moment
    // ago — the winner's `processedAt = now()` is what disqualifies it.
    await expect(h.deliver(eventId)).rejects.toBeInstanceOf(ServiceUnavailableException);

    parked.release();
    await expect(winner).resolves.toBeUndefined();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it('two racing FIRST deliveries: the PK arbitrates, one enqueues', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:FIRST_RACE';

    const parked = h.parkNextEnqueue();
    const winner = h.deliver(eventId);
    await parked.started;

    // The loser sees an unconfirmed claim whose owner is mid-flight, so it is
    // told to retry. It must NOT be answered 200 for a run it did not create —
    // that is precisely the loss window this mechanism closes: the owner's
    // enqueue can still fail, and only a retry can rescue the message.
    await expect(h.deliver(eventId)).rejects.toBeInstanceOf(ServiceUnavailableException);

    parked.release();
    await expect(winner).resolves.toBeUndefined();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it('a released claim (enqueue failed) lets the next delivery run', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:RELEASE';
    h.enqueue.mockRejectedValueOnce(new Error('budget gate closed'));

    await expect(h.deliver(eventId)).rejects.toThrow('budget gate closed');
    expect(await claimRow(eventId)).toBeUndefined(); // compensated

    await expect(h.deliver(eventId)).resolves.toBeUndefined();
    expect(h.enqueue).toHaveBeenCalledTimes(2);
  });

  it('each trigger dedupes independently (svc-15-F2 composite PK)', async () => {
    const h = makeHarness();
    const eventId = 'message:T_INT:C_INT:SHARED';
    const otherTrigger = randomUUID();

    await h.deliver(eventId);
    // The same Slack event_id claimed by a DIFFERENT trigger must not collide.
    const claimed = await ds.query<Array<{ eventId: string }>>('INSERT INTO "slack_processed_events" ("triggerId","eventId") VALUES ($1,$2) ON CONFLICT ("triggerId","eventId") DO NOTHING RETURNING "eventId"', [otherTrigger, eventId]);
    expect(claimed).toHaveLength(1);
  });
});
