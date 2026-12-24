import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { ConnectorInstance } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { DataSource, Repository } from 'typeorm';
import { IB_REDIS_CLIENT } from '../../../runEvents/services/runEvents.service.js';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { ConnectorInstanceInternalService } from '../connectorInstanceInternal.service.js';
import { ALL_MATERIALISER_ENTRIES } from './vendors/index.js';

const LOCK = 'cron:sign-in-renewal';
/** A vendor's renewals of one minute can each take half a minute and wait for a run that renews as well. */
const LOCK_TTL_MS = 10 * 60_000;
export const RENEWALS_PER_VENDOR_AND_MINUTE = 5;
/** Those that were tried a short time ago are among them. */
const CANDIDATES_PER_VENDOR = 500;
const TRIED_KEY = 'kf:connector:sign-in-renewal:';
const HOUR_SEC = 60 * 60;
const DAY_SEC = 24 * HOUR_SEC;

/** What a materialiser entry says of its refresh tokens. Without a vendor it is for each one with this type. */
const LIMITS = ALL_MATERIALISER_ENTRIES.flatMap(({ authType, vendor, ...entry }) => ('refreshTokenDays' in entry && entry.refreshTokenDays ? [{ authType, vendor, days: entry.refreshTokenDays }] : []));

interface DueSignIn {
  connectorInstanceId: string;
  organizationId: string;
  secretRefId: string;
  vendor: string;
  days: number;
}

/**
 * Sign-ins of which less than a third of the time is left, those that end first first. Two thirds of a day are 16
 * hours. One that is over cannot be renewed. Those of unknown age, from before the column, are taken
 * for due after the others: one that has nothing to renew stays among them and must not keep the others out.
 */
const DUE_SQL = `
  /* @cross-org: renews the sign-ins of every organization */
  SELECT "connectorInstanceId", "organizationId", "secretRefId", vendor, days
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
      ORDER BY s."secretRefId", i."connectorInstanceId"
    ) due
  ) placed
  WHERE place <= ${CANDIDATES_PER_VENDOR}
  ORDER BY vendor, place`;

/**
 * Keeps the sign-ins of connections alive that no run uses (D125): most vendors end a refresh token when it was
 * not used for some days or months, and each renewal gives a new one with the full time. The renewal is the one
 * of a run, with its lease. Each minute has its share, so that a day never begins with all of them at once.
 */
@Injectable()
export class SignInRenewalSchedule {
  private readonly logger = new Logger(SignInRenewalSchedule.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(ConnectorInstance) private readonly instances: Repository<ConnectorInstance>,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly leaderLock: RedisLeaderLockService,
    private readonly credentials: ConnectorInstanceInternalService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'sign-in-renewal' })
  async tick(): Promise<void> {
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
    const due = await this.dataSource.query<DueSignIn[]>(DUE_SQL, [JSON.stringify(LIMITS), now]);
    if (due.length === 0) return;
    const tried = await this.redis.mget(due.map(({ secretRefId }) => TRIED_KEY + secretRefId));
    const untried = due.filter((_, i) => tried[i] === null);
    const vendors = new Set(untried.map(({ vendor }) => vendor));
    await Promise.all([...vendors].map((name) => this.renewOneByOne(untried.filter(({ vendor }) => vendor === name).slice(0, RENEWALS_PER_VENDOR_AND_MINUTE))));
  }

  private async renewOneByOne(signIns: DueSignIn[]): Promise<void> {
    for (const signIn of signIns) {
      if (!(await this.renew(signIn))) return;
    }
  }

  /** False when something other than this connection seems to be wrong, so that the next ones would fail as well. */
  private async renew({ connectorInstanceId, organizationId, secretRefId, vendor, days }: DueSignIn): Promise<boolean> {
    const notAgainFor = (seconds: number) => this.redis.set(TRIED_KEY + secretRefId, '1', 'EX', seconds);
    // First, so that one that stops the server is not the first of each minute.
    await notAgainFor(HOUR_SEC);
    try {
      const instance = await this.instances.findOne({ where: { connectorInstanceId, organizationId }, relations: { connector: true } });
      if (instance) await this.credentials.renewStoredToken(instance);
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
      // Its runs say so too. By the end of this time the refresh token is over, unless somebody signs in again.
      this.logger.warn('The renewal of a sign-in was refused: somebody has to sign in again', about);
      await notAgainFor((days * DAY_SEC) / 3);
      return true;
    }
  }
}
