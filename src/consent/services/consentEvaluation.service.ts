import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  AcknowledgeConsentDTO,
  ConsentAckModeENUM,
  ConsentAcknowledgement,
  ConsentFeatureKeyENUM,
  ConsentFrequencyENUM,
  ConsentGateTypeENUM,
  ConsentNotice,
  ConsentNoticeStatusENUM,
  orgRoleAtLeast,
  PendingConsentNoticeDTO,
  RoleENUM,
  RoleMembership,
} from '@kineticflux/shared-dto';
import { FindOptionsWhere, IsNull, MoreThan, QueryFailedError, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CONSENT_ACKNOWLEDGED, ConsentAcknowledgedPayload } from '../events/consent.events.js';
import { ConsentRequiredException } from '../exceptions/consentRequired.exception.js';

// The full ACTIVE-notice list is re-read at most once per this window. It
// holds notice DEFINITIONS only — ack state is always read fresh (per-caller,
// per-notice) so a just-signed acknowledgement is reflected immediately.
const NOTICE_CACHE_MS = 10_000;

/** Narrow an unknown thrown value to a Postgres unique-violation (SQLSTATE 23505). */
function isDuplicateAck(err: unknown): boolean {
  return err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505';
}

interface EvaluatedNotice {
  notice: ConsentNotice;
  callerRole: RoleENUM | null;
  satisfied: boolean;
}

@Injectable()
export class ConsentEvaluationService {
  private cachedNotices: ConsentNotice[] | null = null;
  private cachedNoticesAt = 0;

