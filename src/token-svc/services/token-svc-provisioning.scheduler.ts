import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';

const LOCK = 'cron:token-svc-provisioning';
const LOCK_TTL_MS = 30 * 60_000;
/** An org younger than this may still be on its first try. */
const MIN_AGE_MS = 2 * 60_000;
const MAX_ORGS_PER_RUN = 50;
/** So many in a row mean that token-svc or Vault is down, not that these orgs are special. */
const MAX_FAILURES_IN_A_ROW = 3;
/**
 * token-svc takes 10 admin requests a second (THROTTLE_ADMIN_RPS), those of users
 * included, so this job uses less than half of that and waits when told to. (svc-936-07)
 */
const PAUSE_MS = 250;
const MAX_WAITS_PER_ORG = 5;
const MAX_WAIT_MS = 60_000;
/** With the last org still under way, below LOCK_TTL_MS. */
const TIME_LIMIT_MS = 20 * 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Finishes the provisioning of orgs that token-svc does not know completely.
 *
 * It is tried when an org is created, and by a request when token-svc does not know the
 * org at all. When token-svc had the org but not its webhooks, nothing tried again: no
 * alert and no billing export could be delivered. (svc-113-03)
 */
@Injectable()
export class TokenSvcProvisioningScheduler {
  private readonly logger = new Logger(TokenSvcProvisioningScheduler.name);

  constructor(
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
    private readonly provisioning: TokenSvcProvisioningService,
    private readonly config: ConfigService,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  /**
   * Often, because token-svc may start after svc: usage waits half an hour in its queue for the
   * organization to be known there, and is a rejected record after that.
   */
  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'token-svc-provisioning' })
  async run(): Promise<void> {
    if (!isTokenSvcEnabled() || !this.config.get<string>('TOKEN_SVC_ADMIN_KEY')) return;
    if (!(await this.leaderLock.acquire(LOCK, LOCK_TTL_MS).catch(() => false))) return;
    try {
      await this.provisionIncomplete();
    } catch (err) {
      this.logger.error(`token-svc provisioning sweep failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      await this.leaderLock.release(LOCK);
    }
  }

  async provisionIncomplete(): Promise<void> {
    const incomplete = await this.orgs
      .createQueryBuilder('org')
      .leftJoin(TokenWebhookConfig, 'config', 'config."organizationId" = org."organizationId"')
      .where('config."tokenSvcOrgId" IS NULL')
      .andWhere('org.isActive')
      .andWhere('org.standardFields.createdDate < :before', { before: new Date(Date.now() - MIN_AGE_MS) })
      // Any of them, so that orgs that always fail do not keep the others from their turn.
      .orderBy('RANDOM()')
      .limit(MAX_ORGS_PER_RUN)
      .getMany();
    const deadline = Date.now() + TIME_LIMIT_MS;
    let done = 0;
    let failedInARow = 0;
    for (const org of incomplete) {
      if (Date.now() >= deadline) break;
      let result = await this.provisioning.provisionOrg(org);
      for (let waits = 0; result.retryAfterMs !== undefined && waits < MAX_WAITS_PER_ORG; waits++) {
        await sleep(Math.min(result.retryAfterMs, MAX_WAIT_MS));
        result = await this.provisioning.provisionOrg(org);
      }
      await sleep(PAUSE_MS);
      if (result.done) {
        done++;
        failedInARow = 0;
      } else if (++failedInARow === MAX_FAILURES_IN_A_ROW) break;
    }
    if (incomplete.length > 0) this.logger.log(`token-svc provisioning sweep: finished ${done} of ${incomplete.length} orgs`);
  }
}
