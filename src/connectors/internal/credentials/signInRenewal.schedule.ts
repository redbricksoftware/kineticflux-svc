import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { ConnectorInstance } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { DataSource, Repository } from 'typeorm';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { ShutdownCoordinator } from '../../../shared/shutdownCoordinator.js';
import { ConnectorInstanceInternalService } from '../connectorInstanceInternal.service.js';
import { isSignInEnded } from '../mintErrorClassifier.js';
import { markSignInRefused } from './signInRefusal.js';
import { ALL_MATERIALISER_ENTRIES } from './vendors/index.js';

const LOCK = 'cron:sign-in-renewal';
/** A vendor's renewals of one minute can each take half a minute and wait for a run that renews as well. */
const LOCK_TTL_MS = 10 * 60_000;
export const RENEWALS_PER_VENDOR_AND_MINUTE = 5;
/** Those that were tried a short time ago are among them. */
const PAGE_PER_VENDOR = 500;
const TRIED_KEY = 'kf:connector:sign-in-renewal:';
const HOUR_SEC = 60 * 60;
const DAY_SEC = 24 * HOUR_SEC;

/** What a materialiser entry says of its refresh tokens. Without a vendor it is for each one with this type. */
export const SIGN_INS_TO_KEEP = ALL_MATERIALISER_ENTRIES.flatMap(({ authType, vendor, ...entry }) => ('refreshTokenDays' in entry && entry.refreshTokenDays ? [{ authType, vendor, days: entry.refreshTokenDays }] : []));

interface DueSignIn {
  connectorInstanceId: string;
  organizationId: string;
  secretRefId: string;
  vendor: string;
}

/**
 * Sign-ins of which less than a third of the time is left, those that end first first. Two thirds of a day are 16
 * hours. One that is over cannot be renewed. Those of unknown age, from before the column, are taken
 * for due after the others: one that has nothing to renew stays among them and must not keep the others out.
 * Of the connections with one secret, those that failed come last: another one may still renew it.
 */
const DUE_SQL = `
  /* @cross-org: renews the sign-ins of every organization */
  SELECT "connectorInstanceId", "organizationId", "secretRefId", vendor
  FROM (
    SELECT due.*, ROW_NUMBER() OVER (PARTITION BY vendor ORDER BY "valueChangedAt" NULLS LAST, "secretRefId") AS place
    FROM (
      SELECT DISTINCT ON (s."secretRefId") i."connectorInstanceId", i."organizationId", s."secretRefId", c.vendor, l.days, s."valueChangedAt"
      FROM jsonb_to_recordset($1::jsonb) AS l("authType" text, vendor text, days integer)
      JOIN "connectors" c ON l.vendor IS NULL OR l.vendor = c.vendor
      JOIN "connector_instances" i ON i."connectorId" = c."connectorId" AND COALESCE(i."authType", c."authType")::text = l."authType"
      JOIN "secret_refs" s ON s."secretRefId" = i."secretRefId" AND s."organizationId" = i."organizationId"
      JOIN "organizations" o ON o."organizationId" = i."organizationId"
      WHERE i."deletedDate" IS NULL AND s."deletedDate" IS NULL AND s."isActive" AND o."deletedDate" IS NULL AND o."isActive"
        AND (s."valueChangedAt" IS NULL OR (s."valueChangedAt" < $2::timestamptz - l.days * interval '16 hours' AND s."valueChangedAt" > $2::timestamptz - l.days * interval '1 day'))
      ORDER BY s."secretRefId", COALESCE(i."lastTestStatus"::text = 'FAILED', false), i."connectorInstanceId"
    ) due
  ) placed
  WHERE place > $3 AND place <= $3 + ${PAGE_PER_VENDOR}
  ORDER BY vendor, place`;

/**
 * Keeps the sign-ins of connections alive that no run uses (D125): most vendors end a refresh token when it was
 * not used for some days or months, and each renewal gives a new one with the full time. The renewal is the one
 * of a run, with its lease. Each minute has its share, so that a day never begins with all of them at once.
 */
