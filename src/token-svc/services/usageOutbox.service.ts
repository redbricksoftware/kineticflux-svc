import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { TokenUseService } from '../../token-use/services/tokenUse.service.js';
import { UnsentUsage } from '../entities/unsent-usage.entity.js';
import { classifyMeteringError, isPermanentTokenSvcError, tokenSvcStatus } from '../tokenSvcErrorClass.js';
import type { UsageRecord } from '../usage/usageRecord.js';
import { TokenSvcClientService } from './token-svc-client.service.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';

type Taken = Awaited<ReturnType<TokenSvcClientService['recordUsageAdmin']>>;

/** `waiting`: refused or not reached, and sent again until token-svc has it. `lost`: not kept either. */
export type UsageSettlement = { outcome: 'posted'; creditHoldStatus: Taken['creditHoldStatus'] } | { outcome: 'waiting' | 'lost'; error: unknown };

/** Longer than a post can take (10 s): until then nobody else sends the row. */
const LEASE_SECONDS = 120;
/** A slow database does not hold up an answer longer than this. */
const KEEP_WAIT_MS = 2_000;
const SWEEP_BUDGET_MS = 50_000;
/** After the first failure, doubled with each one, up to the second number. */
const BACK_OFF_SECONDS = { outage: [60, 3_600], refused: [900, 21_600] } as const;
const ALERT_AFTER_MS = 3_600_000;
const ALERT_EVERY_SECONDS = 86_400;

/** Which rows would fail just the same: all, those of the organization (suspended, or too many a second), or none. */
function failsFor(err: unknown): 'all' | 'organization' | 'row' {
  const status = tokenSvcStatus(err);
  if (status === 403 || status === 429) return 'organization';
  return status === undefined || status >= 500 || status === 401 || status === 408 ? 'all' : 'row';
}

/**
 * Posts usage to token-svc and keeps what it does not take, until it does: the vendor has
 * been paid already. Refused usage, of an organization that is suspended for example, is sent again,
 * too, only less often, and is never given up. (D105)
 *
 * An event is known by the key it was made with, so sending one twice charges it once.
 */
@Injectable()
export class UsageOutboxService {
  private readonly log = new Logger(UsageOutboxService.name);
  private sweeping = false;

  constructor(
    @InjectRepository(UnsentUsage) private readonly rows: Repository<UnsentUsage>,
    private readonly tokenSvc: TokenSvcClientService,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
    private readonly tokenUse: TokenUseService,
  ) {}

