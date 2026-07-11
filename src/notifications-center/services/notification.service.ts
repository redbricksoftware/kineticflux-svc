import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import type { NotificationDTO, NotificationListDTO } from '@kineticflux/shared-dto/notification/notification.dto';
import type { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import type { BillingEventDTO } from '@kineticflux/shared-dto/notification/billingEvent.dto';
import { PermissionENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { In, IsNull, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { MailService } from '../../mail/mail.service.js';
import { NotificationSseService } from './notificationSse.service.js';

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
  createdAt: string; // ISO
  notificationId: string;
}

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
    return payload as NotificationCursorPayload;
  } catch {
    throw new BadRequestException('invalid cursor');
  }
}

export interface EmitBillingEventResult {
  /** Number of in-app Notification rows created (one per resolved recipient). */
  created: number;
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
    private readonly sse: NotificationSseService,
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

    // Live bell update — no-op if the recipient has no open SSE stream.
    this.sse.emit(row.userId, { type: 'notification.created', notification: toNotificationDTO(row) });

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
    const qb = this.notificationsReadRepo.createQueryBuilder('n').where('n.organizationId = :organizationId', { organizationId }).andWhere('n.userId = :userId', { userId });

    if (opts.cursor) {
      const decoded = decodeCursor(opts.cursor);
      qb.andWhere('(n.createdAt, n.notificationId) < (:cAt, :cId)', { cAt: new Date(decoded.createdAt), cId: decoded.notificationId });
    }

    qb.orderBy('n.createdAt', 'DESC')
      .addOrderBy('n.notificationId', 'DESC')
      .take(take + 1);

    const rows = await qb.getMany();
    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeCursor({ createdAt: toIsoString(last.createdAt), notificationId: last.notificationId }) : null;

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
      await this.notificationsRepo.update({ notificationId }, { readAt });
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
   */
  async emitBillingEvent(dto: BillingEventDTO): Promise<EmitBillingEventResult> {
    const recipientUserIds = dto.recipientUserIds && dto.recipientUserIds.length > 0 ? dto.recipientUserIds : await this.resolveDefaultBillingEventRecipients(dto.organizationId);

    for (const userId of recipientUserIds) {
      await this.create({
        organizationId: dto.organizationId,
        userId,
        type: dto.type,
        title: dto.title,
        body: dto.body,
        data: dto.data,
      });
    }

    await this.sendBillingEventEmails(dto, recipientUserIds);

    return { created: recipientUserIds.length };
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

  private async sendBillingEventEmails(dto: BillingEventDTO, recipientUserIds: string[]): Promise<void> {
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

    for (const explicit of dto.emailRecipients ?? []) {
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
