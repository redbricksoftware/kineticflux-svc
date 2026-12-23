import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AssistProviderENUM, AssistToolNameENUM, InputTypeENUM, uuidv7 } from '@kineticflux/shared-dto';
import { AssistStreamService, SseSink } from '../../assist/services/assist-stream.service.js';
import { buildLlmProvider, apiKeyCredential, METERED_LLM_MAX_RETRIES } from '../../assist/llm/provider.factory.js';
import { stopReasonError } from '../../assist/llm/stop-reason-message.js';
import type { LlmProvider, LlmMessage, LlmReplay, LlmStopReason, LlmToolCall, LlmToolDef, LlmTurnRequest, LlmUsage } from '../../assist/llm/types.js';
import { emptyUsage } from '../../assist/llm/types.js';
import { unreportedUsageOf } from '../../assist/llm/usage.js';
import { xmlEscape } from '../../assist/services/canvas-summary.service.js';
import { hideSecretsInField } from '../../assist/tools/mutation/config-secrets.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { AssistUsageRecorder } from '../../assist/usage/assistUsageRecorder.service.js';
import { componentAssistUsageKey } from '../../assist/usage/assistUsageIdempotencyKey.js';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { recordPricingMiss } from '../../cost/pricingMiss.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { CreditHoldHeartbeat, type CreditHoldHandle } from '../../budget/services/creditHoldHeartbeat.service.js';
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
  getById: (orgId: string, flowId: string) => Promise<{ id: string; data: unknown }>;
}