  constructor(
    @InjectRepository(ConsentNotice) private readonly noticeRepo: Repository<ConsentNotice>,
    @InjectRepository(ConsentNotice, 'read') private readonly noticeReadRepo: Repository<ConsentNotice>,
    @InjectRepository(ConsentAcknowledgement) private readonly ackRepo: Repository<ConsentAcknowledgement>,
    @InjectRepository(ConsentAcknowledgement, 'read') private readonly ackReadRepo: Repository<ConsentAcknowledgement>,
    @InjectRepository(RoleMembership, 'read') private readonly membershipReadRepo: Repository<RoleMembership>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async getActiveNotices(): Promise<ConsentNotice[]> {
    const now = Date.now();
    if (this.cachedNotices && now - this.cachedNoticesAt < NOTICE_CACHE_MS) {
      return this.cachedNotices;
    }
    this.cachedNotices = await this.noticeReadRepo.find({ where: { status: ConsentNoticeStatusENUM.ACTIVE } });
    this.cachedNoticesAt = now;
    return this.cachedNotices;
  }

  invalidateNoticeCache(): void {
    this.cachedNotices = null;
    this.cachedNoticesAt = 0;
  }

  async getCallerOrgRole(userId: string, organizationId: string): Promise<RoleENUM | null> {
    const membership = await this.membershipReadRepo.findOne({
      where: { userId, organizationId, isActive: true },
      relations: { role: true },
    });
    return membership?.role?.roleENUM ?? null;
  }

  /** True when a valid ack exists for (notice-current-version, org [, user]), honoring EVERY_TIME TTL. */
  async isSatisfied(notice: ConsentNotice, organizationId: string, userId: string, callerRole: RoleENUM | null): Promise<boolean> {
    // Satisfaction is role-agnostic — an ORG ack (userId: null) clears the
    // gate for every targeted caller regardless of role, so callerRole plays
    // no part in the query below. Kept in the signature for parity with the
    // other evaluation methods' call sites (computePending, assert*).
    void callerRole;

    const where: FindOptionsWhere<ConsentAcknowledgement> = {
      noticeId: notice.noticeId,
      noticeVersion: notice.version,
      organizationId,
      userId: notice.ackMode === ConsentAckModeENUM.ORG ? IsNull() : userId,
    };
    if (notice.frequency === ConsentFrequencyENUM.EVERY_TIME) {
      where.createdAt = MoreThan(new Date(Date.now() - notice.everyTimeTtlHours * 3600_000));
    }
    const ack = await this.ackReadRepo.findOne({ where });
    return ack !== null;
  }

  /** Full pending list for the client: unsatisfied notices + ALL targeted EVERY_TIME notices (with satisfied flag). */
  async computePending(organizationId: string, userId: string): Promise<PendingConsentNoticeDTO[]> {
    const evaluated = await this.evaluateTargeted(organizationId, userId);
    return evaluated
      .filter(({ notice, satisfied }) => !satisfied || notice.frequency === ConsentFrequencyENUM.EVERY_TIME)
      .map(({ notice, callerRole, satisfied }) => this.toDTO(notice, callerRole, satisfied));
  }

  /** Throws ConsentRequiredException listing the blocking notices; no-op when clear. */
  async assertFeatureConsent(featureKey: ConsentFeatureKeyENUM, organizationId: string, userId: string): Promise<void> {
    await this.assertClear(
      organizationId,
      userId,
      (notice) => notice.gateType === ConsentGateTypeENUM.FEATURE && notice.featureKey === featureKey,
    );
  }

  async assertAppWideConsent(organizationId: string, userId: string): Promise<void> {
    await this.assertClear(organizationId, userId, (notice) => notice.gateType === ConsentGateTypeENUM.APP_WIDE);
  }

  async acknowledge(organizationId: string, userId: string, noticeId: string, dto: AcknowledgeConsentDTO): Promise<void> {
    // Writer-read: load via the write repo so a just-created/just-bumped
    // notice is visible immediately (same rationale as consentNotice.service.ts).
    const notice = await this.noticeRepo.findOne({ where: { noticeId } });
    if (!notice) {
      throw new NotFoundException(`Consent notice ${noticeId} not found`);
    }
    if (notice.status !== ConsentNoticeStatusENUM.ACTIVE) {
      throw new NotFoundException(`Consent notice ${noticeId} is not active`);
    }
    if (dto.noticeVersion !== notice.version) {
      throw new ConflictException(`Consent notice ${noticeId} is at version ${notice.version}, not ${dto.noticeVersion}`);
    }

    const callerRole = await this.getCallerOrgRole(userId, organizationId);
    if (!this.isTargeted(notice, callerRole)) {
      throw new ForbiddenException('This consent notice does not target your org role');
    }
    // Both ORG and PER_USER acknowledgements require the signer to be an
    // active org member — a platform admin browsing with no org role can be
    // BOUND by an empty-targetRoles notice but can never sign one.
    if (callerRole === null) {
      throw new ForbiddenException('Only an active org member may acknowledge a consent notice');
    }
    if (notice.ackMode === ConsentAckModeENUM.ORG && !orgRoleAtLeast(callerRole, notice.minAckRole!)) {
      throw new ForbiddenException(`Role ${callerRole} does not meet the minimum role required to sign on behalf of the org`);
    }

    const ackUserId = notice.ackMode === ConsentAckModeENUM.ORG ? null : userId;
    try {
      await this.ackRepo.insert({
        noticeId: notice.noticeId,
        noticeVersion: notice.version,
        organizationId,
        userId: ackUserId,
        ackedByUserId: userId,
        ackedByRole: callerRole,
        frequency: notice.frequency,
      });
    } catch (err) {
      if (isDuplicateAck(err)) {
        // Idempotent double-click: an ack row satisfying this gate already
        // exists (the ONCE-dedup partial unique indexes on ConsentAcknowledgement).
        return;
      }
      throw err;
    }

    const payload: ConsentAcknowledgedPayload = {
      noticeId: notice.noticeId,
      noticeVersion: notice.version,
      organizationId,
      userId: ackUserId,
      ackedByUserId: userId,
    };
    await this.events.sendMessage(CONSENT_ACKNOWLEDGED, payload);
  }

  private isTargeted(notice: ConsentNotice, callerRole: RoleENUM | null): boolean {
    if (notice.targetRoles.length === 0) return true;
    return callerRole !== null && notice.targetRoles.includes(callerRole);
  }

  private computeCanSign(notice: ConsentNotice, callerRole: RoleENUM | null): boolean {
    // Mirrors acknowledge()'s membership check: a caller with no active org
    // role (callerRole === null) gets 403'd there regardless of ackMode, so
    // canSign must report false for them too — a targeted-but-unbound
    // PER_USER notice would otherwise report canSign: true only to 403 on
    // the actual ack call.
    if (notice.ackMode === ConsentAckModeENUM.PER_USER) return callerRole !== null;
    return callerRole !== null && orgRoleAtLeast(callerRole, notice.minAckRole!);
  }

  private toDTO(notice: ConsentNotice, callerRole: RoleENUM | null, satisfied: boolean): PendingConsentNoticeDTO {
    return {
      noticeId: notice.noticeId,
      key: notice.key,
      title: notice.title,
      body: notice.body,
      version: notice.version,
      gateType: notice.gateType,
      featureKey: notice.featureKey,
      minAckRole: notice.minAckRole,
      ackMode: notice.ackMode,
      frequency: notice.frequency,
      canSign: this.computeCanSign(notice, callerRole),
      satisfied,
    };
  }

  /** Active notices matching `predicate` that target this caller, each evaluated for current satisfaction. */
  private async evaluateTargeted(
    organizationId: string,
    userId: string,
    predicate: (notice: ConsentNotice) => boolean = () => true,
  ): Promise<EvaluatedNotice[]> {
    const [notices, callerRole] = await Promise.all([this.getActiveNotices(), this.getCallerOrgRole(userId, organizationId)]);
    const targeted = notices.filter((notice) => predicate(notice) && this.isTargeted(notice, callerRole));
    const evaluated: EvaluatedNotice[] = [];
    for (const notice of targeted) {
      const satisfied = await this.isSatisfied(notice, organizationId, userId, callerRole);
      evaluated.push({ notice, callerRole, satisfied });
    }
    return evaluated;
  }

  private async assertClear(organizationId: string, userId: string, predicate: (notice: ConsentNotice) => boolean): Promise<void> {
    const evaluated = await this.evaluateTargeted(organizationId, userId, predicate);
    const blocking = evaluated.filter(({ satisfied }) => !satisfied).map(({ notice, callerRole, satisfied }) => this.toDTO(notice, callerRole, satisfied));
    if (blocking.length > 0) {
      throw new ConsentRequiredException(blocking);
    }
  }
}
