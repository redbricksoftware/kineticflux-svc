import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AssistProviderENUM, AssistToolNameENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistStreamService, SseSink } from '../../assist/services/assist-stream.service.js';
import { buildLlmProvider, apiKeyCredential } from '../../assist/llm/provider.factory.js';
import type { LlmProvider, LlmMessage, LlmToolDef, LlmTurnRequest } from '../../assist/llm/types.js';
import { xmlEscape } from '../../assist/services/canvas-summary.service.js';
import { redactSecretsDeep, redactSecretsFromText } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { AssistUsageRecorder } from '../../assist/services/assistUsageRecorder.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { proposeConfigUpdateTool } from '../tools/propose-config-update.tool.js';
import { buildComponentSystemPrompt } from '../prompts/component-system-prompt.template.js';

/**
 * Ephemeral per-vertex Assist surface. Drives a single LLM turn and emits ONE
 * proposal (tool-call + tool-result + done) via SSE. NOT persisted —
 * `assist_conversation` / `assist_message` rows are reserved for the panel
 * surface.
 *
 * The dispatch loop runs at most twice: if the model proposes a patch with
 * field names that don't exist on the manifest, we feed the validation error
 * back into a follow-up turn so the model can self-correct. Two attempts
 * total — third attempt would burn tokens for diminishing returns.
 */
interface FlowsServiceLike {
  getById: (orgId: string, flowId: string) => Promise<{ id: string; data: unknown; basedOnTemplateId?: string | null }>;
}

interface ComponentManifestLike {
  componentId: string;
  displayName: string;
  assistEnabled?: boolean;
  inputs: ReadonlyArray<{ name: string; displayName?: string; type: string; info?: string; aiHint?: string; options?: readonly string[] }>;
  outputs: ReadonlyArray<{ name: string; displayName?: string; type: string }>;
}

/**
 * Render a manifest's inputs/outputs as a readable table for the AI system
 * prompt rather than a raw JSON blob. Each input line is:
 *   <name> | "<displayName>" | <TYPE> [options] | <info> [aiHint]
 * This lets the model trivially map natural-language references like
 * "resource id" → `resource_id` without having to parse JSON.
 */
function renderSchemaForAI(inputs: ComponentManifestLike['inputs'], outputs: ComponentManifestLike['outputs']): string {
  const inputLines = inputs.map((i) => {
    const optionsPart = Array.isArray((i as { options?: string[] }).options) && (i as { options?: string[] }).options!.length ? ` [${(i as { options?: string[] }).options!.join(' | ')}]` : '';
    const infoPart = i.info ? ` — ${i.info}` : '';
    const hintPart = i.aiHint ? ` (AI note: ${i.aiHint})` : '';
    const required = (i as { required?: boolean }).required ? ' *required*' : '';
    return `  ${i.name} | "${i.displayName ?? i.name}" | ${i.type}${optionsPart}${required}${infoPart}${hintPart}`;
  });
  const outputLines = outputs.map((o) => `  ${o.name} | "${o.displayName ?? o.name}" | ${o.type}`);
  return `Inputs:\n${inputLines.join('\n')}\n\nOutputs:\n${outputLines.join('\n')}`;
}

interface ComponentsServiceLike {
  listManifests: () => ReadonlyArray<ComponentManifestLike>;
}

interface ComponentAIMetadataServiceLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

interface FlowNodeLike {
  id: string;
  type?: string;
  data?: { componentId?: string; config?: Record<string, unknown> } & Record<string, unknown>;
}

interface FlowEdgeLike {
  source: string;
  target: string;
}

interface FlowGraphLike {
  nodes?: FlowNodeLike[];
  edges?: FlowEdgeLike[];
}

const MAX_VALIDATION_RETRIES = 2;

@Injectable()
export class ComponentAssistService {
  private readonly logger = new Logger(ComponentAssistService.name);
  private testProvider?: LlmProvider;

  constructor(
    private readonly stream: AssistStreamService,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    @Inject('ComponentsService') private readonly componentsService: ComponentsServiceLike,
    @Inject('ComponentAIMetadataService')
    private readonly componentAiMetadataService: ComponentAIMetadataServiceLike,
    private readonly assistConfig: AssistConfigService,
    private readonly budgetGate: BudgetGate,
    private readonly usageRecorder: AssistUsageRecorder,
  ) {}

