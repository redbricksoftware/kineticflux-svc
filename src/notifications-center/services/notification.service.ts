import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import type { NotificationDTO, NotificationListDTO } from '@kineticflux/shared-dto/notification/notification.dto';
import type { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import { PermissionENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { createHash } from 'node:crypto';
import { EntityManager, In, IsNull, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { MailService } from '../../mail/mail.service.js';
import { RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';
import { notificationFanoutChannel } from '../../shared/eventing/fanout.constants.js';

export interface CreateNotificationInput {
  organizationId: string;
  userId: string;
  type: NotificationTypeENUM;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;

interface NotificationCursorPayload {
  /** ISO-8601 UTC, microsecond precision when Postgres supplied it (see `CURSOR_CREATED_AT_SQL`). */
  createdAt: string;
  notificationId: string;
}

const CURSOR_UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The keyset sort value, rendered by Postgres at FULL precision.
 *
 * `notifications.createdAt` is a `timestamptz` stamped server-side by `now()`,
 * which resolves to microseconds; the pg driver truncates that to milliseconds
 * when it hydrates the JS `Date` on the entity. A cursor built from the entity
 * therefore points at an instant strictly EARLIER than the row it came from, and
 * every same-millisecond neighbour in between is skipped on the next page —
 * realistic here because `emitBillingEvent` writes a whole fan-out inside one
 * transaction. Selecting the value as text keeps the boundary exact while the
 * predicate and ORDER BY stay on the bare column, so the
 * `(organizationId, createdAt)` index still serves the query (comparing against
 * `date_trunc('milliseconds', …)` would have cost that).
 */
const CURSOR_CREATED_AT_SQL = `to_char("n"."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const CURSOR_CREATED_AT_ALIAS = 'cursorCreatedAt';

/**
 * Opaque pagination cursor for `listForUser`. Unlike token-svc's
 * `usage-cursor.ts` this is NOT HMAC-signed: the list query always filters by
 * the caller's own `(organizationId, userId)` server-side (from the `:orgId`
 * path param + JWT `sub`), so the cursor is only ever used as an additional
 * keyset boundary on rows the caller could already see — an attacker gains
 * nothing by forging one. Malformed input still 400s rather than reaching
 * Postgres as an invalid param.
 */
function encodeCursor(payload: NotificationCursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeCursor(cursor: string): NotificationCursorPayload {
  try {
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<NotificationCursorPayload>;
    if (typeof payload.createdAt !== 'string' || typeof payload.notificationId !== 'string') {
      throw new Error('malformed notification cursor');
    }
    // A well-formed ENVELOPE is not a well-formed cursor: both fields are handed
    // to Postgres as query parameters, so each is checked against the shape its
    // column accepts. Without this, `{"createdAt":"garbage"}` survived the
    // typeof check and reached the driver as an Invalid Date — a 500, which is
    // exactly what the paragraph above promises never happens.
    if (Number.isNaN(Date.parse(payload.createdAt))) {
      throw new Error('notification cursor createdAt is not a timestamp');
    }
    if (!CURSOR_UUID_RX.test(payload.notificationId)) {
      throw new Error('notification cursor notificationId is not a uuid');
    }
    return payload as NotificationCursorPayload;
  } catch {
    throw new BadRequestException('invalid cursor');
  }
}

export interface EmitBillingEventResult {
  /**
   * Number of in-app Notification rows created. One per resolved recipient on a
   * first delivery; 0 when the whole event was a duplicate the claim table
   * suppressed (SVC-BUG-111) — which is the signal a retrying producer wants.
   */
  created: number;
}

/**
 * SVC-BUG-111: how long a claimed (event, recipient) pair suppresses a repeat.
 *
 * Must comfortably exceed token-svc's retry horizon (BullMQ `attempts: 6` plus
 * the Task-16 reconcile sweep that re-enqueues NULL-`delivered_at` rows), which
 * is what produces the duplicates. It is also the blast radius of the content-hash
 * fallback key: two genuinely different events whose org/type/title/body/data are
 * byte-identical within the window collapse into one delivery. For billing
 * threshold alerts that is the desired behavior anyway ("don't tell me the same
 * thing twice today"), and it disappears entirely once the producer stamps a real
 * event id (see `deriveBillingEventKey`).
 *
 * Exported because it is also a FLOOR on claim retention:
 * `BillingEventDeliveriesPruneScheduler` must never delete a claim younger than
 * this, or the prune itself re-opens the duplicate this window suppresses.
 */
export const BILLING_EVENT_DEDUPE_WINDOW_HOURS = 24;

/**
 * Deterministic JSON with keys sorted at every level, so two structurally equal
 * payloads hash identically regardless of property order. `JSON.stringify` alone
 * preserves insertion order and would give a retry a different hash if the
 * producer ever rebuilt the object with its keys in another order.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * The identity of one logical billing event, used as the dedupe key.
 *
 * PREFERRED: the producer-supplied `BillingEventDTO.eventId` — the cross-repo
 * half of SVC-BUG-111, now landed (declared `@IsOptional() @IsUUID()` in
 * shared-dto and stamped by token-svc on send). When it is present the dedupe
 * key is exact and the content hash below is never reached. The two `data` bag
 * lookups remain for legacy/ad-hoc callers that predate the declared field;
 * that bag is free-form and survives the global ValidationPipe's whitelist
 * as-is, so it stays a valid way to supply an id.
 *
 * FALLBACK: a hash of everything that makes the event what it is. A token-svc
 * retry re-sends a byte-identical body (only the HMAC nonce in the header is
 * re-minted, which is precisely why the nonce replay guard never caught these),
 * so the hash is stable across the retries this exists to collapse. `data` is
 * canonicalized so key order cannot change the hash.
 *
 * Excluded from the hash: `recipientUserIds`/`emailRecipients`. Recipient
 * identity lives in the claim's `recipientKey`, so a retry that resolves a
 * slightly different recipient set still dedupes per-recipient — and a recipient
 * added between attempts correctly gets a first delivery.
 */
export function deriveBillingEventKey(dto: BillingEventDTO): string {
  const producerId: unknown = dto.eventId ?? dto.data?.['eventId'] ?? dto.data?.['billingEventId'];
  if (typeof producerId === 'string' && producerId.length > 0) return `id:${producerId}`;

  const hash = createHash('sha256')
    .update(canonicalJson({ organizationId: dto.organizationId, type: dto.type, title: dto.title, body: dto.body, data: dto.data ?? {} }))
    .digest('hex');
  return `sha256:${hash}`;
}

interface ResolvedNotificationPreferences {
  emailEnabled: boolean;
  disabledTypes: NotificationTypeENUM[];
}

// SPEC (2026-07-05-thresholds-trueup-and-notifications-design.md §"Channel
// selection"): in-app is always on; email/webhook are opt-IN. Until the prefs
// CRUD ships (tracked separately — see Task 20 brief note 3), every user's
// `notificationPreferences` jsonb bag is unset, so the sane default here is
// "no email" — a user must explicitly set emailEnabled:true to receive one.
const DEFAULT_NOTIFICATION_PREFERENCES: ResolvedNotificationPreferences = { emailEnabled: false, disabledTypes: [] };

/**
 * Defensively parses `User.notificationPreferences` (free-form jsonb,
 * `Record<string, unknown> | undefined`) into a well-typed preferences
 * object. Any missing/malformed field falls back to the opt-out-safe default
 * rather than throwing — this bag is producer-free-form storage, not a
 * validated DTO on read.
 */
function parseNotificationPreferences(raw: Record<string, unknown> | null | undefined): ResolvedNotificationPreferences {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  const emailEnabled = typeof raw['emailEnabled'] === 'boolean' ? raw['emailEnabled'] : DEFAULT_NOTIFICATION_PREFERENCES.emailEnabled;
  const rawDisabled = raw['disabledTypes'];
  const disabledTypes = Array.isArray(rawDisabled) ? rawDisabled.filter((t): t is NotificationTypeENUM => typeof t === 'string') : [...DEFAULT_NOTIFICATION_PREFERENCES.disabledTypes];
  return { emailEnabled, disabledTypes };
}

function clampLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.floor(limit), MAX_LIST_LIMIT);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * The exact sort value for a page's last row: the raw Postgres rendering when
 * the query supplied it, else the entity's own (millisecond) timestamp. The
 * fallback keeps a page navigable if the raw column is ever missing rather than
 * emitting a cursor with no timestamp at all — it just restores the old
 * same-millisecond skip risk for that one boundary.
 */
function cursorCreatedAt(rawRow: Partial<Record<typeof CURSOR_CREATED_AT_ALIAS, string>> | undefined, row: Notification): string {
  const exact = rawRow?.[CURSOR_CREATED_AT_ALIAS];
  return typeof exact === 'string' && exact.length > 0 ? exact : toIsoString(row.createdAt);
}

export function toNotificationDTO(row: Notification): NotificationDTO {
  return {
    notificationId: row.notificationId,
    organizationId: row.organizationId,
    userId: row.userId,
    type: row.type,
    title: row.title,
    body: row.body,
    data: row.data,
    readAt: row.readAt ? toIsoString(row.readAt) : null,
    createdAt: toIsoString(row.createdAt),
  };
}

/**
 * In-app notification center — the svc-hosted general notification
 * subsystem (Flux D Phase 4, Task 18). Fed by `BillingEventDTO` (token-svc →
 * svc bridge, Task 20) plus direct svc-side producers.
 *
 * Write repo for mutations (`create`, `markRead`, `markAllRead`); `'read'`
 * repo for queries (`listForUser`, `unreadCount`) per the read-replica
 * convention.
 */
@Injectable()
export class NotificationService {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    @InjectRepository(Notification) private readonly notificationsRepo: Repository<Notification>,
    @InjectRepository(Notification, 'read') private readonly notificationsReadRepo: Repository<Notification>,
    @InjectRepository(RoleMembership, 'read') private readonly roleMembershipReadRepo: Repository<RoleMembership>,
    @InjectRepository(User, 'read') private readonly userReadRepo: Repository<User>,
    private readonly events: KFEventEmitterV2,
    private readonly bus: RedisFanoutBus,
    private readonly mailer: MailService,
  ) {}

  async create(input: CreateNotificationInput): Promise<Notification> {
    const row = await this.notificationsRepo.save(
      this.notificationsRepo.create({
        organizationId: input.organizationId,
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body,
        data: input.data ?? {},
        readAt: null,
      }),
    );

    await this.events.sendMessage('notification.created', {
      notificationId: row.notificationId,
      organizationId: row.organizationId,
      userId: row.userId,
      type: row.type,
    });

    // Live bell update, published cluster-wide: this pod is almost never the
    // one holding the recipient's `EventSource` (the only producer today is the
    // token-svc billing bridge, which lands on an arbitrary pod). Whichever pod
    // holds that stream is subscribed to `kf:notify:<userId>` and fans the frame
    // into its local Subject; a pod with no stream for this user simply isn't
    // subscribed. Best-effort by contract — `publish` never throws, so a Redis
    // blip cannot fail a create whose row is already committed, and the web
    // client's `refetchInterval` on the unread count is the correctness
    // backstop. (ADR 2026-08-02, P1.)
    await this.bus.publish(notificationFanoutChannel(row.userId), { type: 'notification.created', notification: toNotificationDTO(row) });

    return row;
  }

  /**
   * Cursor-paged list scoped to `(organizationId, userId)` — mirrors
   * `usage.service.listForOrg`'s keyset-pagination shape: order by
   * `(createdAt, notificationId)` DESC, fetch `limit + 1` to detect a next
   * page, cursor encodes the last row's sort key.
   */
  async listForUser(organizationId: string, userId: string, opts: { cursor?: string; limit?: number } = {}): Promise<NotificationListDTO> {
    const take = clampLimit(opts.limit);
    const qb = this.notificationsReadRepo.createQueryBuilder('n').addSelect(CURSOR_CREATED_AT_SQL, CURSOR_CREATED_AT_ALIAS).where('n.organizationId = :organizationId', { organizationId }).andWhere('n.userId = :userId', { userId });

    if (opts.cursor) {
      const decoded = decodeCursor(opts.cursor);
      // The casts are explicit rather than left to parameter-type inference: the
      // boundary is a text-encoded timestamp (microseconds included) and a text
      // uuid, and this is the one comparison in the module whose correctness the
      // driver cannot check for us.
      qb.andWhere('(n.createdAt, n.notificationId) < (CAST(:cAt AS timestamptz), CAST(:cId AS uuid))', { cAt: decoded.createdAt, cId: decoded.notificationId });
    }

    qb.orderBy('n.createdAt', 'DESC')
      .addOrderBy('n.notificationId', 'DESC')
      .take(take + 1);

    // `raw[i]` is the row `entities[i]` was built from — the query has no joins,
    // so the two arrays are one-to-one and in the same order.
    const { entities: rows, raw } = await qb.getRawAndEntities<Partial<Record<typeof CURSOR_CREATED_AT_ALIAS, string>>>();
    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;
    const lastIndex = items.length - 1;
    const last = items[lastIndex];
    const nextCursor = hasMore && last ? encodeCursor({ createdAt: cursorCreatedAt(raw[lastIndex], last), notificationId: last.notificationId }) : null;

    return { items: items.map(toNotificationDTO), nextCursor };
  }

  async unreadCount(organizationId: string, userId: string): Promise<number> {
    return this.notificationsReadRepo.count({ where: { organizationId, userId, readAt: IsNull() } });
  }

  /**
   * Cross-org/user lookups 404 rather than 403 — never leak existence
   * (processes/conventions/rbac-and-roles.md), matching `AlertsQueryService.get`.
   */
  async markRead(organizationId: string, userId: string, notificationId: string): Promise<NotificationDTO> {
    const row = await this.notificationsRepo.findOne({ where: { organizationId, userId, notificationId } });
    if (!row) throw new NotFoundException(`Notification not found: ${notificationId}`);

    if (!row.readAt) {
      const readAt = new Date();
      // Org+user in the criteria, not just in the findOne above: the write
      // defends itself rather than inheriting the read's scoping (the
      // PK-lookup anti-pattern the dev org-filter guard exists to catch, and
      // the reason `notifications` can now sit in TENANT_SCOPED_TABLES).
      await this.notificationsRepo.update({ notificationId, organizationId, userId }, { readAt });
      row.readAt = readAt;
      await this.events.sendMessage('notification.read', { notificationId, organizationId, userId });
    }

    return toNotificationDTO(row);
  }

  async markAllRead(organizationId: string, userId: string): Promise<{ updated: number }> {
    const result = await this.notificationsRepo.update({ organizationId, userId, readAt: IsNull() }, { readAt: new Date() });
    const updated = result.affected ?? 0;

    if (updated > 0) {
      await this.events.sendMessage('notification.read_all', { organizationId, userId, updated });
    }

    return { updated };
  }

  /**
   * General billing-event fan-out (Flux D Task 20) — the target of
   * `POST /internal/notifications/billing-event` (token-svc → svc bridge).
   *
   * In-app rows are created unconditionally for every resolved recipient
   * (in-app is always on). Email is prefs-gated per §"Channel selection" of
   * the design spec: each resolved recipient's own `NotificationPreferences`
   * decide whether they also get an SES email (`emailEnabled` + not in
   * `disabledTypes`). `dto.emailRecipients` are explicit raw addresses with
   * no associated user — they carry no preferences to honor, so they are
   * always emailed (this is the DTO's own contract: "in addition to any
   * in-app recipients"). The webhook channel is token-svc-side (Task 22).
   *
   * DEFENSE-IN-DEPTH (review follow-up): an explicit `dto.recipientUserIds`
   * is NEVER trusted at face value — `NotifyInternalGuard` authenticates the
   * *caller* (token-svc), not the org-membership of the userIds it supplies.
   * A misbehaving/compromised caller or a multi-org mixup upstream could
   * otherwise route another org's billing event to an unrelated user's
   * on-file email. `filterToOrgMembers` drops any supplied id that isn't an
   * active `RoleMembership` of `dto.organizationId` before rows are created
   * or emails resolved — non-members are silently excluded (warn-logged by
   * count only, no userIds/PII), the remaining valid recipients are still
   * served in full.
   */
  async emitBillingEvent(dto: BillingEventDTO): Promise<EmitBillingEventResult> {
    const recipientUserIds = dto.recipientUserIds && dto.recipientUserIds.length > 0 ? await this.filterToOrgMembers(dto.organizationId, dto.recipientUserIds) : await this.resolveDefaultBillingEventRecipients(dto.organizationId);

    const eventKey = deriveBillingEventKey(dto);

    // SVC-BUG-111: ONE transaction for the whole fan-out. Previously rows were
    // created one-by-one with no transaction, so a failure partway (e.g. the
    // varchar(255) title overflow of SVC-BUG-113) left some recipients notified
    // and the rest not, and the producer's retry then re-notified the first group.
    // Claims and rows commit or roll back together, so a retry after a mid-fan-out
    // failure starts from a clean slate.
    const { rows, claimedEmailAddresses } = await this.notificationsRepo.manager.transaction(async (mgr) => {
      const created: Notification[] = [];
      for (const userId of recipientUserIds) {
        // One claim per user covers BOTH their in-app row and their email — they
        // are one logical delivery, so they must be suppressed or sent together.
        if (!(await this.claimBillingEventDelivery(mgr, dto.organizationId, eventKey, userId))) continue;
        created.push(
          await mgr.save(
            mgr.create(Notification, {
              organizationId: dto.organizationId,
              userId,
              type: dto.type,
              title: dto.title,
              body: dto.body,
              data: dto.data ?? {},
              readAt: null,
            }),
          ),
        );
      }

      // Explicit addresses have no user and therefore no in-app row, but they are
      // still a delivery target that a retry would double-send. Namespaced so an
      // address can never collide with a userId claim.
      const addresses: string[] = [];
      for (const address of new Set(dto.emailRecipients ?? [])) {
        if (await this.claimBillingEventDelivery(mgr, dto.organizationId, eventKey, `email:${address}`)) addresses.push(address);
      }

      return { rows: created, claimedEmailAddresses: addresses };
    });

    // Side effects AFTER commit — never inside the transaction. An emit/publish
    // for a row that later rolled back would announce a notification that does
    // not exist, and `RedisFanoutBus.publish` failing must not fail the write.
    // These mirror `create()`'s two side effects exactly; they are inlined rather
    // than delegated because `create()` writes its own row outside any
    // transaction, which is the atomicity half of this bug. Keep the two in sync.
    for (const row of rows) {
      await this.events.sendMessage('notification.created', {
        notificationId: row.notificationId,
        organizationId: row.organizationId,
        userId: row.userId,
        type: row.type,
      });
      await this.bus.publish(notificationFanoutChannel(row.userId), { type: 'notification.created', notification: toNotificationDTO(row) });
    }

    // Only recipients whose claim we won get an email; a suppressed duplicate
    // delivery emails nobody, which is the visible half of this bug.
    await this.sendBillingEventEmails(
      dto,
      rows.map((r) => r.userId),
      claimedEmailAddresses,
    );

    return { created: rows.length };
  }

  /**
   * Claim one (event, recipient) delivery. Returns true when THIS call won the
   * claim and must therefore deliver; false when the pair was already delivered
   * inside the dedupe window (a producer retry).
   *
   * The `ON CONFLICT … DO UPDATE … WHERE` is what makes this an arbiter rather
   * than a check-then-act: the unique constraint serializes concurrent deliveries
   * at the row level, and `RETURNING` yields a row ONLY when the insert happened
   * or the conflicting claim was stale enough to refresh. A `DO NOTHING` conflict
   * (a live claim) returns zero rows — that is the suppression signal. Written as
   * raw SQL because TypeORM's `upsert()` cannot express a conditional DO UPDATE.
   */
  private async claimBillingEventDelivery(mgr: EntityManager, organizationId: string, eventKey: string, recipientKey: string): Promise<boolean> {
    const claimed: unknown[] = await mgr.query(
      `INSERT INTO "billing_event_deliveries" ("organizationId", "eventKey", "recipientKey", "claimedAt", "deliveryCount")
       VALUES ($1, $2, $3, NOW(), 1)
       ON CONFLICT ("organizationId", "eventKey", "recipientKey") DO UPDATE
         SET "claimedAt" = NOW(),
             "deliveryCount" = "billing_event_deliveries"."deliveryCount" + 1
         WHERE "billing_event_deliveries"."claimedAt" < NOW() - make_interval(hours => $4)
       RETURNING "id"`,
      [organizationId, eventKey, recipientKey, BILLING_EVENT_DEDUPE_WINDOW_HOURS],
    );
    return claimed.length > 0;
  }

  /**
   * Default recipient set when `BillingEventDTO.recipientUserIds` is omitted:
   * the org's active `ORG_BUDGET_MANAGE` holders. Direct DB join rather than
   * importing auth infrastructure — mirrors `FlowLockService.actorHasPermission`
   * (`src/flows/services/flowLock.service.ts`), extended here to return the
   * full distinct userId set rather than a single actor's boolean grant.
   */
  private async resolveDefaultBillingEventRecipients(organizationId: string): Promise<string[]> {
    const rows = await this.roleMembershipReadRepo
      .createQueryBuilder('rm')
      .innerJoin('rm.role', 'r')
      .innerJoin('r.rolePermissions', 'rp')
      .innerJoin('rp.permission', 'p')
      .where('rm."organizationId" = :organizationId', { organizationId })
      .andWhere('rm."isActive" = true')
      .andWhere('p."permissionENUM" = :perm', { perm: PermissionENUM.ORG_BUDGET_MANAGE })
      .select('DISTINCT rm."userId"', 'userId')
      .getRawMany<{ userId: string }>();

    return rows.map((row) => row.userId);
  }

  /**
   * Defense-in-depth org-scoping for `BillingEventDTO.recipientUserIds`
   * (review follow-up on Task 20): validates that every explicitly-supplied
   * userId actually holds an active `RoleMembership` in `organizationId`
   * before it's allowed to receive an in-app row or email. Non-members are
   * dropped silently (the request as a whole still succeeds for the valid
   * recipients) — only the drop *count* is logged, never the userIds
   * themselves.
   */
  private async filterToOrgMembers(organizationId: string, userIds: string[]): Promise<string[]> {
    const requested = [...new Set(userIds)];
    const rows = await this.roleMembershipReadRepo
      .createQueryBuilder('rm')
      .where('rm."organizationId" = :organizationId', { organizationId })
      .andWhere('rm."isActive" = true')
      .andWhere('rm."userId" IN (:...userIds)', { userIds: requested })
      .select('DISTINCT rm."userId"', 'userId')
      .getRawMany<{ userId: string }>();

    const validUserIds = rows.map((row) => row.userId);
    const droppedCount = requested.length - validUserIds.length;
    if (droppedCount > 0) {
      this.logger.warn(`emitBillingEvent: dropped ${droppedCount} of ${requested.length} explicit recipientUserIds — not an active member of organization ${organizationId}`);
    }

    return validUserIds;
  }

  /**
   * `recipientUserIds` and `explicitAddresses` are the CLAIMED subsets
   * (SVC-BUG-111) — recipients this delivery actually won — not everything the
   * DTO asked for. A send failure is still swallowed, so the claim is a
   * best-effort at-most-once record: a retry after an SES outage is suppressed
   * for the rest of the dedupe window. That is the deliberate trade — in-app is
   * the always-on primary channel and it did land.
   */
  private async sendBillingEventEmails(dto: BillingEventDTO, recipientUserIds: string[], explicitAddresses: string[]): Promise<void> {
    const addresses = new Set<string>();

    if (recipientUserIds.length > 0) {
      const users = await this.userReadRepo.find({ where: { userId: In(recipientUserIds) } });
      for (const user of users) {
        const prefs = parseNotificationPreferences(user.notificationPreferences);
        if (prefs.emailEnabled && !prefs.disabledTypes.includes(dto.type)) {
          addresses.add(user.emailOrUserName);
        }
      }
    }

    for (const explicit of explicitAddresses) {
      addresses.add(explicit);
    }

    for (const to of addresses) {
      try {
        await this.mailer.send({ to, subject: dto.title, body: dto.body });
      } catch (err) {
        // Best-effort: in-app delivery (the always-on primary channel) has
        // already been persisted above; a transient mail-provider failure
        // must not fail the whole bridge request. Mirrors SvcNotifyClient's
        // (token-svc-side) warn-and-swallow posture for this same channel.
        this.logger.warn(`emitBillingEvent: email send failed for org ${dto.organizationId}: ${(err as Error).message}`);
      }
    }
  }
}
