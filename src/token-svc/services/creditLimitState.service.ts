import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreditLimitState } from '../entities/creditLimitState.entity.js';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Knows, also after a restart, whether token-svc limits the credits of an organization.
 *
 * When token-svc cannot be asked, work may only start for an organization whose limits are
 * known to be off. One that svc never learned about counts as limited: nothing tells it from
 * an organization that has used up its credits, and a refused start can be repeated while
 * spent money cannot be taken back. It is rare, because the set-up of an organization learns
 * the state at once.
 */
@Injectable()
export class CreditLimitStateService {
  private readonly log = new Logger(CreditLimitStateService.name);

  constructor(
    @InjectRepository(CreditLimitState) private readonly states: Repository<CreditLimitState>,
    private readonly tokenSvc: TokenSvcClientService,
  ) {}

  /** Never rejects: a run does not fail because this could not be noted. Writes only what is new. */
  async remember(organizationId: string, limited: boolean, seenAt = new Date()): Promise<void> {
    try {
      await this.states.query(
        `INSERT INTO "credit_limit_states" AS s ("organizationId", "limited", "changedAt") VALUES ($1, $2, $3)
         ON CONFLICT ("organizationId") DO UPDATE SET "limited" = EXCLUDED."limited", "changedAt" = EXCLUDED."changedAt"
          WHERE s."limited" <> EXCLUDED."limited" AND s."changedAt" < EXCLUDED."changedAt"`,
        [organizationId, limited, seenAt],
      );
    } catch (err) {
      this.log.warn(`the state of the credit limits of org=${organizationId} could not be noted: ${(err as Error).message}`);
    }
  }

  /** Asks token-svc once, for a new organization. Never rejects. */
  async learn(organizationId: string): Promise<void> {
    try {
      const seenAt = new Date();
      const { configured } = await this.tokenSvc.creditCheck(organizationId);
      await this.remember(organizationId, configured, seenAt);
    } catch (err) {
      this.log.warn(`the state of the credit limits of org=${organizationId} could not be learned: ${(err as Error).message}`);
    }
  }

  /**
   * After what can switch the limits on or off. Without it, runs that token-svc would refuse
   * could start in an outage that comes before the next credit check.
   */
  @OnEvent('token_svc.credit_metering.updated')
  @OnEvent('token_svc.credit_policy.updated')
  @OnEvent('token_svc.credit_grant.created')
  @OnEvent('token_svc.org_plan.assigned')
  @OnEvent('token_svc.enterprise_terms.updated')
  async onLimitsChanged({ orgId }: { orgId: string }): Promise<void> {
    await this.learn(orgId);
  }

  /** Only true when it is known. From the primary, and false when that cannot be read either. */
  async areOff(organizationId: string): Promise<boolean> {
    try {
      return (await this.states.findOneBy({ organizationId }))?.limited === false;
    } catch (err) {
      this.log.warn(`the state of the credit limits of org=${organizationId} could not be read, they count as on: ${(err as Error).message}`);
      return false;
    }
  }
}
