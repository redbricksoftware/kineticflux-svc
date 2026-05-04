import { BadRequestException, ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import {
  AssistConversationDTO,
  AssistFormDescriptor,
  AssistFormSubmissionValues,
  AssistMessageBlock,
  AssistMessageDTO,
  AssistMessageRoleENUM,
  AssistStreamEvent,
  AssistToolNameENUM,
  FlowGraph,
  StartAssistMessageDTO,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { AssistConversation } from '../entities/assist-conversation.entity';
import { AssistMessage } from '../entities/assist-message.entity';
import { ASSIST_EVENTS } from '../events/assist.events';
import { CostCalculatorService } from './cost-calculator.service';
import { CanvasSummaryService } from './canvas-summary.service';
import { FlowTemplateContextService } from './flow-template-context.service';
import { AssistStreamService, SseSink } from './assist-stream.service';
import { ASSIST_TOOLS } from '../tools/registry';
import { AssistToolContext, AssistToolDefinition, isDeferredResult } from '../tools/types';
import { buildSystemPrompt } from '../prompts/system-prompt.template';

const ASSIST_MODEL = 'claude-opus-4-7';
const MAX_DISPATCH_LOOPS = 12; // safety cap on tool-call back-and-forth per turn

// Phase 1 conversation history hard cap.
// Rationale: Claude's context window is large (200K tokens) but long
// conversations accumulate cost and risk hitting it. N=40 gives ~20 back-and-
// forth turns before the user is prompted to reset. Phase 2 replaces this with
// Anthropic SDK auto-compaction. The soft warning threshold (35) appends a
// hint to the system prompt encouraging a reset before the hard cap fires.
const HISTORY_HARD_CAP = 40;
const HISTORY_SOFT_WARN_THRESHOLD = 35;

// ─── Cross-module service contracts (string-token DI to avoid circular imports)

interface FlowsServiceLike {
  getById: (
    orgId: string,
    flowId: string,
  ) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
  /** Persists mutated flow graph. `data` must conform to FlowGraph (nodes/edges/viewport). */
  updateData: (orgId: string, flowId: string, data: FlowGraph) => Promise<void>;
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
  private readonly logger = new Logger(AssistService.name);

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
  ) {}

  // ─── public API: greet / loadConversation / reset ────────────────────────────
  // (sendUserMessage lands in T20)

  async loadConversation(
    orgId: string,
    flowId: string,
    actorUserId: string,
  ): Promise<AssistConversationDTO> {
    await this.flowsService.getById(orgId, flowId);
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
    await this.flowsService.getById(orgId, flowId);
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
   * Drive a single user-turn through Anthropic with the tool registry attached.
   * Handles two entry shapes:
   *  - body.text: a fresh user message
   *  - body.formSubmission: resume after a `request_user_input` deferral
   *
   * The dispatch loop bounces tool calls between Anthropic and the registry up
   * to MAX_DISPATCH_LOOPS times. If the model calls `request_user_input` and
   * the handler returns a deferred result, the conversation is paused: the
   * placeholder assistant message is finalized with a `form-prompt` block and
   * we exit early. The next call carrying `formSubmission` resumes the loop
   * with the form values fed back as the deferred tool's result.
   */
  async sendUserMessage(
    orgId: string,
    flowId: string,
    actorUserId: string,
    body: StartAssistMessageDTO,
    sink: SseSink,
  ): Promise<void> {
    const conv = await this.getOrCreateActive(orgId, flowId, actorUserId);
    const flow = await this.flowsService.getById(orgId, flowId);
    const workingFlowData = JSON.parse(
      JSON.stringify(flow.data ?? { vertices: [], edges: [] }),
    ) as { vertices: unknown[]; edges: unknown[] };

    // Persist the user-side block(s) and emit the form-submission echo when resuming.
    let persistedUserMessage: AssistMessage;
    if (body.text) {
      persistedUserMessage = await this.persistMessage(
        conv.id,
        orgId,
        AssistMessageRoleENUM.USER,
        [{ kind: 'text', text: body.text }],
      );
    } else if (body.formSubmission) {
      const redactedValues = this.redactSecretValues(body.formSubmission.values);
      persistedUserMessage = await this.persistMessage(
        conv.id,
        orgId,
        AssistMessageRoleENUM.TOOL,
        [
          {
            kind: 'form-submission',
            callId: body.formSubmission.callId,
            values: redactedValues,
          },
        ],
      );
      this.stream.emitFormSubmission(
        sink,
        conv.id,
        body.formSubmission.callId,
        redactedValues,
      );
    } else {
      throw new BadRequestException('text or formSubmission required');
    }

    // Build LLM context: system prompt + the full message history.
    const tplCtx = await this.flowTemplateContext.buildContext(
      orgId,
      flowId,
      this.flowsService,
      this.templatesService,
    );
    const tpls = await this.templatesService.listForOrg(orgId);
    const availableTemplates =
      tpls
        .map((t) => `- ${t.id}: ${t.name}${t.aiSummary ? ` — ${t.aiSummary}` : ''}`)
        .join('\n') || '(none)';
    // Load db messages early to check soft warning threshold before building
    // the system prompt so the hint can be embedded there.
    const dbMessages = await this.msgRepoRead.find({
      where: { conversationId: conv.id, organizationId: orgId },
      order: { createdAt: 'ASC' },
    });
    const approachingCap = dbMessages.length >= HISTORY_SOFT_WARN_THRESHOLD;

    const systemPrompt = buildSystemPrompt({
      canvasSummary: this.canvasSummary.summarize(workingFlowData),
      flowTemplateContext: tplCtx,
      availableTemplates,
      // Soft cap hint: appended when conversation is approaching the hard limit.
      extraNote: approachingCap
        ? 'This conversation is approaching its length limit. Suggest the user reset the conversation to continue.'
        : undefined,
    });

    // Load history from the read replica, but defensively merge in the
    // just-persisted user/tool message in case the replica hasn't caught up.
    // Without this guard, replica lag would drop the latest turn from the
    // LLM context and the model would respond to stale history.
    // (dbMessages already loaded above for the soft-warn threshold check.)
    let allMsgs = dbMessages.some((m) => m.id === persistedUserMessage.id)
      ? dbMessages
      : [...dbMessages, persistedUserMessage];

    // Hard cap: keep only the last HISTORY_HARD_CAP messages sent to Anthropic.
    // Earlier messages are silently dropped — the user must reset to continue
    // past this threshold (Phase 2 will replace this with auto-compaction).
    if (allMsgs.length > HISTORY_HARD_CAP) {
      allMsgs = allMsgs.slice(allMsgs.length - HISTORY_HARD_CAP);
    }

    const anthropic = this.getAnthropicClient();

    // Persist a placeholder ASSISTANT message we'll fill as the dispatch loop runs.
    const assistantMsg = await this.persistMessage(
      conv.id,
      orgId,
      AssistMessageRoleENUM.ASSISTANT,
      [],
    );
    const blocks: AssistMessageBlock[] = [];
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    // Tool dispatch loop
    let pendingMessages = this.toAnthropicMessages(allMsgs);
    for (let loop = 0; loop < MAX_DISPATCH_LOOPS; loop++) {
      const stream = anthropic.messages.stream({
        model: ASSIST_MODEL,
        max_tokens: 4096,
        system: [
          { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
        ] as never,
        tools: this.buildAnthropicToolsManifest('flow') as never,
        messages: pendingMessages as never,
      });

      let currentText = '';
      const toolUsesThisLoop: Array<{ id: string; name: string; input: unknown }> = [];

      for await (const ev of stream as AsyncIterable<{
        type: string;
        [k: string]: unknown;
      }>) {
        if (
          ev.type === 'content_block_delta' &&
          (ev.delta as { type: string; text?: string }).type === 'text_delta'
        ) {
          const delta = (ev.delta as { text: string }).text;
          currentText += delta;
          this.stream.emitTextDelta(sink, assistantMsg.id, delta);
        } else if (
          ev.type === 'content_block_start' &&
          (ev.content_block as { type: string }).type === 'tool_use'
        ) {
          const tu = ev.content_block as { id: string; name: string; input: unknown };
          toolUsesThisLoop.push(tu);
          this.stream.emitToolCall(
            sink,
            assistantMsg.id,
            tu.id,
            tu.name as AssistToolNameENUM,
            tu.input,
          );
        } else if (ev.type === 'message_stop') {
          const usage = ev.usage as
            | { input_tokens: number; output_tokens: number }
            | undefined;
          if (usage) {
            totalInputTokens += usage.input_tokens;
            totalOutputTokens += usage.output_tokens;
          }
        }
      }

      if (currentText) blocks.push({ kind: 'text', text: currentText });
      for (const tu of toolUsesThisLoop) {
        blocks.push({
          kind: 'tool-call',
          callId: tu.id,
          toolName: tu.name as AssistToolNameENUM,
          args: tu.input,
        });
      }

      if (toolUsesThisLoop.length === 0) {
        break; // no more tool calls — final text reached
      }

      // Dispatch each tool call.
      const toolResults: Array<{ tool_use_id: string; content: unknown }> = [];
      for (const tu of toolUsesThisLoop) {
        const tool = ASSIST_TOOLS.find((t) => t.name === tu.name);
        if (!tool) {
          const err = `unknown tool: ${tu.name}`;
          blocks.push({ kind: 'error', code: 'unknown_tool', message: err });
          toolResults.push({ tool_use_id: tu.id, content: JSON.stringify({ error: err }) });
          continue;
        }
        try {
          const parsed = tool.inputSchema.parse(tu.input);
          let result = await tool.handler(
            parsed,
            this.buildToolContext(
              orgId,
              actorUserId,
              flowId,
              conv.id,
              workingFlowData,
              sink,
            ),
          );
          // Validate the handler's return shape against the tool's outputSchema.
          // On parse failure, surface a tool_error (keeps the turn alive) and
          // skip emitting a malformed tool-result to Anthropic.
          if (tool.outputSchema && !isDeferredResult(result)) {
            const parsed2 = tool.outputSchema.safeParse(result);
            if (!parsed2.success) {
              const errMsg = `outputSchema validation failed for ${tu.name}: ${parsed2.error.message}`;
              this.logger.warn(errMsg, { toolName: tu.name });
              blocks.push({ kind: 'error', code: 'tool_output_invalid', message: errMsg });
              this.stream.emitError(sink, assistantMsg.id, 'tool_output_invalid', errMsg);
              toolResults.push({ tool_use_id: tu.id, content: JSON.stringify({ error: errMsg }) });
              continue;
            }
            result = parsed2.data as typeof result;
          }
          if (isDeferredResult(result)) {
            // request_user_input — pause the conversation. Persist a
            // form-prompt block reflecting the parsed form descriptor so
            // re-loading the conversation surfaces the form again.
            const form = parsed as unknown as AssistFormDescriptor;
            blocks.push({
              kind: 'form-prompt',
              callId: result.callId,
              form: {
                title: form.title,
                description: form.description,
                submitLabel: form.submitLabel,
                fields: form.fields,
              },
            });
            await this.finalizeAssistantMessage(
              assistantMsg.id,
              orgId,
              blocks,
              totalInputTokens,
              totalOutputTokens,
              sink,
            );
            return;
          }
          blocks.push({ kind: 'tool-result', callId: tu.id, result });
          this.stream.emitToolResult(sink, assistantMsg.id, tu.id, result);
          toolResults.push({ tool_use_id: tu.id, content: JSON.stringify(result) });
        } catch (e) {
          const message = (e as Error).message;
          blocks.push({ kind: 'error', code: 'tool_error', message });
          toolResults.push({
            tool_use_id: tu.id,
            content: JSON.stringify({ error: message }),
          });
        }
      }

      // Append the assistant's tool_use turn + the tool_result turn for next loop.
      pendingMessages = [
        ...pendingMessages,
        {
          role: 'assistant',
          content: toolUsesThisLoop.map((tu) => ({
            type: 'tool_use',
            id: tu.id,
            name: tu.name,
            input: tu.input,
          })),
        },
        {
          role: 'user',
          content: toolResults.map((tr) => ({
            type: 'tool_result',
            tool_use_id: tr.tool_use_id,
            content: tr.content,
          })),
        },
      ];
    }
    // If the loop ran to the cap (MAX_DISPATCH_LOOPS) and the last iteration
    // still had pending tool uses, the assistant message has N tool-call blocks
    // but no final text. Log a warning so ops can detect runaway tool loops.
    // The message is still finalized below so the turn closes cleanly.
    if (blocks.length > 0 && !blocks.some((b) => b.kind === 'text')) {
      this.logger.warn(
        `dispatch loop cap hit after ${MAX_DISPATCH_LOOPS} iterations without final text`,
        { flowId, conversationId: conv.id, organizationId: orgId },
      );
    }

    // Loop ended without deferral. Persist mutated flow if changed.
    // workingFlowData was parsed from Flow.data (a FlowGraph) so it is
    // structurally compatible; cast is safe.
    await this.flowsService.updateData(orgId, flowId, workingFlowData as unknown as FlowGraph);
    // FlowGraph keys are `nodes`/`edges` (React Flow shape). Read defensively
    // — older drafts of this code typed working data as `{ vertices, edges }`,
    // and a stale read on `vertices` here would crash any text-only turn.
    const fg = workingFlowData as unknown as { nodes?: unknown[]; edges?: unknown[] };
    this.events.emit(ASSIST_EVENTS.FLOW_MUTATED, {
      conversationId: conv.id,
      flowId,
      organizationId: orgId,
      vertexCount: Array.isArray(fg.nodes) ? fg.nodes.length : 0,
      edgeCount: Array.isArray(fg.edges) ? fg.edges.length : 0,
    });

    await this.finalizeAssistantMessage(
      assistantMsg.id,
      orgId,
      blocks,
      totalInputTokens,
      totalOutputTokens,
      sink,
    );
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

  // ─── sendUserMessage helpers ─────────────────────────────────────────────────

  private async finalizeAssistantMessage(
    messageId: string,
    orgId: string,
    blocks: AssistMessageBlock[],
    inputTokens: number,
    outputTokens: number,
    sink: SseSink,
  ): Promise<void> {
    const cost = this.cost.isKnownModel(ASSIST_MODEL)
      ? this.cost.calculate(ASSIST_MODEL, inputTokens, outputTokens)
      : { costUsd: '0.000000' };
    await this.msgRepo.update({ id: messageId }, {
      blocks: blocks as never,
      inputTokens,
      outputTokens,
      costUsd: cost.costUsd,
      modelId: ASSIST_MODEL,
    });
    this.stream.emitUsage(
      sink,
      messageId,
      inputTokens,
      outputTokens,
      cost.costUsd,
      ASSIST_MODEL,
    );
    this.events.emit(ASSIST_EVENTS.MESSAGE_COMPLETED, {
      messageId,
      organizationId: orgId,
      inputTokens,
      outputTokens,
      costUsd: cost.costUsd,
      modelId: ASSIST_MODEL,
    });
    this.stream.emitDone(sink, messageId);
  }

  private async persistMessage(
    conversationId: string,
    orgId: string,
    role: AssistMessageRoleENUM,
    blocks: AssistMessageBlock[],
  ): Promise<AssistMessage> {
    const saved = await this.msgRepo.save({
      id: randomUUID(),
      conversationId,
      organizationId: orgId,
      role,
      blocks,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      modelId: null,
    } as Partial<AssistMessage>);
    const m = saved as AssistMessage;
    this.events.emit(ASSIST_EVENTS.MESSAGE_CREATED, {
      messageId: m.id,
      conversationId,
      role,
      organizationId: orgId,
    });
    return m;
  }

  private toAnthropicMessages(rows: AssistMessage[]): Array<{ role: string; content: unknown }> {
    return rows.map((r) => {
      if (r.role === AssistMessageRoleENUM.USER) {
        const text = r.blocks.find((b) => b.kind === 'text') as
          | { text: string }
          | undefined;
        return { role: 'user', content: text?.text ?? '' };
      }
      if (r.role === AssistMessageRoleENUM.ASSISTANT) {
        const content: unknown[] = [];
        for (const b of r.blocks) {
          if (b.kind === 'text') content.push({ type: 'text', text: b.text });
          else if (b.kind === 'tool-call')
            content.push({ type: 'tool_use', id: b.callId, name: b.toolName, input: b.args });
        }
        return { role: 'assistant', content };
      }
      if (r.role === AssistMessageRoleENUM.TOOL) {
        const content: unknown[] = [];
        for (const b of r.blocks) {
          if (b.kind === 'tool-result')
            content.push({
              type: 'tool_result',
              tool_use_id: b.callId,
              content: JSON.stringify(b.result),
            });
          else if (b.kind === 'form-submission')
            content.push({
              type: 'tool_result',
              tool_use_id: b.callId,
              content: JSON.stringify(b.values),
            });
        }
        return { role: 'user', content };
      }
      return { role: 'user', content: '' };
    });
  }

  private buildAnthropicToolsManifest(surface: 'flow' | 'popover'): unknown[] {
    return ASSIST_TOOLS.filter((t) => t.surface === surface).map(
      (t: AssistToolDefinition) => ({
        name: t.name,
        description: t.description,
        input_schema: this.zodToJsonSchema(t.inputSchema),
      }),
    );
  }

  private zodToJsonSchema(schema: unknown): unknown {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const conv = require('zod-to-json-schema') as {
        zodToJsonSchema: (s: unknown) => unknown;
      };
      return conv.zodToJsonSchema(schema as never);
    } catch {
      return { type: 'object' };
    }
  }

  private buildToolContext(
    orgId: string,
    actorUserId: string,
    flowId: string,
    conversationId: string,
    workingFlowData: { vertices: unknown[]; edges: unknown[] },
    sink: SseSink,
  ): AssistToolContext {
    return {
      organizationId: orgId,
      actorUserId,
      flowId,
      conversationId,
      workingFlowData,
      emit: (e: AssistStreamEvent) => sink.emit(e),
      services: {
        components: this.componentsService,
        flows: this.flowsService,
        templates: this.templatesService,
        secretRefs: this.secretRefsService,
        componentAiMetadata: this.componentAiMetadataService,
      },
    };
  }

  /**
   * Defense-in-depth: the frontend already replaces secret-kind values with
   * `{ variableName }`, so a raw secret-shaped string arriving here is a
   * security violation. We replace any string value longer than 32 chars with
   * `[REDACTED]` so it never lands in the persisted block or the SSE echo.
   *
   * Threshold rationale: legitimate form submissions for secret fields produce
   * a `{ variableName }` object (not a string), so the string branch is only
   * reached by non-secret fields or by a misbehaving client that bypasses the
   * frontend secret flow. Short non-secret free-text values (≤32 chars) are
   * allowed through; values longer than 32 chars cover all common API-key
   * formats (typically 32–100+ chars) and are redacted as a precaution.
   *
   * Limitation: this redacts ALL non-`{ variableName }` strings >32 chars,
   * including any legitimate free-text answers that exceed that length. This
   * is intentional — prefer the per-field-kind plumbing approach if free-text
   * inputs regularly exceed 32 chars in practice.
   */
  private redactSecretValues(values: AssistFormSubmissionValues): AssistFormSubmissionValues {
    const out: AssistFormSubmissionValues = {};
    for (const [k, v] of Object.entries(values)) {
      if (typeof v === 'string' && v.length > 32) out[k] = '[REDACTED]';
      else out[k] = v;
    }
    return out;
  }

  private anthropicClient?: Anthropic;

  private getAnthropicClient(): Anthropic {
    return this.anthropicClient ?? (this.anthropicClient = new Anthropic());
  }

  /** Test seam — inject a mocked client. NEVER call from production paths. */
  public setAnthropicClientForTest(client: unknown): void {
    this.anthropicClient = client as Anthropic;
  }
}
