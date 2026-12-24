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
import { FindOptionsWhere, In, IsNull, MoreThan, QueryFailedError, Repository } from 'typeorm';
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

  // SVC-PERF-003: per-request cache of getCallerOrgRole(), keyed by an opaque
  // "request scope" object (ConsentGuard passes the raw HTTP request). A
  // single request can trigger up to two evaluation calls (assertAppWideConsent
  // + assertFeatureConsent via @RequiresConsent) that each need the caller's
  // org role — without this, that's an uncached membershipReadRepo.findOne
  // PER call. A WeakMap means every entry's lifetime is tied to its
  // request-scope object: no TTL, no manual invalidation, and no cross-request
  // leakage (a second request's object is a different key, and the first
  // entry is GC'd once the request object itself is). Callers with no
  // request-scope object (computePending's controller call, acknowledge())
  // fall through to the uncached lookup — correctness is identical either
  // way, they just don't get the reuse.
  private readonly callerRoleCache = new WeakMap<object, Map<string, Promise<RoleENUM | null>>>();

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

  /** getCallerOrgRole(), reused across calls that share the same requestScope object (see callerRoleCache). */
  private getCallerOrgRoleCached(userId: string, organizationId: string, requestScope?: object): Promise<RoleENUM | null> {
    if (!requestScope) return this.getCallerOrgRole(userId, organizationId);
    let perRequest = this.callerRoleCache.get(requestScope);
    if (!perRequest) {
      perRequest = new Map();
      this.callerRoleCache.set(requestScope, perRequest);
    }
    const cacheKey = `${userId}:${organizationId}`;
    let pending = perRequest.get(cacheKey);
    if (!pending) {
      pending = this.getCallerOrgRole(userId, organizationId);
      perRequest.set(cacheKey, pending);
    }
    return pending;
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

  /** Full pending list for the client, with those that the caller only has to sign: unsatisfied notices + ALL EVERY_TIME notices (with satisfied flag). */
  async computePending(organizationId: string, userId: string): Promise<PendingConsentNoticeDTO[]> {
    const evaluated = await this.evaluate(organizationId, userId, (notice, callerRole) => this.isTargeted(notice, callerRole) || this.signsForOrg(notice, callerRole));
    return evaluated.filter(({ notice, satisfied }) => !satisfied || notice.frequency === ConsentFrequencyENUM.EVERY_TIME).map(({ notice, callerRole, satisfied }) => this.toDTO(notice, callerRole, satisfied));
  }

  /**
   * Throws ConsentRequiredException listing the blocking notices; no-op when clear.
   * `requestScope` (optional) lets ConsentGuard share one getCallerOrgRole
   * lookup across this call and a sibling assertAppWideConsent/assertFeatureConsent
   * call within the same request (SVC-PERF-003) — see callerRoleCache.
   */
  async assertFeatureConsent(featureKey: ConsentFeatureKeyENUM, organizationId: string, userId: string, requestScope?: object): Promise<void> {
    await this.assertClear(organizationId, userId, (notice) => notice.gateType === ConsentGateTypeENUM.FEATURE && notice.featureKey === featureKey, requestScope, true);
  }

  async assertAppWideConsent(organizationId: string, userId: string, requestScope?: object): Promise<void> {
    await this.assertClear(organizationId, userId, (notice) => notice.gateType === ConsentGateTypeENUM.APP_WIDE, requestScope);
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
    // Both ORG and PER_USER acknowledgements require the signer to be an active org member.
    if (callerRole === null) {
      throw new ForbiddenException('Only an active org member may acknowledge a consent notice');
    }
    if (!this.isTargeted(notice, callerRole) && !this.signsForOrg(notice, callerRole)) {
      throw new ForbiddenException('This consent notice does not target your org role');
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

  /**
   * Without a role in the organization nobody is asked: they could never sign, and
   * staff would be locked out of the support routes (svc-045-01). But that does not
   * stand for an acceptance, so a feature stays closed to them (D89).
   */
  private isTargeted(notice: ConsentNotice, callerRole: RoleENUM | null): boolean {
    if (callerRole === null) return false;
    return notice.targetRoles.length === 0 || notice.targetRoles.includes(callerRole);
  }

  /** May sign for the whole organization, whichever roles the notice is aimed at. (svc-045-02) */
  private signsForOrg(notice: ConsentNotice, callerRole: RoleENUM | null): boolean {
    return notice.ackMode === ConsentAckModeENUM.ORG && this.computeCanSign(notice, callerRole);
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

  /**
   * Active notices matching `predicate` that `concerns` this caller, each evaluated for current satisfaction.
   *
   * SVC-PERF-003: filters the (10s-cached) notice list against `predicate`
   * BEFORE fetching the caller's org role — when no notice survives the
   * predicate, getCallerOrgRole is never called, so a request with no
   * pending notices costs zero DB queries here (matching ConsentGuard's
   * docstring, which the unconditional role lookup used to contradict).
   */
  private async evaluate(organizationId: string, userId: string, concerns: (notice: ConsentNotice, callerRole: RoleENUM | null) => boolean, predicate: (notice: ConsentNotice) => boolean = () => true, requestScope?: object): Promise<EvaluatedNotice[]> {
    const notices = await this.getActiveNotices();
    const candidates = notices.filter(predicate);
    if (candidates.length === 0) return [];
    const callerRole = await this.getCallerOrgRoleCached(userId, organizationId, requestScope);
    const concerning = candidates.filter((notice) => concerns(notice, callerRole));
    if (concerning.length === 0) return [];
    // Batch all satisfaction lookups into one IN (...) query instead of N sequential findOnes.
    const noticeIds = concerning.map((n) => n.noticeId);
    const acks = await this.ackReadRepo.find({
      where: { organizationId, noticeId: In(noticeIds) },
    });
    const nowMs = Date.now();
    const evaluated: EvaluatedNotice[] = concerning.map((notice) => {
      const needsOrgAck = notice.ackMode === ConsentAckModeENUM.ORG;
      const minCreatedAtMs = notice.frequency === ConsentFrequencyENUM.EVERY_TIME ? nowMs - notice.everyTimeTtlHours * 3600_000 : -Infinity;
      const satisfied = acks.some(
        (ack) =>
          ack.noticeId === notice.noticeId &&
          ack.noticeVersion === notice.version &&
          (needsOrgAck ? ack.userId === null : ack.userId === userId) &&
          (minCreatedAtMs === -Infinity || ack.createdAt.getTime() > minCreatedAtMs),
      );
      return { notice, callerRole, satisfied };
    });
    return evaluated;
  }

  private async assertClear(organizationId: string, userId: string, predicate: (notice: ConsentNotice) => boolean, requestScope?: object, closedToOutsiders = false): Promise<void> {
    const evaluated = await this.evaluate(organizationId, userId, (notice, callerRole) => (closedToOutsiders && callerRole === null) || this.isTargeted(notice, callerRole), predicate, requestScope);
    const blocking = evaluated.filter(({ satisfied }) => !satisfied).map(({ notice, callerRole, satisfied }) => this.toDTO(notice, callerRole, satisfied));
    if (blocking.length > 0) {
      throw new ConsentRequiredException(blocking);
    }
  }
}
