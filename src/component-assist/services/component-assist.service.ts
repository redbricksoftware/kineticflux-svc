import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AssistToolNameENUM, uuidv7 } from '@kineticflux/shared-dto';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';
import { AssistStreamService, SseSink } from '../../assist/services/assist-stream.service.js';
import { xmlEscape } from '../../assist/services/canvas-summary.service.js';
import { redactSecretsDeep, redactSecretsFromText } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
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
  private testClient?: Anthropic;

  constructor(
    private readonly stream: AssistStreamService,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    @Inject('ComponentsService') private readonly componentsService: ComponentsServiceLike,
    @Inject('ComponentAIMetadataService')
    private readonly componentAiMetadataService: ComponentAIMetadataServiceLike,
    private readonly assistConfig: AssistConfigService,
    private readonly budgetGate: BudgetGate,
  ) {}

  /** Test seam — inject a mocked client. NEVER call from production paths. */
  setAnthropicClientForTest(client: unknown): void {
    this.testClient = client as Anthropic;
  }

  private async buildClient(apiKey: string, baseUrl?: string | null): Promise<Anthropic> {
    // SSRF guard (ASMISC-1): an admin-supplied baseUrl (Ollama / custom endpoint)
    // is passed straight into the SDK's baseURL, so it must be validated with the
    // DNS-resolving public-URL check (every environment, no NODE_ENV gate) BEFORE
    // the client is constructed. resolveForOrg validates at config-resolve time,
    // but the SDK call is the real network boundary — this is defence-in-depth,
    // mirroring AssistService.buildClient. Skipped when no baseUrl (provider
    // defaults like api.anthropic.com are not user-supplied).
    if (baseUrl) {
      await assertPublicUrlAsync(baseUrl, 'baseUrl');
    }
    return this.testClient ?? new Anthropic({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) });
  }

  private async resolveOrThrow(orgId: string): Promise<{ modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' }> {
    const r = await this.assistConfig.resolveForOrg(orgId);
    if (r.status === 'DISABLED') {
      throw new ForbiddenException({ code: 'assist_disabled', message: 'Assist is disabled for this organization.' });
    }
    if (r.status === 'NOT_CONFIGURED') {
      const code = r.reason === 'platform_key_not_set' ? 'assist_platform_not_configured' : 'assist_org_not_configured';
      throw new ServiceUnavailableException({ code, message: 'Assist is not configured.' });
    }
    return { modelId: r.modelId, apiKey: r.apiKey, baseUrl: r.baseUrl ?? null, source: r.source };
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

    // SECURITY (XC-dos-limits-F1): apply the same per-org budget gate as the
    // panel Assist path. User-funded (BYO-key) turns bypass the cap because the
    // org is paying the provider directly — same policy as assist.service.ts T4.
    // Platform/org-funded turns must not bypass the org budget cap via the
    // popover (defeating the cost-control guarantee for non-AI flows).
    if (resolved.source !== 'user') {
      await this.budgetGate.assertCanProceed(orgId);
    }

    const anthropic = await this.buildClient(resolved.apiKey, resolved.baseUrl);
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

    for (let attempt = 0; attempt < MAX_VALIDATION_RETRIES; attempt++) {
      // Build the messages array. On attempt 0 it is a plain user turn.
      // On retry (attempt > 0, priorAssistantToolUseBlock != null) we extend
      // the conversation with the prior assistant tool_use + a tool_result error.
      let messages: unknown[];
      if (attempt === 0 || !priorAssistantToolUseBlock) {
        messages = [{ role: 'user', content: userPrompt }];
      } else {
        // Multi-turn retry: prior turn → assistant tool_use → user tool_result error.
        messages = [
          { role: 'user', content: userPrompt },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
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
                type: 'tool_result',
                tool_use_id: priorAssistantToolUseBlock.id,
                is_error: true,
                content: lastError ?? 'Validation failed',
              },
            ],
          },
        ];
      }
      this.logger.debug(`attempt ${attempt + 1}/${MAX_VALIDATION_RETRIES} validFieldNames=${JSON.stringify(validFieldNames)}${lastError ? ` lastError="${lastError}"` : ''}`);

      const llmStream = anthropic.messages.stream(
        {
          model: resolved.modelId,
          max_tokens: 1024,
          system: [{ type: 'text', text: systemPrompt }] as never,
          tools: [
            {
              name: proposeConfigUpdateTool.name,
              description: proposeConfigUpdateTool.description,
              input_schema: {
                type: 'object',
                properties: {
                  patch: { type: 'object' },
                  rationale: { type: 'string' },
                },
                required: ['patch', 'rationale'],
              },
            },
          ] as never,
          messages: messages as never,
        },
        // Stream lifecycle (W15): wire the turn-level AbortController so a
        // client disconnect terminates the Anthropic stream. The SDK timeout
        // (60 s) caps per-attempt wall-clock to prevent zombie streams.
        { signal: abortCtrl.signal, timeout: 60_000 },
      );

      let proposedPatch: Record<string, unknown> | null = null;
      let proposedRationale = '';
      let toolUseId = '';
      // Per the Anthropic SSE protocol, `tool_use` arguments stream as
      // `input_json_delta` chunks on `content_block_delta` and the `input`
      // field on `content_block_start` is `{}`. We accumulate the partial
      // JSON across deltas and parse at `content_block_stop`. The fallback
      // path that reads `tu.input` directly only fires when the input is
      // already populated at start (the unit-test mock shape) — production
      // streams always go through the delta accumulator.
      let activeToolName = '';
      let inputJsonAcc = '';
      let stopReason = '';

      for await (const ev of llmStream as AsyncIterable<{
        type: string;
        [k: string]: unknown;
      }>) {
        if (ev.type === 'content_block_start') {
          const cb = ev.content_block as {
            type: string;
            id?: string;
            name?: string;
            input?: { patch?: Record<string, unknown>; rationale?: string };
          };
          if (cb.type === 'tool_use' && cb.name === proposeConfigUpdateTool.name) {
            activeToolName = cb.name;
            toolUseId = cb.id ?? '';
            inputJsonAcc = '';
            // Test-mock compatibility: if input is already populated, capture it.
            if (cb.input && Object.keys(cb.input).length > 0) {
              proposedPatch = cb.input.patch ?? null;
              proposedRationale = cb.input.rationale ?? '';
            }
          }
        } else if (ev.type === 'content_block_delta') {
          const delta = ev.delta as { type: string; partial_json?: string; text?: string };
          if (delta.type === 'input_json_delta' && activeToolName === (proposeConfigUpdateTool.name as string)) {
            inputJsonAcc += delta.partial_json ?? '';
          }
        } else if (ev.type === 'content_block_stop') {
          if (activeToolName === (proposeConfigUpdateTool.name as string) && inputJsonAcc) {
            try {
              const parsed = JSON.parse(inputJsonAcc) as { patch?: Record<string, unknown>; rationale?: string };
              proposedPatch = parsed.patch ?? proposedPatch;
              proposedRationale = parsed.rationale ?? proposedRationale;
            } catch (e) {
              // svc-10-F2 / SVC-XUX-006: log structural metadata only. The raw
              // accumulator is LLM-controlled text that may echo a credential
              // typed into the prompt, and KFLogger does not scrub message
              // strings — so log the length, never a prefix/snippet of content.
              this.logger.warn(`failed to parse tool input JSON: ${(e as Error).message}; rawLen=${inputJsonAcc.length}`);
            }
          }
          activeToolName = '';
        } else if (ev.type === 'message_delta') {
          const d = ev.delta as { stop_reason?: string };
          if (d.stop_reason) stopReason = d.stop_reason;
        }
      }
      // svc-10-F2: log structural metadata only; drop raw patch values and
      // rationale text (LLM-controlled; may echo a credential from the prompt).
      this.logger.debug(`turn complete stop_reason=${stopReason || '(none)'} toolUseId=${toolUseId || '(none)'} patchKeys=${proposedPatch ? JSON.stringify(Object.keys(proposedPatch)) : '(none)'}`);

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
  }
}
