import { Injectable, Logger } from '@nestjs/common';
import type { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { ResolveTierResponseDTO, ResolvedCandidateDTO } from '@kineticflux/shared-dto/tiers/index';
import type { TierRouting } from '../entities/tier-routing.entity.js';
import { filterCandidates, publishedCandidates } from '../tierAvailability.js';
import { TierOrgConfigService } from './tier-org-config.service.js';
import type { LlmCredential } from '../dto/llmCredential.type.js';
import { PlatformLlmCredentialService } from './platform-llm-credential.service.js';
import { TierRoutingService } from './tier-routing.service.js';
import { TierCapabilityMissError, TierNotPublishedError } from '../errors/tierResolution.errors.js';

export interface RequestNeeds {
  tools: boolean;
  vision: boolean;
  structuredOutput: boolean;
  estimatedPromptTokens: number;
}

export interface ResolveTierInput {
  tierKey: TierKeyENUM;
  versionPin?: string;
  orgId: string;
  needs: RequestNeeds;
}

/**
 * Resolves the ordered, executable candidate list for a run step targeting a
 * KF tier: PUBLISHED routing view → tenant provider-allowlist intersection →
 * dynamic per-request need gate (tools/vision/structuredOutput/context) →
 * JIT platform credential per surviving candidate. Hard-fails (never silently
 * degrades) when either the tier has no published version or the candidate
 * set is empty after the allowlist/need gates — dropping a starved set to
 * zero candidates instead of erroring would mask an ops misconfiguration
 * (missing allowlist coverage or a too-strict need) as a capability miss the
 * caller can't act on.
 */
@Injectable()
export class TierResolutionService {
  private readonly logger = new Logger(TierResolutionService.name);

  constructor(
    private readonly tiers: TierRoutingService,
    private readonly orgConfig: TierOrgConfigService,
    private readonly creds: PlatformLlmCredentialService,
  ) {}

  async resolveTier(input: ResolveTierInput): Promise<ResolveTierResponseDTO> {
    // 'latest' is not the name of a version: the editor and older steps may send it for "no pin".
    const view = await this.tiers.findPublished(input.tierKey, input.versionPin && input.versionPin !== 'latest' ? input.versionPin : undefined);
    if (!view) {
      throw new TierNotPublishedError(`Tier ${input.tierKey}${input.versionPin ? ` ${input.versionPin}` : ''} has no published version. Publish a tier-version or choose BYO.`);
    }

    // 1. Allowlist ∩ candidates (empty allowlist = all eligible).
    const cfg = await this.orgConfig.getForOrg(input.orgId);
    const allowed = filterCandidates(publishedCandidates(view), cfg.providerAllowlist);

    // 2. Request-need gate per candidate (publish-time floor already holds — this is the dynamic gate).
    const resolved: ResolvedCandidateDTO[] = [];
    let failure: Error | undefined;
    for (const cand of allowed) {
      const cap = cand.capabilities;
      let credential: LlmCredential;
      try {
        credential = this.creds.resolveFor(cand.provider);
      } catch (err) {
        // One candidate that this deployment cannot use must not take the others with it (svc-110-04).
        failure = err instanceof Error ? err : new Error(String(err));
        this.logger.error(`Tier ${view.tierKey} ${view.version}: left out ${cand.provider}/${cand.modelSlug}: ${failure.message}`);
        continue;
      }
      if (input.needs.tools && !cap.supportsToolCalling) continue;
      if (input.needs.vision && !cap.supportsVision) continue;
      if (input.needs.structuredOutput && !cap.supportsStructuredOutput) continue;
      if (input.needs.estimatedPromptTokens > cap.maxContextTokens) continue;
      resolved.push({
        provider: cand.provider,
        modelSlug: cand.modelSlug,
        config: cand.config ?? {},
        capabilities: cap,
        // Mirrors runner's tierModelResolver.ts:mapResolveTierResponse cast, in
        // the opposite direction: `PlatformLlmCredentialService.resolveFor` returns svc's own
        // typed `LlmCredential` discriminated union, but `ResolvedCandidateDTO
        // .credential` is `Record<string, unknown>` on the wire (shared-dto has
        // no dependency on either side's concrete union) — every `LlmCredential`
        // variant is a plain object of string/optional-string fields, so it's
        // structurally assignable without a cast (no `as` needed here, unlike
        // the runner's read-side `credential as LlmCredential`, which DOES need
        // one — narrowing `Record<string, unknown>` to a concrete union isn't
        // structural, so a shape mismatch there surfaces loudly at the first
        // vendor-client construction call instead).
        credential,
      });
    }

    // 3. Empty set → hard-fail with a specific, actionable message.
    if (resolved.length === 0) {
      if (failure) throw failure;
      throw new TierCapabilityMissError(this.missMessage(input, view));
    }
    return { tierKey: view.tierKey, tierVersion: view.version, candidates: resolved };
  }

  private missMessage(input: ResolveTierInput, view: TierRouting): string {
    const needs: string[] = [];
    if (input.needs.tools) needs.push('tool calling');
    if (input.needs.vision) needs.push('vision');
    if (input.needs.structuredOutput) needs.push('structured output');
    const what = needs.length ? `it requires ${needs.join(' + ')}` : `no provider is available (check the org provider allowlist)`;
    return `${view.tierKey} ${view.version} can't serve this step — ${what}. Choose a capable tier or switch this step to BYO.`;
  }
}
