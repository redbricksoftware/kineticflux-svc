import { Injectable } from '@nestjs/common';
import type { ResolveTierResponseDTO, ResolvedCandidateDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { TierOrgConfigService } from './tier-org-config.service.js';
import { PlatformLlmCredentialService } from './platform-llm-credential.service.js';
import { filterCandidates } from './provider-allowlist.service.js';
import { TierCapabilityMissError, TierNotPublishedError } from '../errors/tierResolution.errors.js';

export interface RequestNeeds {
  tools: boolean;
  vision: boolean;
  structuredOutput: boolean;
  estimatedPromptTokens: number;
}

export interface ResolveTierInput {
  tierKey: TierRoutingViewDTO['tierKey'];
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
  constructor(
    private readonly tokenSvc: TokenSvcClientService,
    private readonly orgConfig: TierOrgConfigService,
    private readonly creds: PlatformLlmCredentialService,
  ) {}

  async resolveTier(input: ResolveTierInput): Promise<ResolveTierResponseDTO> {
    const view = await this.tokenSvc.resolveTierRouting(input.tierKey, input.versionPin);
    if (!view) {
      throw new TierNotPublishedError(`Tier ${input.tierKey}${input.versionPin ? ` ${input.versionPin}` : ''} has no published version. Publish a tier-version or choose BYO.`);
    }

    // 1. Allowlist ∩ candidates (empty allowlist = all eligible).
    const cfg = await this.orgConfig.getForOrg(input.orgId);
    const allowed = filterCandidates(view.candidates, cfg.providerAllowlist);

    // 2. Request-need gate per candidate (publish-time floor already holds — this is the dynamic gate).
    const resolved: ResolvedCandidateDTO[] = [];
    for (const cand of allowed) {
      const cap = await this.tokenSvc.resolveModelCapabilities(cand.provider, cand.modelSlug);
      if (input.needs.tools && !cap.supportsToolCalling) continue;
      if (input.needs.vision && !cap.supportsVision) continue;
      if (input.needs.structuredOutput && !cap.supportsStructuredOutput) continue;
      if (input.needs.estimatedPromptTokens > cap.maxContextTokens) continue;
      resolved.push({
        provider: cand.provider,
        modelSlug: cand.modelSlug,
        config: cand.config ?? {},
        capabilities: cap,
        credential: this.creds.resolveFor(cand.provider) as unknown as Record<string, unknown>,
      });
    }

    // 3. Empty set → hard-fail with a specific, actionable message.
    if (resolved.length === 0) {
      throw new TierCapabilityMissError(this.missMessage(input, view));
    }
    return { tierKey: view.tierKey, tierVersion: view.version, candidates: resolved };
  }

  private missMessage(input: ResolveTierInput, view: TierRoutingViewDTO): string {
    const needs: string[] = [];
    if (input.needs.tools) needs.push('tool calling');
    if (input.needs.vision) needs.push('vision');
    if (input.needs.structuredOutput) needs.push('structured output');
    const what = needs.length ? `it requires ${needs.join(' + ')}` : `no provider is available (check the org provider allowlist)`;
    return `${view.tierKey} ${view.version} can't serve this step — ${what}. Choose a capable tier or switch this step to BYO.`;
  }
}