interface ComponentManifestLike {
  componentId: string;
  displayName: string;
  assistEnabled?: boolean;
  inputs: ReadonlyArray<{ name: string; displayName?: string; type: string; info?: string; aiHint?: string; options?: readonly string[]; required?: boolean }>;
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
    const required = i.required ? ' *required*' : '';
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
  /** The values of the inputs stand beside the `componentId`. */
  data?: { componentId?: string } & Record<string, unknown>;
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
/** Covers the reasoning as well as the patch, which can carry a long prompt or code field. */
const POPOVER_MAX_OUTPUT_TOKENS = 8192;

/**
 * The pre-authorisation one popover request holds while it runs, regardless of
 * funding source (bryced ruling 2026-08-06 — same posture as the panel's
 * `TurnSpendHolds`). Mutable and threaded by reference so the request's
 * `finally` sees whatever was taken, no matter where the request ended.
 */
interface PopoverSpendHolds {
  creditReservationId: string | null;
  creditHold: CreditHoldHandle | null;
}

/**
 * Whether a field of the step holds a secret is what the manifest says, not its name: the `key` of
 * an S3 object or a `pageToken` is none. What looks like a credential, and what stands under such a
 * name inside a value, is hidden in every field; an ordinary identifier is not, however random it looks.
 */
function withoutSecrets(patch: Record<string, unknown>, inputs: readonly { name: string; type: unknown }[]): Record<string, unknown> {
  const secret = new Set(inputs.filter((i) => i.type === InputTypeENUM.SECRET || i.type === InputTypeENUM.SECRET_FILE).map((i) => i.name));
  return Object.fromEntries(
    Object.entries(patch).map(([name, value]) => [
      name,
      secret.has(name)
        ? SECRET_REDACTION_SENTINEL
        : hideSecretsInField(
            inputs.find((i) => i.name === name),
            value,
          ).hidden,
    ]),
  );
}

/** About 8,000 tokens. */
const MAX_SETTINGS_CHARS = 24_000;
const NOT_SHOWN = '[NOT SHOWN: ';

/**
 * The settings of the step for the prompt: those of its inputs, without secrets. One that does not
 * fit is only named. A part of it would come back as the whole value in a proposal.
 */
function settingsForPrompt(data: Record<string, unknown>, inputs: ComponentManifestLike['inputs']): Record<string, unknown> {
  const known = new Set(inputs.map((i) => i.name));
  const settings = withoutSecrets(Object.fromEntries(Object.entries(data).filter(([name, value]) => known.has(name) && value !== undefined)), inputs);
  let left = MAX_SETTINGS_CHARS;
  // The short ones first, so that a long one takes the place of none of them.
  const sizes = Object.entries(settings).map(([name, value]) => {
    const json = JSON.stringify(value);
    // `inPrompt`: as it is written there, where a "<" takes four characters.
    return { name, length: json.length, inPrompt: xmlEscape(json).length };
  });
  for (const { name, length, inPrompt } of sizes.sort((a, b) => a.inPrompt - b.inPrompt)) {
    if (inPrompt > left) settings[name] = `${NOT_SHOWN}${length} characters]`;
    else left -= inPrompt;
  }
  return settings;
}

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
    private readonly cost: CostCalculatorService,
    private readonly creditHeartbeat: CreditHoldHeartbeat,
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
    //
    // maxRetries=0: this generation is metered (recordAssistUsage), so an SDK
    // retry after the request reached the provider would double-generate on the
    // provider's bill. The dispatch loop owns the real retry policy. See
    // METERED_LLM_MAX_RETRIES.
    return this.testProvider ?? buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) }, { maxRetries: METERED_LLM_MAX_RETRIES });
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

  /** @param settings what the canvas has for this step, saved or not. Without it the stored settings count. */
  async stream$(orgId: string, flowId: string, vertexId: string, userPrompt: string, sink: SseSink, settings?: Record<string, unknown>): Promise<void> {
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
    const targetCfg = settingsForPrompt(settings ?? target.data ?? {}, manifest.inputs);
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
    // CREDITS — gated for EVERY source, and now as a HOLD for every source too
    // (bryced ruling 2026-08-06, aligned with the panel's `runTurn` post-fix —
    // supersedes the 2026-08-02 read-only-only posture). A popover request
    // burns real provider tokens whoever's key pays for them, and a credit-less
    // org must not be able to drive assistant activity simply by supplying its
    // own key; a hold (rather than a plain check) closes the same
    // check-then-act race the panel closes — without one, N concurrent popover
    // requests all read the same pre-burst credit snapshot and all proceed.
    // A BYO event still prices to a real charge of zero at settle time
    // (token-svc's BYO arm), so the hold always nets to zero on that arm; it is
    // taken anyway because the RESERVE — not the eventual charge — is what
    // bounds the burst.
    //
    // ADMISSION → 'deny' (SVC-SEC-054 ruling #18). This runs before
    // `buildProvider` and before the first LLM call, so no provider tokens have
    // been burned yet. A token-svc outage refuses the popover request — the
    // ruling's accepted cost, and the same posture the panel Assist path takes,
    // which matters here because this call site exists specifically so the
    // popover cannot be used to bypass a cap the panel enforces.
    const holds: PopoverSpendHolds = { creditReservationId: null, creditHold: null };
    const estimatedCostCents = this.estimatePopoverCostCents(resolved.modelId);
    const credit = await this.budgetGate.reserveCreditsForPlatformCost(orgId, estimatedCostCents, 'deny');
    holds.creditReservationId = credit.reservationId;
    if (credit.reservationId) {
      // The hold outlives this request only as long as the pod does — matching
      // the panel's `runTurn`, `start` is used rather than `withHeartbeat`
      // because the drain point is this method's own `finally` below.
      holds.creditHold = this.creditHeartbeat.start(orgId, credit.reservationId);
    } else {
      // No hold, for a reason that is OUR fault (unpriceable model, missing or
      // unreadable peg, a replayed key) — never the org's. Fall back to the
      // read-only gate so the credits CHECK does not silently disappear along
      // with the hold. A genuine over-allotment still throws.
      await this.budgetGate.assertCreditsAvailable(orgId, 'deny');
    }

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
    // The prior attempt (if it proposed anything) for retry: every call it made,
    // because each one needs a result, and which of them was the proposal.
    let priorAttempt: { calls: LlmToolCall[]; proposalId: string; replay: LlmReplay | undefined } | null = null;
    // Spend across ALL attempts of this request. A validation retry is a second
    // real provider call, so both attempts' tokens belong to the single event
    // `messageId` keys — accumulating here rather than posting per attempt is
    // what keeps that key one-per-unit-of-work.
    const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
    // The response that is under way, for the record of one that breaks off.
    let underWay: { req: LlmTurnRequest; reported: LlmUsage; began: boolean } | null = null;

    // The hold taken above, and the meter (in this method's `finally` below),
    // must both run on EVERY exit from here — proposal emitted, retries
    // exhausted, a provider/client-disconnect throw, or a throw out of
    // `buildProvider` itself (the SSRF guard on an admin-supplied baseUrl) — so
    // everything downstream of the reserve, including `buildProvider`, lives
    // inside this try/finally, matching the panel's `runTurn` shape where the
    // reserve and the rest of the turn share one try/finally. The idempotency
    // key is fixed before the first attempt, so a failed request's burn is
    // metered like any other.
    try {
      const provider = await this.buildProvider(resolved);
      // svc-10-F2: log key metadata only; drop raw userPrompt value (user-controlled,
      // may contain a credential typed into the free-form prompt field).
      this.logger.debug(`stream$ org=${orgId} flow=${flowId} vertex=${vertexId} component=${componentId} model=${resolved.modelId} source=${resolved.source} promptLen=${userPrompt.length}`);

      for (let attempt = 0; attempt < MAX_VALIDATION_RETRIES; attempt++) {
        if (abortCtrl.signal.aborted) return; // nobody waits for the answer
        // Build the messages array. On attempt 0 it is a plain user turn.
        // On retry (attempt > 0, priorAttempt != null) we extend the conversation
        // with the prior assistant tool_use(s) + a tool_result error for each.
        const messages: LlmMessage[] = [{ role: 'user', content: [{ kind: 'text', text: userPrompt }] }];
        if (priorAttempt) {
          const { calls, proposalId, replay: priorReplay } = priorAttempt;
          messages.push(
            { role: 'assistant', content: calls.map((c) => ({ kind: 'tool_use', ...c })), replay: priorReplay },
            {
              role: 'user',
              content: calls.map((c) => ({
                kind: 'tool_result',
                toolUseId: c.id,
                isError: true,
                content: c.id === proposalId ? (lastError ?? 'Validation failed') : 'Ignored. Put every change into one propose_config_update call.',
              })),
            },
          );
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
          maxOutputTokens: POPOVER_MAX_OUTPUT_TOKENS,
          effort: 'low',
        };

        let proposedPatch: Record<string, unknown> | null = null;
        let proposedRationale = '';
        let toolUseId = '';
        const calls: LlmToolCall[] = [];
        let stopReason: LlmStopReason = 'complete';
        let replay: LlmReplay | undefined;

        // Stream lifecycle (W15): the turn-level AbortController is threaded into the
        // provider so a client disconnect terminates the vendor stream. The adapter
        // accumulates + parses the chunked tool arguments and emits one tool-call.
        underWay = { req, reported: emptyUsage(), began: false };
        for await (const ev of provider.streamTurn(req, abortCtrl.signal)) {
          underWay.began = true;
          // ev.name is the raw string tool name reported by the LLM stream (LlmStreamEvent);
          // proposeConfigUpdateTool.name is AssistToolNameENUM. Cast to string for the
          // comparison rather than widening the stream event's type — a hallucinated/unknown
          // tool name must still be representable as a plain string there.
          if (ev.type === 'tool-call') calls.push({ id: ev.id, name: ev.name, input: ev.input });
          if (ev.type === 'tool-call' && ev.name === (proposeConfigUpdateTool.name as string)) {
            toolUseId = ev.id;
            const input = (ev.input ?? {}) as { patch?: Record<string, unknown>; rationale?: string };
            proposedPatch = input.patch ?? null;
            proposedRationale = input.rationale ?? '';
          } else if (ev.type === 'usage') {
            // These used to be dropped on the floor with the text deltas, which
            // made the popover the one Assist surface whose LLM spend was
            // completely invisible to token-svc.
            underWay.reported = ev.usage;
            usage.inputTokens += ev.usage.inputTokens;
            usage.outputTokens += ev.usage.outputTokens;
            usage.cacheCreationTokens += ev.usage.cacheCreationTokens;
            usage.cacheReadTokens += ev.usage.cacheReadTokens;
          } else if (ev.type === 'stop') {
            stopReason = ev.reason;
            replay = ev.replay;
          }
          // text-delta / activity: component-assist only consumes the tool call.
        }
        underWay = null;
        // svc-10-F2: log structural metadata only; drop raw patch values and
        // rationale text (LLM-controlled; may echo a credential from the prompt).
        this.logger.debug(`turn complete toolUseId=${toolUseId || '(none)'} patchKeys=${proposedPatch ? JSON.stringify(Object.keys(proposedPatch)) : '(none)'}`);

        // The same request would end the same way, so this is not worth a retry.
        if (stopReason !== 'complete') {
          const { code, message } = stopReasonError(stopReason);
          this.logger.warn(`response ended with ${stopReason} for vertex=${vertexId} component=${componentId} model=${resolved.modelId}`);
          this.stream.emitError(sink, messageId, code, message);
          this.stream.emitDone(sink, messageId);
          return;
        }

        if (!proposedPatch) {
          lastError = 'No proposal returned. Call propose_config_update.';
          this.logger.debug(`no proposal captured this turn — retrying`);
          priorAttempt = null; // No tool_use to reference in retry
          continue;
        }

        // Capture the attempt for a potential retry (svc-10-F3).
        priorAttempt = { calls, proposalId: toolUseId, replay };

        // Validate every patch key against the manifest's input names.
        const invalid = Object.keys(proposedPatch).filter((k) => !validFieldNames.includes(k));
        if (invalid.length > 0) {
          lastError = `Invalid field names: ${invalid.join(', ')}. Only these are valid: ${validFieldNames.join(', ')}.`;
          this.logger.debug(`invalid field names: ${invalid.join(', ')} — retrying`);
          continue;
        }

        const echoed = Object.keys(proposedPatch).filter((k) => JSON.stringify(proposedPatch?.[k])?.includes(NOT_SHOWN));
        if (echoed.length > 0) {
          lastError = `The value of ${echoed.join(', ')} is too long to be shown to you, so you cannot change a part of it. Leave the field out, or write its whole new value.`;
          continue;
        }

        // Success — emit tool-call + tool-result + done and return.
        // SVC-SEC-004: redact the STREAMED copy before it crosses the SSE
        // boundary. The REAL patch was already validated against the manifest
        // above and is not mutated; only the emitted copy is scrubbed so a secret
        // the model echoed from the prompt/config never reaches the browser.
        // Mirrors AssistService.dispatchOneTool — redactSecretsDeep on the tool
        // args (whole-value / sensitive-key matches), redactSecretsFromText on the
        // free-form rationale (inline token matches). The browser applies this copy, and
        // leaves out every field with the sentinel in it: see withoutSecrets.
        const redactedPatch = withoutSecrets(proposedPatch, manifest.inputs);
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
      const notCharged = underWay && (underWay.began || abortCtrl.signal.aborted) ? unreportedUsageOf(underWay.req, '', underWay.reported) : null;
      await this.meterPopoverSpend({ orgId, flowId, vertexId, componentId, messageId, resolved, usage, notCharged, holds });
      // Release the pre-flight hold now that the request has reached a
      // terminal state — mirrors the panel's `runTurn` finally. The usage POST
      // above already consumed it inside token-svc's own transaction when a
      // reservation was named, so this release answers `noop` and cannot
      // double-free; on every other exit (no proposal, metering itself failed)
      // it is what actually hands the capacity back rather than leaving it to
      // its TTL.
      try {
        holds.creditHold?.stop();
        await this.budgetGate.releaseCredits(orgId, holds.creditReservationId);
      } catch (releaseErr) {
        this.logger.warn(`stream$: hold release failed orgId=${orgId} creditReservationId=${holds.creditReservationId ?? 'null'} err=${String(releaseErr)} — the reservation will expire via TTL`);
      }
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
    /** An estimate of what a broken-off response used beyond that, see `unreportedUsageOf`. */
    notCharged: ReturnType<typeof unreportedUsageOf>;
    holds: PopoverSpendHolds;
  }): Promise<void> {
    const { orgId, flowId, vertexId, componentId, messageId, resolved, usage, notCharged, holds } = params;
    // Nothing burned: the request threw before its first stream. A response that broke
    // off is recorded also when the vendor reported nothing.
    if (!notCharged && usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens === 0) return;
    try {
      await this.usageRecorder.recordAssistUsage({
        organizationId: orgId,
        eventName: 'component_assist',
        idempotencyKey: componentAssistUsageKey(messageId),
        source: resolved.source,
        provider: resolved.provider,
        modelId: resolved.modelId,
        usage,
        occurredAt: new Date(),
        creditReservationId: this.liveCreditHoldId(orgId, holds),
        metadata: { flowId, vertexId, componentId, ...(notCharged ? { estimatedNotCharged: notCharged } : {}) },
      });
    } catch (e) {
      this.logger.warn(`component-assist usage metering threw for message=${messageId}: ${(e as Error).message} — the proposal stands, the spend is unbilled`);
    }
  }

  /**
   * Conservative pre-request cost estimate (integer cents), used to size the
   * popover's credit hold — mirrors `AssistService.holdCreditsFor`,
   * scaled down to this surface's much smaller call shape: at most
   * MAX_VALIDATION_RETRIES real provider calls, each up to its output cap, with
   * input bounded at ~12K tokens
   * (system prompt + manifest schema + the settings of the step + one user
   * prompt — no conversation history, unlike the panel).
   *
   * Over-estimating only reserves headroom — it never over-CHARGES, because
   * token-svc prices the real spend from the token counts on the usage POST at
   * settle time (zero for a BYO event, which token-svc always waives) and the
   * hold is consumed rather than billed. An unknown/unpriced model estimates 0,
   * which takes no hold at all and falls back to the read-only credits gate.
   */
  private estimatePopoverCostCents(modelId: string): string {
    if (!this.cost.isKnownModel(modelId)) {
      recordPricingMiss(this.logger, 'component_assist_estimate', modelId);
      return '0';
    }
    const PER_REQUEST_OUTPUT_TOKENS = MAX_VALIDATION_RETRIES * POPOVER_MAX_OUTPUT_TOKENS;
    const PER_REQUEST_INPUT_TOKENS = MAX_VALIDATION_RETRIES * 12_288;
    const { costUsd } = this.cost.calculate({
      modelId,
      inputTokens: PER_REQUEST_INPUT_TOKENS,
      outputTokens: PER_REQUEST_OUTPUT_TOKENS,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    });
    return String(Math.ceil(Number(costUsd) * 100));
  }

  /**
   * The credit hold to name on the usage POST, or null if it died mid-request.
   * Mirrors `AssistService.liveCreditHoldId` — see that method's doc for why a
   * dead hold must never be named (the capacity behind it may already belong
   * to a different reservation).
   */
  private liveCreditHoldId(orgId: string, holds: PopoverSpendHolds): string | null {
    if (!holds.creditReservationId) return null;
    if (holds.creditHold && !holds.creditHold.isAlive()) {
      this.logger.warn(`stream$: credit hold ${holds.creditReservationId} for org=${orgId} died mid-request — posting usage WITHOUT it. The charge still lands; only the netting is lost.`);
      return null;
    }
    return holds.creditReservationId;
  }
}
