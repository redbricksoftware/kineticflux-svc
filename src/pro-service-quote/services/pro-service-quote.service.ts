import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository, FindOptionsWhere, IsNull, LessThan, QueryFailedError } from 'typeorm';
import {
  CreateProServiceQuoteDTO,
  Flow,
  FlowVersion,
  Organization,
  ProServiceQuote,
  ProServiceQuoteOrgRead,
  ProServiceQuoteRead,
  PreviewProServiceQuoteDTO,
  QuoteCloseReasonENUM,
  QuoteStatusENUM,
  RoleENUM,
  RoleMembership,
  UpdateProServiceQuoteDTO,
  User,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ActiveRequestError, ConcurrentModificationError } from '../errors.js';
import { assertValidTransition } from './state-machine.js';
import { EstimateService } from './estimate.service.js';
import { QuoteTextService } from './quote-text.service.js';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';
import { WebhookService } from './webhook.service.js';
import { decryptSecret, readKey } from '../utils/encrypt-secret.js';

interface SubmitArgs {
  organizationId: string;
  flowId: string;
  requesterUserId: string;
  body: CreateProServiceQuoteDTO;
}

interface PatchArgs {
  organizationId: string;
  quoteId: string;
  actorUserId: string;
  actorIsRequester: boolean;
  body: UpdateProServiceQuoteDTO;
}

/**
 * Narrow a thrown value to a Postgres unique-violation (SQLSTATE 23505) as
 * TypeORM surfaces it — same shape agents.service.ts's `isUniqueViolation`
 * checks for its own one-per-org partial unique index.
 */
function isUniqueViolation(err: unknown): boolean {
  return err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505';
}