  /** Test seam — inject a fake LlmProvider. NEVER call from production paths. */
  setProviderForTest(p: LlmProvider): void {
    this.testProvider = p;
  }

  private async buildProvider(resolved: { provider: AssistProviderENUM; apiKey: string; baseUrl: string | null }): Promise<LlmProvider> {
    // Select + construct the org's configured provider (Anthropic / Ollama /
    // OpenAI) via the shared factory. SSRF gating of an admin-supplied baseUrl
    // lives in buildLlmProvider (assertAssistBaseUrlAllowed — strict in cloud, dev
    // carve-out for local Ollama). resolveForOrg validated it once already; this is
    // the SDK network boundary.
    return this.testProvider ?? buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) });
  }

  private async resolveOrThrow(orgId: string): Promise<{ provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' }> {
    const r = await this.assistConfig.resolveForOrg(orgId);
    if (r.status === 'DISABLED') {
      throw new ForbiddenException({ code: 'assist_disabled', message: 'Assist is disabled for this organization.' });
    }
    if (r.status === 'NOT_CONFIGURED') {
      const code = r.reason === 'platform_key_not_set' ? 'assist_platform_not_configured' : 'assist_org_not_configured';
      throw new ServiceUnavailableException({ code, message: 'Assist is not configured.' });
    }
    return { provider: r.provider, modelId: r.modelId, apiKey: r.apiKey, baseUrl: r.baseUrl ?? null, source: r.source };
  }

  async stream$(orgId: string, flowId: string, vertexId: string, userPrompt: string, sink: SseSink): Promise<void> {
    // Stream lifecycle (W15): abort all Anthropic streams on SSE client
    // disconnect. We wrap the incoming sink so abort fires exactly once.
    const abortCtrl = new AbortController();
    // Snapshot the original close function before overwriting it. Stored as an
    // explicit `() => void` so ESLint sees a plain function, not an unbound method.
    const savedClose: () => void = sink.close;
    sink.close = (): void => {
      abortCtrl.abort();
      savedClose();
    };

    // 1. Load flow (cross-org → 404 surfaces here through FlowService.findOne).
    const flow = await this.flowsService.getById(orgId, flowId);
    const graph = (flow.data as FlowGraphLike) ?? { nodes: [], edges: [] };
    const nodes = graph.nodes ?? [];
    const edges = graph.edges ?? [];

    // 2. Find target node — FlowGraph uses `nodes`/`edges` per the T20 fix.
    const target = nodes.find((n) => n.id === vertexId);
    if (!target) throw new NotFoundException(`vertex ${vertexId} not found`);

    const componentId = typeof target.data?.componentId === 'string' ? target.data.componentId : undefined;
    if (!componentId) throw new NotFoundException(`vertex ${vertexId} has no componentId`);

    // 3. Resolve manifest. Missing manifest OR assistEnabled=false → 404.
    const manifest = this.componentsService.listManifests().find((m) => m.componentId === componentId);
    if (!manifest) throw new NotFoundException(`component ${componentId} not found`);
    if (manifest.assistEnabled === false) {
      throw new NotFoundException(`component ${componentId} does not support Assist`);
    }

    // 4. Build neighbor lists.
    const upstreamIds = new Set(edges.filter((e) => e.target === vertexId).map((e) => e.source));
    const downstreamIds = new Set(edges.filter((e) => e.source === vertexId).map((e) => e.target));
    const upstream = nodes.filter((n) => upstreamIds.has(n.id));
    const downstream = nodes.filter((n) => downstreamIds.has(n.id));

    // 5. Resolve component-author AI metadata.
    const aiMeta = await this.componentAiMetadataService.resolveForComponent(componentId);

    // 6. Build the popover system prompt.
    // Prompt-injection mitigation (AS1 MEDIUM): wrap the user-controlled config
    // in XML delimiters so the model can distinguish canvas field values from
    // surrounding instruction text, per Anthropic's prompt hardening guidance.
    const targetCfg = target.data?.config ?? {};
    // XML-escape the JSON-serialised config so a crafted field value containing
    // `</vertex_config>` cannot break out of the delimiter (AS1 MEDIUM).
    const systemPrompt = buildComponentSystemPrompt({
      targetVertex: `${xmlEscape(target.id)} [${xmlEscape(componentId)}] config: <vertex_config>${xmlEscape(JSON.stringify(targetCfg))}</vertex_config>`,
      upstreamNeighbors: upstream.map((n) => `- ${n.id} [${n.data?.componentId ?? n.type ?? '?'}]`).join('\n'),
      downstreamNeighbors: downstream.map((n) => `- ${n.id} [${n.data?.componentId ?? n.type ?? '?'}]`).join('\n'),
      componentSchema: renderSchemaForAI(manifest.inputs, manifest.outputs),
      aiSystemPromptNotes: aiMeta.aiSystemPromptNotes ?? '',
    });

    // 7. Resolve org-level Assist config (DISABLED/NOT_CONFIGURED → throws
    // before headers are flushed so the controller surfaces a proper HTTP
    // status, matching the panel surface).
    const resolved = await this.resolveOrThrow(orgId);

    // SECURITY (XC-dos-limits-F1): apply the same per-org gating as the panel
    // Assist path, so the popover cannot be used to bypass a cap the panel
    // enforces.
    //
    // CREDITS — checked for EVERY source (bryced ruling 2026-08-02). A popover
    // request burns real provider tokens whoever's key pays for them, and a
    // credit-less org must not be able to drive assistant activity simply by
    // supplying its own key. Read-only, never a hold: holds are for
    // platform-funded spend that gets settled against a charge, and this path
    // takes none. Fails OPEN on a token-svc outage by design (see
    // BudgetGate.assertCreditsAvailable). Reference posture:
    // `DiagnosisEligibilityService.reserveCreditsFor`.
    await this.budgetGate.assertCreditsAvailable(orgId);

    // CENTS — unchanged: skipped only for a user-supplied key, whose spend never
    // reaches the org's USD cap. NOTE this arm is deliberately NARROWER than the
    // panel's BYO test (`source === 'platform'`): org-level BYO is cents-gated
    // here but not there. The comment this replaces claimed the two were the
    // same policy; they are not, and the cents dimension is being retired, so
    // the divergence is left alone rather than papered over.
    if (resolved.source !== 'user') {
      await this.budgetGate.assertCanProceed(orgId);
    }

    const provider = await this.buildProvider(resolved);
    // svc-10-F2: log key metadata only; drop raw userPrompt value (user-controlled,
    // may contain a credential typed into the free-form prompt field).
    this.logger.debug(`stream$ org=${orgId} flow=${flowId} vertex=${vertexId} component=${componentId} model=${resolved.modelId} source=${resolved.source} promptLen=${userPrompt.length}`);

    const messageId = uuidv7();
    const validFieldNames = manifest.inputs.map((i) => i.name);

    // 8. Validation-retry loop (max 2 attempts).
    //
    // svc-10-F3: on a retry we build a proper multi-turn conversation:
    //   [user msg] → [assistant tool_use block] → [user tool_result with is_error]
    // so the model sees its own prior tool call and the structured error, matching
    // the Anthropic tool-use error-feedback protocol and improving self-correction.
    //
    // State carried across attempts:
    let lastError: string | null = null;
    // Track the prior assistant turn's tool_use block (if any) for retry.
    let priorAssistantToolUseBlock: { id: string; input: Record<string, unknown>; rationale: string } | null = null;
    // Spend across ALL attempts of this request. A validation retry is a second
    // real provider call, so both attempts' tokens belong to the single event
    // `messageId` keys — accumulating here rather than posting per attempt is
    // what keeps that key one-per-unit-of-work.
    const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };

    // The meter runs on EVERY exit below — proposal emitted, retries exhausted,
    // or a provider/client-disconnect throw on the way out. Unlike the panel turn
    // (which leaves an aborted turn unmetered because a half-turn has no obvious
    // idempotency key), this request's key is fixed before the first attempt and
    // does not depend on how the request ended, so there is no reason to let a
    // failed request's burn go unbilled.
    try {
      for (let attempt = 0; attempt < MAX_VALIDATION_RETRIES; attempt++) {
        // Build the messages array. On attempt 0 it is a plain user turn.
        // On retry (attempt > 0, priorAssistantToolUseBlock != null) we extend
        // the conversation with the prior assistant tool_use + a tool_result error.
        let messages: LlmMessage[];
        if (attempt === 0 || !priorAssistantToolUseBlock) {
          messages = [{ role: 'user', content: [{ kind: 'text', text: userPrompt }] }];
        } else {
          // Multi-turn retry: prior turn → assistant tool_use → user tool_result error.
          messages = [
            { role: 'user', content: [{ kind: 'text', text: userPrompt }] },
            {
              role: 'assistant',
              content: [
                {
                  kind: 'tool_use',
                  id: priorAssistantToolUseBlock.id,
                  name: proposeConfigUpdateTool.name,
                  input: { patch: priorAssistantToolUseBlock.input, rationale: priorAssistantToolUseBlock.rationale },
                },
              ],
            },
            {
              role: 'user',
              content: [
                {
                  kind: 'tool_result',
                  toolUseId: priorAssistantToolUseBlock.id,
                  isError: true,
                  content: lastError ?? 'Validation failed',
                },
              ],
            },
          ];
        }
        this.logger.debug(`attempt ${attempt + 1}/${MAX_VALIDATION_RETRIES} validFieldNames=${JSON.stringify(validFieldNames)}${lastError ? ` lastError="${lastError}"` : ''}`);

        // Neutral turn request. The Anthropic adapter serializes the wire and applies
        // no prompt caching (component-assist uses a plain system prompt), then emits
        // a COMPLETE tool-call once propose_config_update's arguments are fully parsed.
        const tools: LlmToolDef[] = [
          {
            name: proposeConfigUpdateTool.name,
            description: proposeConfigUpdateTool.description,
            parametersJsonSchema: {
              type: 'object',
              properties: {
                patch: { type: 'object' },
                rationale: { type: 'string' },
              },
              required: ['patch', 'rationale'],
            },
          },
        ];
        const req: LlmTurnRequest = {
          modelId: resolved.modelId,
          system: { text: systemPrompt, cacheable: false },
          messages,
          tools,
          maxOutputTokens: 1024,
        };

        let proposedPatch: Record<string, unknown> | null = null;
        let proposedRationale = '';
        let toolUseId = '';

        // Stream lifecycle (W15): the turn-level AbortController is threaded into the
        // provider so a client disconnect terminates the vendor stream. The adapter
        // accumulates + parses the chunked tool arguments and emits one tool-call.
        for await (const ev of provider.streamTurn(req, abortCtrl.signal)) {
          // ev.name is the raw string tool name reported by the LLM stream (LlmStreamEvent);
          // proposeConfigUpdateTool.name is AssistToolNameENUM. Cast to string for the
          // comparison rather than widening the stream event's type — a hallucinated/unknown
          // tool name must still be representable as a plain string there.
          if (ev.type === 'tool-call' && ev.name === (proposeConfigUpdateTool.name as string)) {
            toolUseId = ev.id;
            const input = (ev.input ?? {}) as { patch?: Record<string, unknown>; rationale?: string };
            proposedPatch = input.patch ?? null;
            proposedRationale = input.rationale ?? '';
          } else if (ev.type === 'usage') {
            // These used to be dropped on the floor with the text deltas, which
            // made the popover the one Assist surface whose LLM spend was
            // completely invisible to token-svc.
            usage.inputTokens += ev.usage.inputTokens;
            usage.outputTokens += ev.usage.outputTokens;
            usage.cacheCreationTokens += ev.usage.cacheCreationTokens;
            usage.cacheReadTokens += ev.usage.cacheReadTokens;
          }
          // text-delta / stop: component-assist only consumes the tool call.
        }
        // svc-10-F2: log structural metadata only; drop raw patch values and
        // rationale text (LLM-controlled; may echo a credential from the prompt).
        this.logger.debug(`turn complete toolUseId=${toolUseId || '(none)'} patchKeys=${proposedPatch ? JSON.stringify(Object.keys(proposedPatch)) : '(none)'}`);

        if (!proposedPatch) {
          lastError = 'No proposal returned. Call propose_config_update.';
          this.logger.debug(`no proposal captured this turn — retrying`);
          priorAssistantToolUseBlock = null; // No tool_use to reference in retry
          continue;
        }

        // Capture the tool-use block for a potential retry (svc-10-F3).
        priorAssistantToolUseBlock = { id: toolUseId, input: proposedPatch, rationale: proposedRationale };

        // Validate every patch key against the manifest's input names.
        const invalid = Object.keys(proposedPatch).filter((k) => !validFieldNames.includes(k));
        if (invalid.length > 0) {
          lastError = `Invalid field names: ${invalid.join(', ')}. Only these are valid: ${validFieldNames.join(', ')}.`;
          this.logger.debug(`invalid field names: ${invalid.join(', ')} — retrying`);
          continue;
        }

        // Success — emit tool-call + tool-result + done and return.
        // SVC-SEC-004: redact the STREAMED copy before it crosses the SSE
        // boundary. The REAL patch was already validated against the manifest
        // above and is not mutated; only the emitted copy is scrubbed so a secret
        // the model echoed from the prompt/config never reaches the browser.
        // Mirrors AssistService.dispatchOneTool — redactSecretsDeep on the tool
        // args (whole-value / sensitive-key matches), redactSecretsFromText on the
        // free-form rationale (inline token matches).
        const redactedPatch = redactSecretsDeep(proposedPatch);
        const redactedRationale = redactSecretsFromText(proposedRationale);
        this.logger.debug(`emitting proposal — keys=${Object.keys(proposedPatch).join(',')}`);
        this.stream.emitToolCall(sink, messageId, toolUseId, AssistToolNameENUM.PROPOSE_CONFIG_UPDATE, { patch: redactedPatch, rationale: redactedRationale });
        this.stream.emitToolResult(sink, messageId, toolUseId, {
          patch: redactedPatch,
          rationale: redactedRationale,
        });
        this.stream.emitDone(sink, messageId);
        return;
      }

      // Both attempts failed — surface the last validation error and close.
      this.logger.warn(`exhausted ${MAX_VALIDATION_RETRIES} attempts for vertex=${vertexId} component=${componentId}; lastError="${lastError}"`);
      this.stream.emitError(sink, messageId, 'invalid_proposal', lastError ?? 'Validation failed');
      this.stream.emitDone(sink, messageId);
    } finally {
      await this.meterPopoverSpend({ orgId, flowId, vertexId, componentId, messageId, resolved, usage });
    }
  }

  /**
   * Meter one popover request's spend on token-svc.
   *
   * `messageId` is the idempotency key. It is not a durable row id — the popover
   * surface persists nothing — but it is minted once per request and shared by
   * every validation attempt within it, which is what the key has to be: one
   * value per unit of work, stable for as long as that work lasts.
   *
   * Guarded and never rethrown: this runs in the request's `finally`, so a throw
   * here would replace the real outcome (or the real error) with a billing
   * failure. `recordAssistUsage` already promises not to throw; this exists so a
   * regression in that promise degrades to an unbilled proposal.
   */
  private async meterPopoverSpend(params: {
    orgId: string;
    flowId: string;
    vertexId: string;
    componentId: string;
    messageId: string;
    resolved: { provider: AssistProviderENUM; modelId: string; source: 'user' | 'org' | 'platform' };
    usage: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };
  }): Promise<void> {
    const { orgId, flowId, vertexId, componentId, messageId, resolved, usage } = params;
    // Nothing burned — a provider that reported no usage, or a request that threw
    // before its first stream. A zero-token event is ledger noise.
    if (usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens === 0) return;
    try {
      await this.usageRecorder.recordAssistUsage({
        organizationId: orgId,
        eventName: 'component_assist',
        idempotencyKey: messageId,
        source: resolved.source,
        provider: resolved.provider,
        modelId: resolved.modelId,
        usage,
        occurredAt: new Date(),
        metadata: { flowId, vertexId, componentId },
      });
    } catch (e) {
      this.logger.warn(`component-assist usage metering threw for message=${messageId}: ${(e as Error).message} — the proposal stands, the spend is unbilled`);
    }
  }
}
