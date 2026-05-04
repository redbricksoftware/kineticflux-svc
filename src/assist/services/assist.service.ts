import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import {
  AssistConversationDTO,
  AssistMessageBlock,
  AssistMessageDTO,
  AssistMessageRoleENUM,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { AssistConversation } from '../entities/assist-conversation.entity';
import { AssistMessage } from '../entities/assist-message.entity';
import { ASSIST_EVENTS } from '../events/assist.events';
import { CostCalculatorService } from './cost-calculator.service';
import { CanvasSummaryService } from './canvas-summary.service';
import { FlowTemplateContextService } from './flow-template-context.service';
import { AssistStreamService } from './assist-stream.service';

// ─── Cross-module service contracts (string-token DI to avoid circular imports)

interface FlowsServiceLike {
  getById: (
    orgId: string,
    flowId: string,
  ) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
  updateData: (orgId: string, flowId: string, data: unknown) => Promise<void>;
}

interface TemplatesServiceLike {
  listForOrg: (
    orgId: string,
  ) => Promise<Array<{ id: string; name: string; aiSummary?: string | null; aiUsageNotes?: string | null }>>;
  getById: (
    orgId: string,
    templateId: string,
  ) => Promise<{ id: string; name: string; aiSummary?: string | null; aiUsageNotes?: string | null } | null>;
  applyTo: (orgId: string, templateId: string) => Promise<{ vertices: unknown[]; edges: unknown[] }>;
}

interface SecretRefsServiceLike {
  listVariableNamesForFlow: (
    orgId: string,
    flowId: string,
  ) => Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>>;
  createFromForm: (
    orgId: string,
    flowId: string,
    actorUserId: string,
    plaintext: string,
    displayName?: string,
  ) => Promise<{ variableName: string; secretRefId: string }>;
}

interface ComponentsServiceLike {
  listManifests: () => ReadonlyArray<{ componentId: string; displayName: string; category?: string; inputs: unknown[]; outputs: unknown[]; aiSummary?: string }>;
}

interface ComponentAIMetadataServiceLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

@Injectable()
export class AssistService {
  constructor(
    @InjectRepository(AssistConversation) private readonly convRepo: Repository<AssistConversation>,
    @InjectRepository(AssistConversation, 'read') private readonly convRepoRead: Repository<AssistConversation>,
    @InjectRepository(AssistMessage) private readonly msgRepo: Repository<AssistMessage>,
    @InjectRepository(AssistMessage, 'read') private readonly msgRepoRead: Repository<AssistMessage>,
    private readonly events: KFEventEmitterV2,
    private readonly cost: CostCalculatorService,
    private readonly canvasSummary: CanvasSummaryService,
    private readonly flowTemplateContext: FlowTemplateContextService,
    private readonly stream: AssistStreamService,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    @Inject('TemplatesService') private readonly templatesService: TemplatesServiceLike,
    @Inject('SecretRefsService') private readonly secretRefsService: SecretRefsServiceLike,
    @Inject('ComponentsService') private readonly componentsService: ComponentsServiceLike,
    @Inject('ComponentAIMetadataService') private readonly componentAiMetadataService: ComponentAIMetadataServiceLike,
  ) {
    // Reference unused-by-this-task deps so linters don't flag them — they're
    // wired now so T20 (sendUserMessage) doesn't need to revisit the constructor.
    void this.cost;
    void this.canvasSummary;
    void this.stream;
    void this.secretRefsService;
    void this.componentsService;
    void this.componentAiMetadataService;
  }

  // ─── public API: greet / loadConversation / reset ────────────────────────────
  // (sendUserMessage lands in T20)

  async loadConversation(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistConversationDTO> {
    let conv = await this.convRepoRead.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (!conv) conv = await this.createConversation(orgId, flowId, actorUserId);
    const msgs = await this.msgRepoRead.find({
      where: { conversationId: conv.id, organizationId: orgId },
      order: { createdAt: 'ASC' },
    });
    return this.toConversationDTO(conv, msgs);
  }

  async greet(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistMessageDTO> {
    const conv = await this.getOrCreateActive(orgId, flowId, actorUserId);
    const existing = await this.msgRepoRead.find({
      where: {
        conversationId: conv.id,
        organizationId: orgId,
        role: AssistMessageRoleENUM.ASSISTANT,
      },
    });
    if (existing.length > 0) {
      throw new ConflictException(
        'Assistant has already greeted in this conversation. Reset to greet again.',
      );
    }
    // Pull the flow once so a missing/cross-org flow surfaces 404 before we
    // persist a stranded greeting message.
    await this.flowsService.getById(orgId, flowId);
    const tplCtx = await this.flowTemplateContext.buildContext(
      orgId,
      flowId,
      this.flowsService,
      this.templatesService,
    );
    const greetingText = this.composeGreeting(tplCtx);
    const blocks: AssistMessageBlock[] = [{ kind: 'text', text: greetingText }];
    const saved = await this.msgRepo.save({
      id: randomUUID(),
      conversationId: conv.id,
      organizationId: orgId,
      role: AssistMessageRoleENUM.ASSISTANT,
      blocks,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    } as Partial<AssistMessage>);
    const msg = saved as AssistMessage;
    await this.convRepo.save({ ...conv, greeted: true } as AssistConversation);
    this.events.emit(ASSIST_EVENTS.MESSAGE_CREATED, {
      messageId: msg.id,
      conversationId: conv.id,
      role: msg.role,
      organizationId: orgId,
    });
    return this.toMessageDTO(msg);
  }

  async reset(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistConversationDTO> {
    const active = await this.convRepo.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (active) {
      await this.convRepo.save({ ...active, archived: true } as AssistConversation);
      this.events.emit(ASSIST_EVENTS.CONVERSATION_RESET, {
        conversationId: active.id,
        organizationId: orgId,
        flowId,
        actorUserId,
      });
    }
    const fresh = await this.createConversation(orgId, flowId, actorUserId);
    return this.toConversationDTO(fresh, []);
  }

  /**
   * Stub for T20: surfaces a clear failure if anything calls into the message
   * dispatch loop before the next task lands. The signature is left
   * deliberately permissive so the eventual implementation can replace it
   * without reshaping callers.
   */
  async sendUserMessage(..._args: unknown[]): Promise<void> {
    throw new Error('AssistService.sendUserMessage is not yet implemented (lands in T20).');
  }

  // ─── helpers ─────────────────────────────────────────────────────────────────

  private async getOrCreateActive(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistConversation> {
    const existing = await this.convRepo.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (existing) return existing;
    return this.createConversation(orgId, flowId, actorUserId);
  }

  private async createConversation(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistConversation> {
    const saved = await this.convRepo.save({
      id: randomUUID(),
      organizationId: orgId,
      flowId,
      createdByUserId: actorUserId,
      greeted: false,
      archived: false,
    } as Partial<AssistConversation>);
    const created = saved as AssistConversation;
    this.events.emit(ASSIST_EVENTS.CONVERSATION_CREATED, {
      conversationId: created.id,
      organizationId: orgId,
      flowId,
      actorUserId,
    });
    return created;
  }

  private composeGreeting(templateContext: string): string {
    if (templateContext) {
      return `Hi! I see you started from a template:\n\n${templateContext}\n\nWhat would you like to change first? When you're happy with the flow, click Run to test it.`;
    }
    return `Hi! I'm Assist. Tell me what you want to build and I'll help wire it up. When you're ready, click Run to test the flow.`;
  }

  private toConversationDTO(
    c: AssistConversation,
    messages: AssistMessage[],
  ): AssistConversationDTO {
    return {
      id: c.id,
      organizationId: c.organizationId,
      flowId: c.flowId,
      createdByUserId: c.createdByUserId,
      greeted: c.greeted,
      archived: c.archived,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
      messages: messages.map((m) => this.toMessageDTO(m)),
    };
  }

  private toMessageDTO(m: AssistMessage): AssistMessageDTO {
    return {
      id: m.id,
      conversationId: m.conversationId,
      organizationId: m.organizationId,
      role: m.role,
      blocks: m.blocks,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      costUsd: m.costUsd,
      modelId: m.modelId,
      createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
    };
  }
}
