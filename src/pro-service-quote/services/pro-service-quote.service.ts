import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository, FindOptionsWhere, LessThan } from 'typeorm';
import {
  CreateProServiceQuoteDTO,
  Flow,
  FlowVersion,
  ProServiceQuote,
  ProServiceQuoteRead,
  PreviewProServiceQuoteDTO,
  QuoteCloseReasonENUM,
  QuoteStatusENUM,
  UpdateProServiceQuoteDTO,
} from '@kineticflux/shared-dto';
import { ActiveRequestError } from '../errors';
import { assertValidTransition } from './state-machine';
import { EstimateService } from './estimate.service';
import { QuoteTextService } from './quote-text.service';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service';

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
  isAdmin: boolean;
  actorIsRequester: boolean;
  body: UpdateProServiceQuoteDTO;
}

@Injectable()
export class ProServiceQuoteService {
  constructor(
    @InjectRepository(ProServiceQuote) private readonly writeRepo: Repository<ProServiceQuote>,
    @InjectRepository(ProServiceQuote, 'read') private readonly readRepo: Repository<ProServiceQuote>,
    @InjectRepository(Flow) private readonly flowWriteRepo: Repository<Flow>,
    @InjectRepository(Flow, 'read') private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versionReadRepo: Repository<FlowVersion>,
    private readonly estimate: EstimateService,
    private readonly quoteText: QuoteTextService,
    private readonly settings: ProServiceQuoteSettingsService,
    private readonly events: EventEmitter2,
  ) {}

  async preview(args: { organizationId: string; flowId: string }): Promise<PreviewProServiceQuoteDTO> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: args.flowId, organizationId: args.organizationId } as FindOptionsWhere<Flow>,
    });
    if (!flow) throw new Error('flow_not_found');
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
      where: { flowId: args.flowId, organizationId: args.organizationId } as FindOptionsWhere<Flow>,
    });
    if (!flow) throw new Error('flow_not_found');
    if (flow.proServiceQuoteActive) throw new ActiveRequestError();

    const orgConfig = await this.settings.readOrgConfig(args.organizationId);
    const settingsRow = await this.settings.readSingleton();
    const rate = this.settings.resolveRateBand(orgConfig, settingsRow);

    const now = new Date();
    const quote = this.writeRepo.create({
      organizationId: args.organizationId,
      flowId: args.flowId,
      requesterUserId: args.requesterUserId,
      status: QuoteStatusENUM.OPEN,
      estimatedMinutesLow: args.body.minutesLow,
      estimatedMinutesHigh: args.body.minutesHigh,
      rateLowPerHour: rate.low,
      rateHighPerHour: rate.high,
      headlineSummary: args.body.headlineSummary,
      narrative: args.body.narrative,
      conversationSummary: args.body.conversationSummary ?? null,
      orgNotes: args.body.orgNotes ?? null,
      submittedAt: now,
    });
    const saved = await this.writeRepo.save(quote);
    await this.flowWriteRepo.update({ flowId: args.flowId }, { proServiceQuoteActive: true });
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
    return saved;
  }

  async list(args: { organizationId: string; status?: QuoteStatusENUM; limit: number; cursor?: string }) {
    const where: any = { organizationId: args.organizationId };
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
      where: { id: args.quoteId, organizationId: args.organizationId } as FindOptionsWhere<ProServiceQuote>,
    });
    if (!row) throw new Error('quote_not_found');
    return row;
  }

  async patchOrg(args: PatchArgs): Promise<ProServiceQuote> {
    const quote = await this.writeRepo.findOne({
      where: { id: args.quoteId, organizationId: args.organizationId } as FindOptionsWhere<ProServiceQuote>,
    });
    if (!quote) throw new Error('quote_not_found');

    let touchedNotes = false;
    let touchedStatus = false;

    if (args.body.orgNotes !== undefined) {
      quote.orgNotes = args.body.orgNotes;
      touchedNotes = true;
    }

    if (args.body.status !== undefined && args.body.status !== quote.status) {
      if (args.body.status !== QuoteStatusENUM.CLOSED) {
        throw new Error('only_close_allowed_on_org_surface');
      }
      if (!(args.actorIsRequester && quote.status === QuoteStatusENUM.OPEN)) {
        throw new Error('cannot_close');
      }
      assertValidTransition(quote.status, QuoteStatusENUM.CLOSED);
      quote.status = QuoteStatusENUM.CLOSED;
      quote.closedAt = new Date();
      quote.closedByUserId = args.actorUserId;
      quote.closeReason = QuoteCloseReasonENUM.REJECTED_BY_REQUESTER;
      touchedStatus = true;
    }

    const saved = await this.writeRepo.save(quote);

    if (touchedStatus && saved.status === QuoteStatusENUM.CLOSED) {
      if (saved.flowId) {
        await this.flowWriteRepo.update({ flowId: saved.flowId }, { proServiceQuoteActive: false });
      }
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

  toRead(
    quote: ProServiceQuote,
    organizationName: string | null,
    flowName: string | null,
    requesterEmail: string | null,
  ): ProServiceQuoteRead {
    return {
      id: quote.id,
      organizationId: quote.organizationId,
      organizationName,
      flowId: quote.flowId,
      flowName,
      requesterUserId: quote.requesterUserId,
      requesterEmail,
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
   * Reads the FlowVersion row pointed to by the flow's publishedVersionId (preferred)
   * or draftVersionId (fallback), then returns its `nodes` array.
   *
   * If neither pointer exists (e.g. a brand-new flow not yet saved), returns [].
   */
  private async loadFlowNodes(flow: Flow): Promise<unknown[]> {
    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    if (!versionId) return [];
    const version = await this.versionReadRepo.findOne({
      where: { flowVersionId: versionId } as FindOptionsWhere<FlowVersion>,
    });
    if (!version) return [];
    const data = version.data as any;
    return Array.isArray(data?.nodes) ? data.nodes : [];
  }
}
