import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { IsNull, QueryFailedError, Repository } from 'typeorm';
import { VENDOR_EVENT_INDEX } from '../../migrations/1781450000000-AddWebhookDeliveryVendorEventId.js';
import { cleanAndCut } from '../../shared/cleanAndCut.js';

const ERROR_MESSAGE_MAX = 500;
const EVENT_TYPE_MAX = 100;

/** The name of an event is a text of the sender: one line of what can be read, for a column and a list. */
const eventTypeLine = (name: string | null | undefined): string | null => cleanAndCut((name ?? '').replace(/[\s\p{C}]+/gu, ' ').trim(), EVENT_TYPE_MAX) || null;

export interface RecordDeliveryArgs {
  organizationId: string | null;
  triggerId: string | null;
  flowId: string | null;
  flowRunId: string | null;
  result: WebhookDeliveryResultENUM;
  status: number;
  // Note: receivedAt is intentionally absent. WebhookDelivery.receivedAt is a
  // @CreateDateColumn — it is set by the DB at INSERT time. Accepting a
  // caller-supplied value here would be silently discarded (svc-36-F5).
  latencyMs: number | null;
  sourceIp: string | null;
  userAgent: string | null;
  bodyHash: string | null;
  sigHeader: string | null;
  errorMessage?: string | null;
  /** Whether the sender proved who it is. Everything else is only counted for the author of the flow. */
  verified?: boolean;
  /** Only of a verified request. */
  eventType?: string | null;
}

/** Arguments for the pre-enqueue dedup reservation (SVC-BUG-251). */
export interface ClaimAcceptedArgs {
  organizationId: string;
  triggerId: string;
  flowId: string;
  /** Null for an address that knows a repeat only by the id of the event. */
  bodyHash: string | null;
  /** The vendor's own id of the event. It suppresses a repeat as long as the row is there. */
  vendorEventId: string | null;
  /** What the vendor is answered. */
  status: number;
  sourceIp: string | null;
  userAgent: string | null;
  sigHeader: string | null;
  eventType: string | null;
  /** How long one (triggerId, bodyHash) claim suppresses a repeat delivery. */
  dedupWindowMs: number;
}

/** The ACCEPTED row a losing claimant collided with. */
export interface AcceptedClaimRow {
  webhookDeliveryId: string;
  /** Null while the winner is still inside `enqueue()` — the in-flight case. */
  flowRunId: string | null;
  receivedAt: Date;
}

type ClaimRow = Pick<AcceptedClaimRow, 'webhookDeliveryId' | 'receivedAt'>;

/** `flowRunId` is the id that the run must get: whoever takes over the claim gets the same one, so there is never a second run. */
export interface WonClaim {
  webhookDeliveryId: string;
  flowRunId: string;
}

/** The id of the run of a claim. It can be known again from the row alone, after the server that made the claim has stopped. */
const runIdOf = ({ webhookDeliveryId, receivedAt }: { webhookDeliveryId: string; receivedAt: Date }): string => {
  const at = receivedAt.getTime();
  const bytes = createHash('sha256').update(`${webhookDeliveryId}:${at}`).digest().subarray(0, 16);
  bytes.writeUIntBE(at, 0, 6);
  // A UUID of version 7, as the other runs have.
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
};

/**
 * Outcome of {@link WebhookDeliveryService.claimAccepted}. `won` is the
 * authorization to enqueue: exactly one concurrent delivery ever receives it.
 */
export type WebhookDeliveryClaim = ({ won: true } & WonClaim) | { won: false; prior: AcceptedClaimRow | null };