@Injectable()
export class SignInRenewalSchedule {
  private readonly logger = new Logger(SignInRenewalSchedule.name);
  private isStopping = false;
  private running: Promise<void> = Promise.resolve();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(ConnectorInstance) private readonly instances: Repository<ConnectorInstance>,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly leaderLock: RedisLeaderLockService,
    private readonly credentials: ConnectorInstanceInternalService,
    shutdown: ShutdownCoordinator,
  ) {
    // The vendor may have replaced a refresh token already, and only this process has the new one.
    shutdown.register({
      label: 'cron:sign-in-renewal',
      phase: 'consumer',
      close: () => {
        this.isStopping = true;
        return this.running;
      },
      force: () => undefined,
    });
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'sign-in-renewal' })
  async tick(): Promise<void> {
    if (this.isStopping) return;
    await (this.running = Promise.all([this.running, this.renewAsLeader()]).then(() => undefined));
  }

  private async renewAsLeader(): Promise<void> {
    if (!(await this.leaderLock.acquire(LOCK, LOCK_TTL_MS).catch(() => false))) return;
    try {
      await this.renewDue(new Date());
    } catch (err) {
      this.logger.error(`Sign-ins that end soon could not be looked for: ${(err as Error).message}`);
    } finally {
      await this.leaderLock.release(LOCK).catch(() => undefined);
    }
  }

  async renewDue(now: Date): Promise<void> {
    const next = new Map<string, DueSignIn[]>();
    for (let after = 0; ; after += PAGE_PER_VENDOR) {
      const page = await this.dataSource.query<DueSignIn[]>(DUE_SQL, [JSON.stringify(SIGN_INS_TO_KEEP), now, after]);
      if (page.length === 0) break;
      const tried = await this.redis.mget(page.map(({ secretRefId }) => TRIED_KEY + secretRefId));
      const seen = new Map<string, number>();
      page.forEach((signIn, i) => {
        seen.set(signIn.vendor, (seen.get(signIn.vendor) ?? 0) + 1);
        const wanted = next.get(signIn.vendor) ?? [];
        if (tried[i] === null && wanted.length < RENEWALS_PER_VENDOR_AND_MINUTE) next.set(signIn.vendor, [...wanted, signIn]);
      });
      // More of a vendor only when so many were tried a short time ago that its share is not full.
      if (![...seen].some(([vendor, count]) => count === PAGE_PER_VENDOR && (next.get(vendor)?.length ?? 0) < RENEWALS_PER_VENDOR_AND_MINUTE)) break;
    }
    await Promise.all([...next.values()].map((signIns) => this.renewOneByOne(signIns)));
  }

  private async renewOneByOne(signIns: DueSignIn[]): Promise<void> {
    for (const signIn of signIns) {
      if (this.isStopping || !(await this.renew(signIn))) return;
    }
  }

  /** False when something other than this connection seems to be wrong, so that the next ones would fail as well. */
  private async renew({ connectorInstanceId, organizationId, secretRefId, vendor }: DueSignIn): Promise<boolean> {
    const notAgainFor = (seconds: number) => this.redis.set(TRIED_KEY + secretRefId, '1', 'EX', seconds);
    // First, so that one that stops the server is not the first of each minute.
    await notAgainFor(HOUR_SEC);
    try {
      const instance = await this.instances.findOne({ where: { connectorInstanceId, organizationId }, relations: { connector: true } });
      if (instance) await this.credentials.keepSignIn(instance);
      // It is still due when there was nothing to renew, such as a token that was entered by hand.
      await notAgainFor(DAY_SEC);
      return true;
    } catch (err) {
      const status = err instanceof HttpException ? err.getStatus() : undefined;
      const about = { connectorInstanceId, organizationId, vendor, status };
      if (status !== 400) {
        this.logger.warn('A sign-in could not be renewed now; it is tried again in an hour', { ...about, error: err instanceof Error ? err.name : 'unknown' });
        return false;
      }
      // Also one that is over: some vendors answer so to a passing fault, or to a wrong app of ours.
      await notAgainFor(DAY_SEC);
      if (isSignInEnded(err)) {
        // The list of the connections shows it, and its test says what to do (svc-1030-02).
        this.logger.warn('The vendor says that a sign-in is over: somebody has to sign in again, unless a later attempt succeeds', about);
        await markSignInRefused(this.instances, { connectorInstanceId, organizationId, secretRefId });
      } else {
        this.logger.warn('The renewal of a sign-in was refused; it is tried again in a day', about);
      }
      return true;
    }
  }
}