  /**
   * Resolves as soon as the usage is kept, or could not be: an answer to a user waits for no
   * more than that. `settled` tells how the post went. Neither ever rejects.
   */
  async send(body: UsageRecord): Promise<{ settled: Promise<UsageSettlement> }> {
    // First, and whatever becomes of the post: the totals of svc do not depend on token-svc.
    await this.tokenUse.countOwnCall(body);
    // Without token-svc nobody is waiting for it.
    if (!isTokenSvcEnabled()) return { settled: Promise.resolve({ outcome: 'posted', creditHoldStatus: null }) };

    let kept = false;
    const keeping = this.keep(body).then(
      () => void (kept = true),
      (err: unknown) => this.log.error(`usage ${body.idempotencyKey} of org=${body.orgId} could not be kept before its post: ${(err as Error).message}`),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([keeping, new Promise((resolve) => (timer = setTimeout(resolve, KEEP_WAIT_MS)))]);
    clearTimeout(timer);

    const settled = this.tokenSvc.recordUsageAdmin(body).then(
      ({ creditHoldStatus }): UsageSettlement => {
        void keeping.then(() => (kept ? this.forget(body) : undefined));
        return { outcome: 'posted', creditHoldStatus };
      },
      async (error: unknown): Promise<UsageSettlement> => {
        // It may still be on its way to a slow database. (svc-1014-05)
        await keeping;
        if (kept) void this.postpone(body, error, new Date());
        return { outcome: kept ? 'waiting' : 'lost', error };
      },
    );
    return { settled };
  }

  /** On every server. A row is claimed for the time that its post can take, so it is sent once. */
  @Cron(CronExpression.EVERY_MINUTE)
  async sweep(): Promise<void> {
    if (this.sweeping || !isTokenSvcEnabled()) return;
    this.sweeping = true;
    try {
      const until = Date.now() + SWEEP_BUDGET_MS;
      const later: string[] = [];
      while (Date.now() < until) {
        const row = await this.claim(later);
        if (!row) return;
        try {
          await this.tokenSvc.recordUsageAdmin(row.body);
        } catch (err) {
          await this.postpone(row.body, err, row.createdAt);
          const others = failsFor(err);
          if (others === 'all') return;
          if (others === 'organization') later.push(row.organizationId);
          continue;
        }
        await this.forget(row.body);
      }
    } catch (err) {
      this.log.warn(`the sweep of unsent usage broke off: ${(err as Error).message}`);
    } finally {
      this.sweeping = false;
    }
  }

  /** How much is waiting, including what is being posted just now. */
  async waiting(): Promise<Array<{ vendor: string; model: string; count: number }>> {
    return this.rows.query(`/* @cross-org: metric over the unsent usage of every org */ SELECT "vendor", "model", COUNT(*)::int AS "count" FROM "unsent_usage" GROUP BY 1, 2`);
  }

  private async keep(body: UsageRecord): Promise<void> {
    await this.rows.query(
      `INSERT INTO "unsent_usage" ("organizationId", "idempotencyKey", "vendor", "model", "body", "nextAttemptAt")
       VALUES ($1, $2, $3, $4, $5::jsonb, now() + $6 * interval '1 second') ON CONFLICT ("organizationId", "idempotencyKey") DO NOTHING`,
      [body.orgId, body.idempotencyKey, body.llm, body.model, JSON.stringify(body), LEASE_SECONDS],
    );
  }

  private async claim(exceptOrganizations: string[]): Promise<UnsentUsage | undefined> {
    const [claimed]: [UnsentUsage[], number] = await this.rows.query(
      `/* @cross-org: sends the unsent usage of every org */
       UPDATE "unsent_usage" SET "nextAttemptAt" = now() + $1 * interval '1 second'
        WHERE ("organizationId", "idempotencyKey") = (SELECT "organizationId", "idempotencyKey" FROM "unsent_usage" WHERE "nextAttemptAt" <= now() AND "organizationId" <> ALL($2::uuid[]) ORDER BY "nextAttemptAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [LEASE_SECONDS, exceptOrganizations],
    );
    return claimed[0];
  }

  /** A row that stays by mistake is sent again, and token-svc says that it has it. */
  private async forget(body: UsageRecord): Promise<void> {
    try {
      await this.rows.delete({ organizationId: body.orgId, idempotencyKey: body.idempotencyKey });
    } catch (err) {
      this.log.warn(`usage ${body.idempotencyKey} of org=${body.orgId} is posted, but its row could not be removed: ${(err as Error).message}`);
    }
  }

  private async postpone(body: UsageRecord, err: unknown, since: Date): Promise<void> {
    const refused = isPermanentTokenSvcError(err);
    const [first, most] = refused ? BACK_OFF_SECONDS.refused : BACK_OFF_SECONDS.outage;
    try {
      await this.rows.query(
        `UPDATE "unsent_usage" SET "attempts" = "attempts" + 1, "lastFailure" = $3, "nextAttemptAt" = now() + LEAST($4 * 2 ^ LEAST("attempts", 20), $5) * interval '1 second'
          WHERE "organizationId" = $1 AND "idempotencyKey" = $2`,
        [body.orgId, body.idempotencyKey, classifyMeteringError(err), first, most],
      );
    } catch (e) {
      this.log.warn(`usage ${body.idempotencyKey} of org=${body.orgId} is sent again when its lease ends: ${(e as Error).message}`);
    }
    if (refused || Date.now() - since.getTime() > ALERT_AFTER_MS) await this.alert(body, err);
  }

  /** One line a model and day, for an alert: staff has to look at token-svc. */
  private async alert({ llm, model }: UsageRecord, err: unknown): Promise<void> {
    const first = await this.redis.set(`usage:unsent:alerted:${llm}:${model}`, '1', 'EX', ALERT_EVERY_SECONDS, 'NX').catch(() => 'OK');
    if (first !== 'OK') return;
    this.log.error(`usage_not_charged vendor=${llm} model=${model}: token-svc does not take its usage (${classifyMeteringError(err)}: ${(err as Error).message}). It is kept and sent again.`);
  }
}
