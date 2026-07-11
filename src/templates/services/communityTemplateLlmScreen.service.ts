import { Injectable } from '@nestjs/common';
import type { FlowEdge, FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import type { TemplateScanFinding } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import { AssistProviderENUM } from '@kineticflux/shared-dto/enums/assistProvider.enum';
import { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import { apiKeyCredential, buildLlmProvider } from '../../assist/llm/provider.factory.js';
import type { LlmProvider } from '../../assist/llm/types.js';

export interface LlmScreenResult {
  outcome: 'CLEAN' | 'FLAGGED' | 'UNAVAILABLE' | 'ERROR';
  findings: TemplateScanFinding[];
}

/**
 * Bounds the LLM screen call (fix wave 1, Minor). `complete()` providers only
 * wire the caller's `signal` through to the SDK (no built-in HTTP timeout —
 * unlike `streamTurn`'s 90s SDK-level timeout in anthropic.provider.ts), so an
 * un-timed AbortController never fires and a hung provider call can sit
 * indefinitely — well past the 15-minute stale-SCANNING reconciler window.
 * This is the precondition for the orchestrator's fail-closed guarantee: an
 * abort here rejects `provider.complete`, which the catch below turns into
 * outcome ERROR, which the orchestrator routes to PENDING_REVIEW.
 */
const LLM_SCREEN_TIMEOUT_MS = 60_000;

const SYSTEM_PROMPT = `You are a trust-and-safety reviewer for a workflow-automation template marketplace.
You receive a template's name, description, and its flow-graph JSON (secrets already blanked).
Look for: (1) leftover secrets or personal data the deterministic scan may have missed,
(2) suspicious or malicious intent (data exfiltration, phishing, abuse of webhooks),
(3) a title/description that misrepresents what the graph does.
Respond with ONLY a JSON object, no prose: {"verdict":"CLEAN"} or
{"verdict":"FLAGGED","findings":[{"code":"<snake_case_code>","detail":"<one sentence>"}]}.
When uncertain, FLAG — a human reviews flagged templates.`;

@Injectable()
export class CommunityTemplateLlmScreen {
  constructor(private readonly assistConfig: AssistConfigService) {}

  /** Test seam — spec'd via direct property override in unit tests. */
  protected buildProvider = async (cfg: { provider: AssistProviderENUM; apiKey: string; baseUrl: string | null }): Promise<LlmProvider> => buildLlmProvider({ provider: cfg.provider, credential: apiKeyCredential(cfg.apiKey, cfg.baseUrl) });

  async screen(graph: { nodes: FlowNode[]; edges: FlowEdge[] }, meta: { name: string; description: string | null }, publisherOrgId: string): Promise<LlmScreenResult> {
    const resolved = await this.assistConfig.resolveForOrg(publisherOrgId).catch(() => null);
    if (!resolved || resolved.status !== 'OK') {
      return {
        outcome: 'UNAVAILABLE',
        findings: [{ code: 'llm_unavailable', detail: 'LLM screen unavailable — routed to human review (fail-closed).' }],
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LLM_SCREEN_TIMEOUT_MS);
    try {
      const provider = await this.buildProvider(resolved);
      const user = JSON.stringify({ name: meta.name, description: meta.description, graph });
      const result = await provider.complete(
        {
          modelId: resolved.modelId,
          system: { text: SYSTEM_PROMPT, cacheable: resolved.provider !== AssistProviderENUM.OLLAMA },
          messages: [{ role: 'user', content: [{ kind: 'text', text: user }] }],
          maxOutputTokens: 1024,
        },
        controller.signal,
      );
      return this.parseVerdict(result.text);
    } catch {
      return { outcome: 'ERROR', findings: [{ code: 'scan_error', detail: 'LLM screen failed — routed to human review.' }] };
    } finally {
      clearTimeout(timer);
    }
  }

  private parseVerdict(text: string): LlmScreenResult {
    const jsonText = text
      .replace(/^```(?:json)?\s*/m, '')
      .replace(/```\s*$/m, '')
      .trim();
    try {
      const parsed = JSON.parse(jsonText) as { verdict?: string; findings?: Array<{ code?: string; detail?: string }> };
      if (parsed.verdict === 'CLEAN') return { outcome: 'CLEAN', findings: [] };
      if (parsed.verdict === 'FLAGGED') {
        const findings = (parsed.findings ?? []).map((f) => ({
          code: 'llm_flag',
          detail: `${f.code ?? 'flag'}: ${f.detail ?? 'no detail'}`,
        }));
        return { outcome: 'FLAGGED', findings: findings.length ? findings : [{ code: 'llm_flag', detail: 'Flagged without detail.' }] };
      }
    } catch {
      /* fall through — fail closed */
    }
    return { outcome: 'FLAGGED', findings: [{ code: 'llm_unparseable', detail: 'LLM verdict was not parseable JSON.' }] };
  }
}
