import type { TwoPartEventName } from '../../shared/events/eventNames.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConsentAckModeENUM, ConsentAcknowledgement, ConsentFrequencyENUM, ConsentGateTypeENUM, ConsentNotice, ConsentNoticeStatusENUM, CreateConsentNoticeDTO, UpdateConsentNoticeDTO } from '@kineticflux/shared-dto';
import { QueryFailedError, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CONSENT_NOTICE_ARCHIVED, CONSENT_NOTICE_CREATED, CONSENT_NOTICE_PUBLISHED, CONSENT_NOTICE_UPDATED, CONSENT_NOTICE_VERSION_BUMPED, ConsentNoticeMutationPayload } from '../events/consent.events.js';

// Fields whose values are frozen once a notice leaves DRAFT — changing the
// gating shape of a live notice would silently re-scope who is bound by acks
// that already exist against it. Author a new notice (or revert to DRAFT via
// re-authoring) instead of mutating a published notice's gating semantics.
const IMMUTABLE_AFTER_DRAFT = ['gateType', 'featureKey', 'ackMode', 'frequency', 'minAckRole'] as const;

type CoherenceFields = Pick<ConsentNotice, 'gateType' | 'featureKey' | 'ackMode' | 'minAckRole' | 'frequency'>;

@Injectable()
export class ConsentNoticeService {
  constructor(
    @InjectRepository(ConsentNotice) private readonly repo: Repository<ConsentNotice>,
    @InjectRepository(ConsentNotice, 'read') private readonly readRepo: Repository<ConsentNotice>,
    @InjectRepository(ConsentAcknowledgement, 'read') private readonly ackReadRepo: Repository<ConsentAcknowledgement>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(): Promise<ConsentNotice[]> {
    return this.readRepo.find({ order: { createdAt: 'DESC' } });
  }

  async findOne(noticeId: string): Promise<ConsentNotice> {
    const row = await this.readRepo.findOne({ where: { noticeId } });
    if (!row) throw new NotFoundException(`Consent notice ${noticeId} not found`);
    return row;
  }

  async create(dto: CreateConsentNoticeDTO, actorUserId: string): Promise<ConsentNotice> {
    const row = this.repo.create({ ...dto, status: ConsentNoticeStatusENUM.DRAFT, version: 1 });
    this.assertCoherent(row);
    try {
      const saved = await this.repo.save(row);
      await this.emitMutation(CONSENT_NOTICE_CREATED, saved, actorUserId);
      return saved;
    } catch (err) {
      if (err instanceof QueryFailedError && /uq_consent_notices_key/i.test(err.message)) {
        throw new ConflictException('A consent notice with that key already exists');
      }
      throw err;
    }
  }

  async update(noticeId: string, dto: UpdateConsentNoticeDTO, actorUserId: string): Promise<ConsentNotice> {
    // Writer-read: load via the write repo to avoid acting on a stale replica
    // view before the immediate save (same rationale as category.service.ts).
    const row = await this.repo.findOne({ where: { noticeId } });
    if (!row) throw new NotFoundException(`Consent notice ${noticeId} not found`);

    const isDraft = row.status === ConsentNoticeStatusENUM.DRAFT;
    for (const field of IMMUTABLE_AFTER_DRAFT) {
      if (dto[field] !== undefined && dto[field] !== row[field] && !isDraft) {
        throw new BadRequestException(`Cannot change ${field} once a notice has left DRAFT`);
      }
    }

    if (dto.title !== undefined) row.title = dto.title;
    if (dto.body !== undefined) row.body = dto.body;
    if (dto.gateType !== undefined) row.gateType = dto.gateType;
    if (dto.featureKey !== undefined) row.featureKey = dto.featureKey;
    if (dto.ackMode !== undefined) row.ackMode = dto.ackMode;
    if (dto.minAckRole !== undefined) row.minAckRole = dto.minAckRole;
    if (dto.targetRoles !== undefined) row.targetRoles = dto.targetRoles;
    if (dto.frequency !== undefined) row.frequency = dto.frequency;
    if (dto.everyTimeTtlHours !== undefined) row.everyTimeTtlHours = dto.everyTimeTtlHours;

    // Re-validate the merged result — even DRAFT edits must land on a
    // coherent combination before they're allowed to save.
    this.assertCoherent(row);

    const saved = await this.repo.save(row);
    await this.emitMutation(CONSENT_NOTICE_UPDATED, saved, actorUserId);
    return saved;
  }

  async publish(noticeId: string, actorUserId: string): Promise<ConsentNotice> {
    const row = await this.repo.findOne({ where: { noticeId } });
    if (!row) throw new NotFoundException(`Consent notice ${noticeId} not found`);
    if (row.status !== ConsentNoticeStatusENUM.DRAFT) {
      throw new ConflictException(`Consent notice ${noticeId} is not DRAFT`);
    }
    row.status = ConsentNoticeStatusENUM.ACTIVE;
    const saved = await this.repo.save(row);
    await this.emitMutation(CONSENT_NOTICE_PUBLISHED, saved, actorUserId);
    return saved;
  }

  async bumpVersion(noticeId: string, actorUserId: string): Promise<ConsentNotice> {
    const row = await this.repo.findOne({ where: { noticeId } });
    if (!row) throw new NotFoundException(`Consent notice ${noticeId} not found`);
    if (row.status !== ConsentNoticeStatusENUM.ACTIVE) {
      throw new ConflictException(`Consent notice ${noticeId} is not ACTIVE`);
    }
    row.version += 1;
    const saved = await this.repo.save(row);
    await this.emitMutation(CONSENT_NOTICE_VERSION_BUMPED, saved, actorUserId);
    return saved;
  }

  async archive(noticeId: string, actorUserId: string): Promise<ConsentNotice> {
    const row = await this.repo.findOne({ where: { noticeId } });
    if (!row) throw new NotFoundException(`Consent notice ${noticeId} not found`);
    if (row.status === ConsentNoticeStatusENUM.ARCHIVED) {
      throw new ConflictException(`Consent notice ${noticeId} is already archived`);
    }
    row.status = ConsentNoticeStatusENUM.ARCHIVED;
    const saved = await this.repo.save(row);
    await this.emitMutation(CONSENT_NOTICE_ARCHIVED, saved, actorUserId);
    return saved;
  }

  async listAcknowledgements(noticeId: string, page: number, pageSize: number): Promise<{ items: ConsentAcknowledgement[]; total: number }> {
    const [items, total] = await this.ackReadRepo.findAndCount({
      where: { noticeId },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { items, total };
  }

  private assertCoherent(notice: CoherenceFields): void {
    if (notice.gateType === ConsentGateTypeENUM.FEATURE && !notice.featureKey) {
      throw new BadRequestException('featureKey is required when gateType is FEATURE');
    }
    if (notice.gateType === ConsentGateTypeENUM.APP_WIDE && notice.featureKey) {
      throw new BadRequestException('featureKey must be omitted when gateType is APP_WIDE');
    }
    if (notice.frequency === ConsentFrequencyENUM.EVERY_TIME && notice.gateType === ConsentGateTypeENUM.APP_WIDE) {
      throw new BadRequestException('frequency EVERY_TIME is not allowed when gateType is APP_WIDE');
    }
    if (notice.ackMode === ConsentAckModeENUM.ORG && !notice.minAckRole) {
      throw new BadRequestException('minAckRole is required when ackMode is ORG');
    }
    if (notice.ackMode === ConsentAckModeENUM.PER_USER && notice.minAckRole) {
      throw new BadRequestException('minAckRole must be omitted when ackMode is PER_USER');
    }
  }

  private async emitMutation(eventName: TwoPartEventName, notice: ConsentNotice, actorUserId: string): Promise<void> {
    const payload: ConsentNoticeMutationPayload = {
      noticeId: notice.noticeId,
      key: notice.key,
      version: notice.version,
      actorUserId,
    };
    await this.events.sendMessage(eventName, payload);
  }
}
