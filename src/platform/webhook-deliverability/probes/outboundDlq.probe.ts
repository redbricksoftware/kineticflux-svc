import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { OutboundDlqRowDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';

type RawRow = {
  webhookDeliveryId: string;
  organizationId: string;
  organizationName: string | null;
  flowId: string | null;
  flowName: string | null;
  flowRunId: string | null;
  status: number;
  result: WebhookDeliveryResultENUM;
  errorMessage: string | null;
  receivedAt: Date;
  attemptCount: number | string;
};

/**
 * Platform-admin "outbound dead letters" panel.
 *
 * SVC-BUG-230 — this is a per-DELIVERY view, not a per-ATTEMPT one. The
 * delivery processor writes one `webhook_deliveries` row per `process()` call
 * and then throws for BullMQ to retry (`attempts: 5`), so a receiver that 503s
 * four times and then succeeds leaves 4 ERROR rows + 1 ACCEPTED row behind. The
 * old query selected `direction='outbound' AND result <> 'ACCEPTED'` with no
 * correlation at all, so:
 *
 *   - every transient blip surfaced as a "dead letter" even though the delivery
 *     was ultimately made, and
 *   - one flaky endpoint's retries could fill the whole `LIMIT 50`, hiding the
 *     genuinely-dead deliveries (the no-retry `recordError` rows — bad signing
 *     secret, SSRF/redirect block, `UnrecoverableError`) the panel exists for.
 *
 * The correlation key is `flowRunId`: the dispatcher enqueues exactly one
 * delivery job per terminal run event, so every attempt at delivering one
 * logical webhook shares it. (`deliveryId` — the `X-KF-Delivery-Id` the receiver
 * sees — would be the exact key, but it is never persisted; giving
 * `webhook_deliveries` a `deliveryId` column is a schema change and is left as
 * a follow-up. `flowRunId` is equivalent for every delivery this service
 * produces.) Rows with a NULL `flowRunId` cannot be correlated, so each is
 * treated as its own delivery rather than folded together.
 *
 * Two corrections, both in one pass over the 7-day outbound window:
 *   1. a delivery whose attempts include a LATER `ACCEPTED` is not a dead
 *      letter and drops out entirely;
 *   2. the surviving attempts of one delivery collapse to a single row — the
 *      most recent attempt — carrying the attempt count.
 */
@Injectable()
export class OutboundDlqProbe {
  constructor(
    @InjectRepository(WebhookDelivery, 'read')
    private readonly repo: Repository<WebhookDelivery>,
  ) {}

  async probe(): Promise<OutboundDlqRowDTO[]> {
    const rows = await withPlatformContext({ actorUserId: '__webhook_deliverability__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.repo.query<RawRow[]>(
        // `attempts` folds EVERY outbound row (accepted or not) for the window so
        // the per-delivery verdict can be computed with window functions instead
        // of a correlated NOT EXISTS — one scan + sort rather than a lookup per
        // candidate row, which matters because `webhook_deliveries` has no index
        // on "flowRunId".
        //   deliveryKey  — the correlation key, falling back to the row's own id
        //                  so NULL-flowRunId rows never share a partition.
        //   lastAcceptedAt — when this delivery last succeeded, if ever.
        // `open_attempts` keeps only failing attempts not followed by a success;
        // `rolled` collapses each delivery to its most recent attempt and counts
        // the attempts it burned.
        `WITH attempts AS (
             SELECT d."webhookDeliveryId",
                    d."organizationId",
                    d."flowId",
                    d."flowRunId",
                    d.status,
                    d.result,
                    d."errorMessage",
                    d."receivedAt",
                    COALESCE(d."flowRunId"::text, d."webhookDeliveryId"::text) AS "deliveryKey",
                    MAX(CASE WHEN d.result = 'ACCEPTED' THEN d."receivedAt" END)
                      OVER (PARTITION BY COALESCE(d."flowRunId"::text, d."webhookDeliveryId"::text)) AS "lastAcceptedAt"
               FROM webhook_deliveries d
              WHERE d.direction = 'outbound'
                AND d."receivedAt" > now() - interval '7 days'
           ),
           open_attempts AS (
             SELECT * FROM attempts
              WHERE result <> 'ACCEPTED'
                AND ("lastAcceptedAt" IS NULL OR "lastAcceptedAt" < "receivedAt")
           ),
           rolled AS (
             SELECT o.*,
                    COUNT(*)     OVER (PARTITION BY o."deliveryKey")                          AS "attemptCount",
                    ROW_NUMBER() OVER (PARTITION BY o."deliveryKey" ORDER BY o."receivedAt" DESC) AS rn
               FROM open_attempts o
           )
           SELECT d."webhookDeliveryId",
                  d."organizationId",
                  org.name AS "organizationName",
                  d."flowId",
                  f.name AS "flowName",
                  d."flowRunId",
                  d.status,
                  d.result,
                  d."errorMessage",
                  d."receivedAt",
                  d."attemptCount"
             FROM rolled d
             LEFT JOIN organizations org ON org."organizationId" = d."organizationId"
             LEFT JOIN flows f           ON f."flowId"           = d."flowId"
            WHERE d.rn = 1
            ORDER BY d."receivedAt" DESC
            LIMIT 50`,
      ),
    );

    return rows.map((r) => ({
      webhookDeliveryId: r.webhookDeliveryId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      flowId: r.flowId,
      flowName: r.flowName,
      flowRunId: r.flowRunId,
      status: r.status,
      result: r.result,
      // The retry count is the operator's signal for "burned all 5 attempts" vs
      // "failed closed on the first". `OutboundDlqRowDTO` has no field for it
      // (adding one is a shared-dto change, deferred with the `deliveryId`
      // column), so it is prefixed onto the message the panel already renders.
      // Single-attempt rows are left byte-identical to before.
      errorMessage: annotateAttempts(r.errorMessage, r.attemptCount),
      receivedAt: new Date(r.receivedAt).toISOString(),
    }));
  }
}

/** `pg` returns COUNT(*) as a bigint string; normalise before comparing. */
function annotateAttempts(errorMessage: string | null, attemptCount: number | string | null | undefined): string | null {
  const attempts = typeof attemptCount === 'string' ? Number.parseInt(attemptCount, 10) : (attemptCount ?? 1);
  if (!Number.isFinite(attempts) || attempts <= 1) return errorMessage;
  return `(${attempts} failed attempts) ${errorMessage ?? ''}`.trimEnd();
}