@Injectable()
export class ProServiceQuoteService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProServiceQuoteService.name);

  constructor(
    @InjectRepository(ProServiceQuote) private readonly writeRepo: Repository<ProServiceQuote>,
    @InjectRepository(ProServiceQuote, 'read') private readonly readRepo: Repository<ProServiceQuote>,
    // proservicequ-1-5: there is deliberately NO default-connection Flow repo
    // here. Every flow write this service performs (the submit() claim, the
    // close-time flag clear) must run on the transactional EntityManager so it
    // commits with the quote row — a standalone writer repo is exactly the
    // out-of-transaction shape SVC-BUG-034 removed, so keeping one injected
    // only invites its reintroduction.
    @InjectRepository(Flow, 'read') private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versionReadRepo: Repository<FlowVersion>,
    @InjectRepository(Organization, 'read') private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(User, 'read') private readonly userReadRepo: Repository<User>,
    // psq-5: assignedAdminUserId is @IsUUID()-only in the DTO, so a
    // syntactically-valid but non-admin / nonexistent UUID would either strand a
    // non-admin as "the assigned admin" or hit the assignedAdmin FK and 500. We
    // verify the assignee holds a platform-admin RoleMembership before writing —
    // same membership shape PlatformAdminGuard checks for the ACTOR.
    @InjectRepository(RoleMembership, 'read') private readonly roleMembershipReadRepo: Repository<RoleMembership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly estimate: EstimateService,
    private readonly quoteText: QuoteTextService,
    private readonly settings: ProServiceQuoteSettingsService,
    private readonly webhook: WebhookService,
    private readonly events: KFEventEmitterV2,
  ) {}

  onApplicationBootstrap(): void {
    // Fail fast: PRO_SERVICE_WEBHOOK_KEY must be set or webhook secret delivery
    // will crash at runtime when a quote is submitted. Mirror assertMailProductionConfig.
    const key = process.env.PRO_SERVICE_WEBHOOK_KEY;
    if (!key) {
      throw new Error('PRO_SERVICE_WEBHOOK_KEY env var must be set — required for pro-service webhook secret encryption/decryption');
    }
    // proservicequ-1-6: presence alone was not enough. A key that is set but not
    // 32 bytes of hex (a truncated paste, a base64 value, a passphrase) passes a
    // presence check and then throws `encryption_key_must_be_32_bytes_hex` on the
    // FIRST quote submission — i.e. in front of a user, long after boot. readKey()
    // is the same validation encryptSecret/decryptSecret perform, run at boot.
    try {
      readKey(key);
    } catch {
      throw new Error('PRO_SERVICE_WEBHOOK_KEY must be 32 bytes of hex (64 hex characters) — required for pro-service webhook secret encryption/decryption');
    }
  }

  async preview(args: { organizationId: string; flowId: string; signal?: AbortSignal }): Promise<PreviewProServiceQuoteDTO> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: args.flowId, organizationId: args.organizationId },
    });
    if (!flow) throw new NotFoundException('flow_not_found');
    if (flow.proServiceQuoteActive) throw new ActiveRequestError();

    const nodes = await this.loadFlowNodes(flow);
    const minutesMap = await this.settings.readMinutesMap();
    const aggregate = this.estimate.aggregateMinutes(nodes, minutesMap);
    const orgConfig = await this.settings.readOrgConfig(args.organizationId);
    const settingsRow = await this.settings.readSingleton();
    const rate = this.settings.resolveRateBand(orgConfig, settingsRow);
    const text = await this.quoteText.generate({
      flowName: flow.name,
      componentBreakdown: aggregate.breakdown,
      organizationId: args.organizationId,
      flowId: args.flowId,
      signal: args.signal,
    });
    return {
      minutesLow: aggregate.low,
      minutesHigh: aggregate.high,
      rateLowPerHour: rate.low,
      rateHighPerHour: rate.high,
      costLow: this.estimate.computeCost(aggregate.low, rate.low),
      costHigh: this.estimate.computeCost(aggregate.high, rate.high),
      headlineSummary: text.headlineSummary,
      narrative: text.narrative,
      conversationSummary: text.conversationSummary,
      componentBreakdown: aggregate.breakdown,
    };
  }

  async submit(args: SubmitArgs): Promise<ProServiceQuote> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: args.flowId, organizationId: args.organizationId },
    });
    if (!flow) throw new NotFoundException('flow_not_found');
    // proservicequ-1-1: FAST PATH ONLY. This read hits the replica and happens
    // outside the write transaction, so on its own it is a TOCTOU race — two
    // concurrent submits both observe false and both proceed. It survives purely
    // to answer the common case without a write round-trip; the AUTHORITATIVE
    // gate is the conditional UPDATE inside the transaction below.
    if (flow.proServiceQuoteActive) throw new ActiveRequestError();

    // proservicequ-1-3: the persisted estimate is recomputed server-side from
    // the flow's own graph — the same loadFlowNodes + aggregateMinutes path
    // preview() uses — rather than trusting args.body.minutesLow/minutesHigh.
    // The DTO still carries those fields (web echoes back whatever preview()
    // returned, so rejecting them would break the client) but they are
    // deliberately IGNORED: @IsInt @Min(0) is no defence against a caller that
    // simply posts a smaller effort band than its flow actually warrants, and
    // these minutes drive the quoted price.
    const nodes = await this.loadFlowNodes(flow);
    const minutesMap = await this.settings.readMinutesMap();
    const aggregate = this.estimate.aggregateMinutes(nodes, minutesMap);

    const orgConfig = await this.settings.readOrgConfig(args.organizationId);
    const settingsRow = await this.settings.readSingleton();
    const rate = this.settings.resolveRateBand(orgConfig, settingsRow);

    const now = new Date();
    // Wrap quote insert + flow flag in one transaction so we never have a quote
    // without proServiceQuoteActive=true (or vice-versa) if the svc crashes mid-write.
    const saved = await this.dataSource.transaction(async (em) => {
      // proservicequ-1-1: CLAIM the one-active-quote slot with a conditional
      // UPDATE before inserting anything. `proServiceQuoteActive = false` in the
      // predicate makes this compare-and-set: the first transaction to reach it
      // takes the flow row's write lock, so a concurrent submit blocks here,
      // then sees the committed `true` and matches zero rows. Claiming BEFORE
      // the insert also means a failed insert rolls the flag back with it.
      const claim = await em
        .createQueryBuilder()
        .update(Flow)
        .set({ proServiceQuoteActive: true })
        .where('"flowId" = :flowId AND "organizationId" = :orgId AND "proServiceQuoteActive" = false', { flowId: args.flowId, orgId: args.organizationId })
        .execute();
      if (claim.affected !== 1) {
        // Zero rows: another submit won the race (or the flag was already true
        // and the replica read above was stale). Same error the pre-check
        // throws, so the controller still maps it to 409 ps_request_active.
        throw new ActiveRequestError();
      }

      const quote = em.create(ProServiceQuote, {
        organizationId: args.organizationId,
        flowId: args.flowId,
        requesterUserId: args.requesterUserId,
        status: QuoteStatusENUM.OPEN,
        estimatedMinutesLow: aggregate.low,
        estimatedMinutesHigh: aggregate.high,
        rateLowPerHour: rate.low,
        rateHighPerHour: rate.high,
        headlineSummary: args.body.headlineSummary,
        narrative: args.body.narrative,
        conversationSummary: args.body.conversationSummary ?? null,
        orgNotes: args.body.orgNotes ?? null,
        submittedAt: now,
      });
      try {
        return await em.save(ProServiceQuote, quote);
      } catch (err) {
        // `UQ_pro_service_quotes_flow_active` (migration 1780570000000) is the
        // belt-and-braces backstop for the case the flag itself has drifted out
        // of sync with the quote rows — the exact divergence proservicequ-1-1
        // describes. Translate it to the same 409 rather than a 500.
        if (isUniqueViolation(err)) throw new ActiveRequestError();
        throw err;
      }
    });

    this.events.emit('pro_service_quote.submitted', {
      organizationId: saved.organizationId,
      actorUserId: args.requesterUserId,
      quoteId: saved.id,
      flowId: saved.flowId,
      requesterUserId: saved.requesterUserId,
      estimatedMinutesLow: saved.estimatedMinutesLow,
      estimatedMinutesHigh: saved.estimatedMinutesHigh,
      rateLowPerHour: saved.rateLowPerHour,
      rateHighPerHour: saved.rateHighPerHour,
    });

    // Webhook delivery — fire-and-forget; failure must never surface to the
    // caller, but (ASMISC-7) it MUST be observable. A swallowed delivery failure
    // previously left ops blind to a quote they were supposed to act on. We now
    // inspect the {ok} result, WARN on a non-ok delivery or a thrown error, and
    // emit pro_service_quote.webhook_failed so an alert rule can pick it up.
    try {
      // proservicequ-1-6: reuse the settings singleton already fetched above for
      // the rate band. readSingleton() goes to the WRITER (it upserts a row on a
      // fresh DB), so re-reading it here was a second writer round-trip per
      // submit for a row we had in hand microseconds earlier.
      if (settingsRow.webhookUrl && settingsRow.webhookSecretEncrypted) {
        const secret = decryptSecret(settingsRow.webhookSecretEncrypted, process.env.PRO_SERVICE_WEBHOOK_KEY!);
        const [org, user] = await Promise.all([this.orgReadRepo.findOne({ where: { organizationId: args.organizationId } }), this.userReadRepo.findOne({ where: { userId: args.requesterUserId } })]);
        const result = await this.webhook.deliver({
          quote: saved,
          orgName: org?.name ?? '',
          requesterEmail: user?.emailOrUserName ?? null,
          baseUrl: process.env.WEB_BASE_URL ?? '',
          webhookUrl: settingsRow.webhookUrl,
          secret,
        });
        if (!result.ok) {
          this.logger.warn(`pro_service_quote webhook delivery not ok quoteId=${saved.id} statusCode=${result.statusCode ?? 'none'} detail=${result.detail ?? ''}`);
          // psq-4: forward result.detail onto the EVENT. A transport error
          // (deliver()'s catch → { ok:false, detail }) has no statusCode, so the
          // reason alone is 'status_none'; without detail an alert rule can't see
          // the real cause (getaddrinfo ENOTFOUND, ECONNREFUSED, TLS error, …).
          this.emitWebhookFailed(saved, `status_${result.statusCode ?? 'none'}`, result.detail);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`pro_service_quote webhook delivery threw quoteId=${saved.id} err=${message}`);
      this.emitWebhookFailed(saved, message, message);
    }

    return saved;
  }

  /**
   * ASMISC-7: make a swallowed webhook delivery failure observable to ops.
   * psq-4: `detail` carries the transport-level cause (DNS/connect error text)
   * so an alert rule sees WHY delivery failed, not just the status class — a
   * transport error has no statusCode, so `reason` collapses to `status_none`
   * on its own and the real cause used to reach only logger.warn.
   */
  private emitWebhookFailed(quote: ProServiceQuote, reason: string, detail?: string): void {
    this.events.emit('pro_service_quote.webhook_failed', {
      organizationId: quote.organizationId,
      quoteId: quote.id,
      flowId: quote.flowId,
      reason,
      ...(detail !== undefined && detail !== '' ? { detail } : {}),
    });
  }

  /**
   * psq-1: compare-and-set a status transition inside the caller's transaction.
   * Sets `status = to` only WHERE the row is still at `from` (the status
   * observed before the transition was decided). Matching zero rows means a
   * concurrent writer already transitioned the row, so throw
   * ConcurrentModificationError (mapped to 409) — the caller must not persist,
   * emit, or clear the flow flag. Mirrors submit()'s conditional flag claim.
   */
  private async claimStatusTransition(em: EntityManager, { id, organizationId }: ProServiceQuote, from: QuoteStatusENUM, to: QuoteStatusENUM): Promise<void> {
    // With the organization: the guard of main.ts refuses the statement without it (svc-1018-01).
    const claim = await em.createQueryBuilder().update(ProServiceQuote).set({ status: to }).where('id = :id AND "organizationId" = :organizationId AND status = :from', { id, organizationId, from }).execute();
    if (claim.affected !== 1) throw new ConcurrentModificationError();
  }

  /**
   * psq-5: verify a proposed assignee holds a PLATFORM-level RoleMembership
   * (PLATFORM_ADMIN or SUPER_ADMIN, org-null, active) — the same membership
   * shape PlatformAdminGuard requires of the ACTOR. A non-admin or nonexistent
   * user id yields a 400 (operator input error) instead of stranding a
   * non-admin as the assigned admin, or hitting the assignedAdmin FK as a 500.
   */
  private async assertAssigneeIsPlatformAdmin(userId: string): Promise<void> {
    const membership = await this.roleMembershipReadRepo.findOne({
      where: { userId, organizationId: IsNull(), isActive: true },
      relations: { role: true },
    });
    const roleENUM = membership?.role?.roleENUM;
    if (roleENUM !== RoleENUM.PLATFORM_ADMIN && roleENUM !== RoleENUM.SUPER_ADMIN) {
      throw new BadRequestException('assignee_not_platform_admin');
    }
  }

  async list(args: { organizationId: string; status?: QuoteStatusENUM; limit: number; cursor?: string }) {
    const where: FindOptionsWhere<ProServiceQuote> = { organizationId: args.organizationId };
    if (args.status) where.status = args.status;
    if (args.cursor) where.id = LessThan(args.cursor);
    const limit = Math.min(Math.max(args.limit, 1), 200);
    const items = await this.readRepo.find({
      where,
      order: { id: 'DESC' }, // UUIDv7 monotonic — equivalent to createdAt DESC
      take: limit + 1,
    });
    const hasMore = items.length > limit;
    const trimmed = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore ? trimmed[trimmed.length - 1].id : null;
    return { items: trimmed, nextCursor };
  }

  async getOwn(args: { organizationId: string; quoteId: string }): Promise<ProServiceQuote> {
    const row = await this.readRepo.findOne({
      where: { id: args.quoteId, organizationId: args.organizationId },
    });
    if (!row) throw new NotFoundException('quote_not_found');
    return row;
  }

  /**
   * Writes what this request changed, and nothing else: save() writes every column that differs
   * from the row, so a change of the notes put back the status of before a close that came in
   * between (svc-089-01). Returns the row as it is then.
   */
  private async saveChanges(em: EntityManager, before: ProServiceQuote, quote: ProServiceQuote): Promise<ProServiceQuote> {
    const key = { id: quote.id, organizationId: quote.organizationId };
    const changes = Object.fromEntries(Object.entries(quote).filter(([column, value]) => value !== before[column as keyof ProServiceQuote]));
    if (Object.keys(changes).length > 0) await em.update(ProServiceQuote, key, changes);
    return em.findOneByOrFail(ProServiceQuote, key);
  }

  async patchOrg(args: PatchArgs): Promise<ProServiceQuote> {
    const quote = await this.writeRepo.findOne({
      where: { id: args.quoteId, organizationId: args.organizationId },
    });
    if (!quote) throw new NotFoundException('quote_not_found');

    // psq-1: snapshot the status the guard below decides against, BEFORE it is
    // mutated. The transactional compare-and-set re-asserts it under the row
    // lock so a concurrent transition can't slip through the out-of-txn read.
    const expectedStatus = quote.status;
    const before = { ...quote };

    let touchedNotes = false;
    let touchedStatus = false;

    if (args.body.orgNotes !== undefined) {
      quote.orgNotes = args.body.orgNotes;
      touchedNotes = true;
    }

    if (args.body.status !== undefined && args.body.status !== quote.status) {
      if (args.body.status !== QuoteStatusENUM.CLOSED) {
        throw new BadRequestException('only_close_allowed_on_org_surface');
      }
      if (!(args.actorIsRequester && quote.status === QuoteStatusENUM.OPEN)) {
        throw new ForbiddenException('cannot_close');
      }
      assertValidTransition(quote.status, QuoteStatusENUM.CLOSED);
      quote.status = QuoteStatusENUM.CLOSED;
      quote.closedAt = new Date();
      quote.closedByUserId = args.actorUserId;
      quote.closeReason = QuoteCloseReasonENUM.REJECTED_BY_REQUESTER;
      touchedStatus = true;
    }

    // SVC-BUG-034: the quote save and the flow's proServiceQuoteActive clear
    // must commit together — a crash between two separate writes would leave
    // the quote CLOSED while the flag stays true, and nothing ever resets the
    // flag once a quote is CLOSED, so the flow would be permanently unable to
    // request another quote. Wrapped in one dataSource.transaction, symmetric
    // with submit() (:104).
    const saved = await this.dataSource.transaction(async (em) => {
      if (touchedStatus) {
        // psq-1: optimistic compare-and-set on the status transition. Two
        // concurrent closes both read the OPEN snapshot outside the txn and both
        // pass the guard above; this conditional UPDATE (WHERE status = the
        // observed status) lets exactly ONE win under the row lock. The loser
        // matches zero rows and throws, rolling back before em.save / the flag
        // clear / the emit — so no duplicate `closed` event and no flag drift.
        await this.claimStatusTransition(em, quote, expectedStatus, quote.status);
      }
      const savedQuote = await this.saveChanges(em, before, quote);
      if (touchedStatus && savedQuote.status === QuoteStatusENUM.CLOSED && savedQuote.flowId) {
        // svc-30-F1: include organizationId in every tenant-scoped UPDATE so the
        // dev/CI MissingOrgFilterGuard is satisfied and defense-in-depth is held.
        await em.update(Flow, { flowId: savedQuote.flowId, organizationId: savedQuote.organizationId }, { proServiceQuoteActive: false });
      }
      return savedQuote;
    });

    if (touchedStatus && saved.status === QuoteStatusENUM.CLOSED) {
      this.events.emit('pro_service_quote.closed', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        closeReason: saved.closeReason,
        closedByUserId: saved.closedByUserId,
      });
    }
    if (touchedNotes) {
      this.events.emit('pro_service_quote.notes_updated', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        field: 'orgNotes',
      });
    }
    return saved;
  }

  // ---------------------------------------------------------------------------
  // Admin surface
  // ---------------------------------------------------------------------------

  // svc-30-F2: listAll is an intentional cross-org admin read (PLATFORM_ADMIN).
  // Use a QueryBuilder with the @cross-org marker so the dev/CI MissingOrgFilterGuard
  // is satisfied when no orgId is provided.
  async listAll(args: { status?: QuoteStatusENUM; orgId?: string; limit: number; cursor?: string }) {
    const limit = Math.min(Math.max(args.limit, 1), 200);
    const qb = this.readRepo
      .createQueryBuilder('q')
      .comment('@cross-org: PLATFORM_ADMIN list all quotes')
      .orderBy('q.id', 'DESC')
      .take(limit + 1);
    if (args.status) qb.andWhere('q.status = :status', { status: args.status });
    if (args.orgId) qb.andWhere('q.organizationId = :orgId', { orgId: args.orgId });
    if (args.cursor) qb.andWhere('q.id < :cursor', { cursor: args.cursor });
    const items = await qb.getMany();
    const hasMore = items.length > limit;
    const trimmed = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore ? trimmed[trimmed.length - 1].id : null;
    return { items: trimmed.map((q) => this.toRead(q)), nextCursor };
  }

  // ASMISC-20: @cross-org: PLATFORM_ADMIN viewing any org's quote — intentional.
  // The `.comment('@cross-org: …')` marker opts this org-unscoped read out of the
  // dev-only MissingOrgFilterGuard so admin quote management is testable in
  // non-prod (NODE_ENV !== 'production') without tripping MissingOrgFilterError.
  async getAny(quoteId: string): Promise<ProServiceQuote | null> {
    return this.readRepo.createQueryBuilder('q').comment('@cross-org: PLATFORM_ADMIN reads any org quote by id').where('q.id = :quoteId', { quoteId }).getOne();
  }

  // ASMISC-20: @cross-org: PLATFORM_ADMIN patching any org's quote — intentional.
  async patchAdmin(args: { quoteId: string; actorUserId: string; body: UpdateProServiceQuoteDTO }): Promise<ProServiceQuote> {
    const quote = await this.writeRepo.createQueryBuilder('q').comment('@cross-org: PLATFORM_ADMIN loads any org quote by id for admin patch').where('q.id = :quoteId', { quoteId: args.quoteId }).getOne();
    if (!quote) throw new NotFoundException('quote_not_found');

    // psq-1: snapshot the status BEFORE any mutation for the transactional
    // compare-and-set (see patchOrg / claimStatusTransition).
    const expectedStatus = quote.status;
    const before = { ...quote };

    let changedAdminNotes = false;
    let changedOrgNotes = false;
    let changedAssigned = false;
    let statusTo: QuoteStatusENUM | null = null;

    if (args.body.adminNotes !== undefined) {
      quote.adminNotes = args.body.adminNotes;
      changedAdminNotes = true;
    }
    // psq-2: the DTO carries orgNotes (admin→org communication, per the entity
    // doc) but patchAdmin used to ignore it — an admin PATCH setting orgNotes
    // 200'd with the value silently dropped. Mirror patchOrg so an admin can
    // author org-visible notes.
    if (args.body.orgNotes !== undefined) {
      quote.orgNotes = args.body.orgNotes;
      changedOrgNotes = true;
    }
    if (args.body.assignedAdminUserId !== undefined) {
      // psq-5: reject a non-admin / nonexistent assignee with a 400 rather than
      // stranding a non-admin as "the assigned admin" or letting the FK 500.
      await this.assertAssigneeIsPlatformAdmin(args.body.assignedAdminUserId);
      quote.assignedAdminUserId = args.body.assignedAdminUserId;
      changedAssigned = true;
    }

    if (args.body.status !== undefined && args.body.status !== quote.status) {
      assertValidTransition(quote.status, args.body.status);
      statusTo = args.body.status;
      quote.status = args.body.status;
      if (args.body.status === QuoteStatusENUM.IN_PROGRESS) {
        quote.inProgressAt = new Date();
        if (!quote.assignedAdminUserId) {
          quote.assignedAdminUserId = args.actorUserId;
          changedAssigned = true;
        }
      } else if (args.body.status === QuoteStatusENUM.CLOSED) {
        quote.closedAt = new Date();
        quote.closedByUserId = args.actorUserId;
        quote.closeReason = args.body.closeReason ?? QuoteCloseReasonENUM.RESOLVED;
      }
    }

    // SVC-BUG-034: same rationale as patchOrg — save the quote and (when
    // closing) clear the flow's proServiceQuoteActive flag in ONE
    // transaction so a crash between the two writes can never strand the
    // flow with a CLOSED quote and a still-true flag.
    const saved = await this.dataSource.transaction(async (em) => {
      if (statusTo !== null) {
        // psq-1: compare-and-set the transition under the row lock. An
        // interleaved admin-IN_PROGRESS + requester-CLOSE both read the same
        // snapshot out-of-txn; this lets exactly one win. The loser throws and
        // rolls back before em.save / the flag clear / the emit — no duplicate
        // in_progress/closed events, no proServiceQuoteActive drift.
        await this.claimStatusTransition(em, quote, expectedStatus, statusTo);
      }
      const savedQuote = await this.saveChanges(em, before, quote);
      if (statusTo === QuoteStatusENUM.CLOSED && savedQuote.flowId) {
        // Flow PK is flowId — use { flowId: ... } not { id: ... }
        // svc-30-F1: include organizationId so patchAdmin also satisfies the
        // tenant-scoped UPDATE convention (quote is loaded by admin but
        // organizationId is still available and correct for the target org).
        await em.update(Flow, { flowId: savedQuote.flowId, organizationId: savedQuote.organizationId }, { proServiceQuoteActive: false });
      }
      return savedQuote;
    });

    if (statusTo === QuoteStatusENUM.IN_PROGRESS) {
      this.events.emit('pro_service_quote.in_progress', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        assignedAdminUserId: saved.assignedAdminUserId,
      });
    }
    if (statusTo === QuoteStatusENUM.CLOSED) {
      this.events.emit('pro_service_quote.closed', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        closeReason: saved.closeReason,
        closedByUserId: saved.closedByUserId,
      });
    }
    if (changedAdminNotes) {
      this.events.emit('pro_service_quote.notes_updated', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        field: 'adminNotes',
      });
    }
    if (changedOrgNotes) {
      // psq-2: same field-granular notes_updated event patchOrg emits for the
      // org-authored path — an admin writing org-visible notes is observable too.
      this.events.emit('pro_service_quote.notes_updated', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        field: 'orgNotes',
      });
    }
    if (changedAssigned) {
      this.events.emit('pro_service_quote.assigned', {
        organizationId: saved.organizationId,
        actorUserId: args.actorUserId,
        quoteId: saved.id,
        assignedAdminUserId: saved.assignedAdminUserId,
      });
    }
    return saved;
  }

  /**
   * ADMIN-FACING projection — includes `adminNotes`. Only
   * `pro-service-quote-admin.controller.ts` may call this. Org-facing routes
   * MUST call `toOrgRead()` instead (DTO-SEC-038/SVC-SEC-243).
   *
   * psq-3: `organizationName`/`flowName`/`requesterEmail` are declared on
   * `ProServiceQuoteRead` but NOT yet wired — every call site passed
   * `(row, null, null, null)`, so they were permanently null. The dead
   * enrichment params were dropped; the fields stay on the DTO (a cross-repo
   * shape change is out of scope) and are emitted as `null` until a future pass
   * wires the org/flow/requester lookups.
   */
  toRead(quote: ProServiceQuote): ProServiceQuoteRead {
    return {
      id: quote.id,
      organizationId: quote.organizationId,
      organizationName: null,
      flowId: quote.flowId,
      flowName: null,
      requesterUserId: quote.requesterUserId,
      requesterEmail: null,
      status: quote.status,
      assignedAdminUserId: quote.assignedAdminUserId,
      estimatedMinutesLow: quote.estimatedMinutesLow,
      estimatedMinutesHigh: quote.estimatedMinutesHigh,
      rateLowPerHour: quote.rateLowPerHour,
      rateHighPerHour: quote.rateHighPerHour,
      headlineSummary: quote.headlineSummary,
      narrative: quote.narrative,
      conversationSummary: quote.conversationSummary,
      orgNotes: quote.orgNotes,
      adminNotes: quote.adminNotes,
      submittedAt: quote.submittedAt.toISOString(),
      inProgressAt: quote.inProgressAt?.toISOString() ?? null,
      closedAt: quote.closedAt?.toISOString() ?? null,
      closedByUserId: quote.closedByUserId,
      closeReason: quote.closeReason,
      createdAt: quote.createdAt.toISOString(),
      updatedAt: quote.updatedAt.toISOString(),
    };
  }

  /**
   * ORG-FACING projection — everything `toRead()` returns EXCEPT
   * `adminNotes`. DTO-SEC-038/SVC-SEC-243: `adminNotes` is internal
   * admin-only commentary (entity doc: "NOT returned to the requesting
   * org") that the single shared `toRead()` mapper was disclosing to the
   * requesting org via every org-facing read route (submit/list/get/patch).
   * Every route in `pro-service-quote.controller.ts` (the org-scoped
   * controller) must call this, never `toRead()`.
   */
  toOrgRead(quote: ProServiceQuote): ProServiceQuoteOrgRead {
    const { adminNotes: _adminNotes, ...orgRead } = this.toRead(quote);
    return orgRead;
  }

  /**
   * Reads the FlowVersion row pointed to by the flow's publishedVersionId (preferred)
   * or draftVersionId (fallback), then returns its `nodes` array.
   *
   * organizationId is always included in the where clause (tenant-isolation:
   * loadFlowNodes-org-predicate) so the read is scoped to the owning org and
   * satisfies the dev/CI MissingOrgFilterGuard.
   *
   * If neither pointer exists (e.g. a brand-new flow not yet saved), returns [].
   */
  private async loadFlowNodes(flow: Flow): Promise<unknown[]> {
    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    if (!versionId) return [];
    const version = await this.versionReadRepo.findOne({
      where: { flowVersionId: versionId, organizationId: flow.organizationId },
    });
    if (!version) return [];
    const data = version.data;
    return Array.isArray(data.nodes) ? data.nodes : [];
  }
}