/**
 * Write path for `webhook_deliveries`.
 *
 * `record()` is append-only and fire-and-forget from the ingress controller's
 * perspective — failures are logged but never bubble up (a busted audit-log
 * insert must never 500 a webhook).
 *
 * The claim trio (`claimAccepted` / `attachRunToClaim` / `releaseClaim`) is
 * different in kind and deliberately DOES throw: it is the dedup arbiter that
 * decides whether a flow run happens at all, so a swallowed failure there is a
 * duplicate execution, not a missing log line.
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(@InjectRepository(WebhookDelivery) private readonly repo: Repository<WebhookDelivery>) {}

  async record(args: RecordDeliveryArgs): Promise<void> {
    try {
      const errorMessage = args.errorMessage ? cleanAndCut(args.errorMessage, ERROR_MESSAGE_MAX) : null;
      await this.repo.save(
        this.repo.create({
          organizationId: args.organizationId,
          triggerId: args.triggerId,
          flowId: args.flowId,
          flowRunId: args.flowRunId,
          result: args.result,
          status: args.status,
          latencyMs: args.latencyMs,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          bodyHash: args.bodyHash,
          sigHeader: args.sigHeader,
          errorMessage,
          verified: args.verified ?? false,
          eventType: eventTypeLine(args.eventType),
        }),
      );
    } catch (err) {
      this.logger.error(`Failed to write WebhookDelivery row (result=${args.result}, status=${args.status}): ${(err as Error).message}`);
    }
  }

  /**
   * Atomically reserve the ACCEPTED delivery row for one (triggerId, bodyHash)
   * BEFORE the run is enqueued. Returns `{won: true}` to exactly one caller;
   * every other concurrent delivery of the same body gets `{won: false}` plus
   * the row it collided with.
   *
   * SVC-BUG-251 — this replaces a read-replica pre-check that could not work.
   *
   * The old shape was: `SELECT` a prior ACCEPTED row FROM THE READ REPLICA →
   * `enqueue()` → `record(ACCEPTED)`. The ACCEPTED row was written only AFTER
   * the enqueue and there was no reservation in between, so two near-
   * simultaneous retries (or one retry arriving inside replication lag — a
   * replica read can NEVER see a row written milliseconds ago on the writer)
   * both saw `null`, both enqueued, and the partial unique index then rejected
   * only the SECOND row's INSERT with a 23505 that `record()` swallowed. Net:
   * two flow runs, one delivery row — double execution for side-effecting
   * webhooks, which senders provoke routinely by retrying a lost 202.
   *
   * The arbiter is the existing partial unique index
   * `UNIQUE ("triggerId","bodyHash") WHERE result = 'ACCEPTED'`
   * (migration 1780235885000) — no new schema. `ON CONFLICT … DO UPDATE …
   * WHERE … RETURNING` makes it a claim rather than a check-then-act, exactly
   * as `NotificationService.claimBillingEventDelivery` does for billing fan-out:
   * the index serializes concurrent inserts at the row level, and `RETURNING`
   * yields a row ONLY when this statement inserted, or when it refreshed a
   * claim old enough to be outside the dedup window. A live claim matches the
   * conflict but fails the `WHERE`, returns zero rows, and that IS the
   * suppression signal. Every read on this path is on the WRITER — a dedup that
   * reads a replica is unfixable by construction.
   *
   * The reserved row is `ACCEPTED` with `flowRunId` NULL until
   * {@link attachRunToClaim} stamps the run id; a failed enqueue calls
   * {@link releaseClaim}, which flips `result` out of `ACCEPTED` and thereby
   * releases the index slot (so a retry is not permanently suppressed by a run
   * that never existed). A claim orphaned by process death is reclaimed by the
   * next delivery once `dedupWindowMs` has elapsed.
   *
   * Reclaim overwrites the previous row rather than appending a new one, which
   * is the one audit-log concession: `webhook_deliveries` keeps the LATEST
   * accepted delivery per (trigger, body) instead of all of them. That is still
   * strictly more than before — the pre-fix code lost the later delivery's row
   * entirely to the swallowed 23505 — and it is what lets the index double as
   * the arbiter without a dedicated claim table.
   *
   * An event that has an id of its vendor is claimed by that id too, through the unique index of migration
   * 1781450000000, and for as long as the row is there: vendors send an event again for days, and the body
   * can differ then (svc-1007-01). A claim that has not got its run after `dedupWindowMs` goes to the next
   * repeat, with the same id for the run: if the first server did make it before it stopped, there is no second one.
   * Another event with the same body does not take over the row of an event; that only gives up its body.
   *
   * Written as raw SQL because TypeORM's `upsert()` cannot express a partial
   * index target with a conditional `DO UPDATE`.
   */
  async claimAccepted(args: ClaimAcceptedArgs): Promise<WebhookDeliveryClaim> {
    const claimed = (await this.insertClaim(args)) ?? (await this.findAbandonedEvent(args)) ?? ((await this.freeBody(args)) ? await this.insertClaim(args) : null);
    return claimed ? { won: true, webhookDeliveryId: claimed.webhookDeliveryId, flowRunId: runIdOf(claimed) } : { won: false, prior: await this.findAcceptedClaim(args.organizationId, args.triggerId, args) };
  }

  /** Null when another row has the body or the event. */
  private async insertClaim(args: ClaimAcceptedArgs): Promise<ClaimRow | null> {
    try {
      return await this.upsertClaim(args);
    } catch (err) {
      // The conflict clause can name one index only, that of the body.
      if (err instanceof QueryFailedError && (err.driverError as { constraint?: string }).constraint === VENDOR_EVENT_INDEX) return null;
      throw err;
    }
  }

  /** The claim of a server that stopped before it noted the run: a row that has neither a run nor a latency. */
  private async findAbandonedEvent({ organizationId, triggerId, vendorEventId, dedupWindowMs }: ClaimAcceptedArgs): Promise<ClaimRow | null> {
    if (vendorEventId === null) return null;
    const [row] = await this.repo.query<ClaimRow[]>(
      `SELECT "webhookDeliveryId", "receivedAt" FROM "webhook_deliveries"
        WHERE "triggerId" = $1 AND "vendorEventId" = $2 AND "organizationId" = $3 AND result = 'ACCEPTED'
          AND "flowRunId" IS NULL AND "latencyMs" IS NULL AND "receivedAt" < now() - make_interval(secs => $4::double precision)`,
      [triggerId, vendorEventId, organizationId, dedupWindowMs / 1000],
    );
    return row ?? null;
  }

  /** An event is known by its id. After the window its body may belong to another one, and it stays known. */
  private async freeBody({ organizationId, triggerId, bodyHash, vendorEventId, dedupWindowMs }: ClaimAcceptedArgs): Promise<boolean> {
    if (bodyHash === null) return false;
    const [, count] = await this.repo.query<[unknown[], number]>(
      `UPDATE "webhook_deliveries" SET "bodyHash" = NULL
        WHERE "triggerId" = $1 AND "bodyHash" = $2 AND "organizationId" = $3 AND result = 'ACCEPTED'
          AND "vendorEventId" IS NOT NULL AND "vendorEventId" IS DISTINCT FROM $5 AND "receivedAt" < now() - make_interval(secs => $4::double precision)`,
      [triggerId, bodyHash, organizationId, dedupWindowMs / 1000, vendorEventId],
    );
    return count > 0;
  }

  private async upsertClaim(args: ClaimAcceptedArgs): Promise<ClaimRow | null> {
    const claimed = await this.repo.query<ClaimRow[]>(
      `INSERT INTO "webhook_deliveries"
         ("organizationId", "triggerId", "flowId", "flowRunId", "result", "status",
          "latencyMs", "sourceIp", "userAgent", "bodyHash", "sigHeader", "errorMessage", "direction", "verified", "eventType", "vendorEventId")
       VALUES ($1, $2, $3, NULL, 'ACCEPTED', $11, NULL, $4, $5, $6, $7, NULL, 'inbound', true, $9, $10)
       ON CONFLICT ("triggerId", "bodyHash")
         WHERE result = 'ACCEPTED' AND "triggerId" IS NOT NULL AND "bodyHash" IS NOT NULL
       DO UPDATE
         SET "receivedAt"     = now(),
             "flowRunId"      = NULL,
             "organizationId" = EXCLUDED."organizationId",
             "flowId"         = EXCLUDED."flowId",
             "status"         = EXCLUDED."status",
             "latencyMs"      = NULL,
             "sourceIp"       = EXCLUDED."sourceIp",
             "userAgent"      = EXCLUDED."userAgent",
             "sigHeader"      = EXCLUDED."sigHeader",
             "errorMessage"   = NULL,
             "verified"       = true,
             "eventType"      = EXCLUDED."eventType",
             "vendorEventId"  = EXCLUDED."vendorEventId"
         WHERE "webhook_deliveries"."receivedAt" < now() - make_interval(secs => $8::double precision)
           AND "webhook_deliveries"."vendorEventId" IS NULL
       RETURNING "webhookDeliveryId", "receivedAt"`,
      [args.organizationId, args.triggerId, args.flowId, args.sourceIp, args.userAgent, args.bodyHash, args.sigHeader, args.dedupWindowMs / 1000, eventTypeLine(args.eventType), args.vendorEventId, args.status],
    );
    return claimed[0] ?? null;
  }

  /**
   * Read the live ACCEPTED claim for an event of a vendor, or else for a (triggerId, bodyHash) — ON THE WRITER.
   *
   * SVC-BUG-251: the replica is not an option here even though this is a read.
   * It is a read-your-(other-request's)-write against a row that was committed
   * microseconds ago; on a lagging replica it returns `null` and the caller
   * would conclude "no duplicate" for a delivery it just lost the claim to.
   *
   * The partial unique indexes guarantee at most one such row for each.
   */
  async findAcceptedClaim(organizationId: string, triggerId: string, { bodyHash, vendorEventId }: Pick<ClaimAcceptedArgs, 'bodyHash' | 'vendorEventId'>): Promise<AcceptedClaimRow | null> {
    const rows = await this.repo.query<Array<{ webhookDeliveryId: string; flowRunId: string | null; receivedAt: Date }>>(
      `SELECT "webhookDeliveryId", "flowRunId", "receivedAt"
         FROM "webhook_deliveries"
        WHERE "triggerId" = $1 AND ("bodyHash" = $2 OR "vendorEventId" = $4) AND "organizationId" = $3 AND result = 'ACCEPTED'
        ORDER BY "vendorEventId" IS NOT DISTINCT FROM $4 DESC
        LIMIT 1`,
      [triggerId, bodyHash, organizationId, vendorEventId],
    );
    if (rows.length === 0) return null;
    return { webhookDeliveryId: rows[0].webhookDeliveryId, flowRunId: rows[0].flowRunId, receivedAt: new Date(rows[0].receivedAt) };
  }

  /**
   * Stamp the enqueued run onto a won claim, completing the ACCEPTED row.
   * Until this lands the row is a reservation (`flowRunId` NULL) and a
   * concurrent duplicate can see that it must wait rather than enqueue.
   */
  async attachRunToClaim(webhookDeliveryId: string, flowRunId: string, latencyMs: number): Promise<void> {
    await this.repo.update({ webhookDeliveryId }, { flowRunId, latencyMs });
  }

  /**
   * Give up a won claim whose enqueue failed.
   *
   * Flipping `result` out of ACCEPTED drops the row out of the partial unique
   * index, so the sender's retry can claim again — without this, a transient
   * enqueue failure would suppress that body for the whole dedup window while
   * no run ever existed (the SVC-BUG-302 failure mode). The row is kept, not
   * deleted, so the failure stays in the delivery log.
   */
  async releaseClaim(webhookDeliveryId: string, args: { result: WebhookDeliveryResultENUM; status: number; latencyMs: number; errorMessage?: string | null }): Promise<void> {
    await this.repo.update(
      // Not when another request has taken over the claim and made the run.
      { webhookDeliveryId, flowRunId: IsNull() },
      {
        result: args.result,
        status: args.status,
        latencyMs: args.latencyMs,
        errorMessage: args.errorMessage ? cleanAndCut(args.errorMessage, ERROR_MESSAGE_MAX) : null,
      },
    );
  }
}
