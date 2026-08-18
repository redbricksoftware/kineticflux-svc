import { Body, Controller, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { OrgVaultService } from '../services/orgVault.service.js';
import { ResolveSecretsDTO } from '../dtos/resolveSecrets.dto.js';
import { Public } from '../../auth/decorators/public.decorator.js';

/**
 * Internal-only endpoint for runner → svc secret resolution.
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * K_derived must already be cached for the org (vault must be unlocked via
 * /verify-token before the run begins). If the cache is cold this endpoint
 * returns 503 so the runner can surface a "vault is locked" error to the user.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-vault-per-org-cryptographic-isolation-design.md §5.2
 */
@ApiTags('vault-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/runs')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class InternalResolveSecretsController {
  constructor(private readonly orgVaultService: OrgVaultService) {}

  @Post(':runId/resolve-secrets')
  @ApiOperation({
    summary: 'Resolve secret plaintext values for a run (runner only)',
    description:
      'Called by the runner just before executing a flow. Decrypts each SecretRef listed in secretRefIds ' +
      'using the cached K_derived for the org and returns a map of secretRefId → plaintext. ' +
      'The vault must be unlocked (K_derived warm in cache) or the call fails. ' +
      'req.runner is populated by on-prem runner identity middleware when it ships; ' +
      'for cloud runners req.runner.boundOrganizationId may be null.',
  })
  @ApiParam({ name: 'runId', type: String, format: 'uuid', description: 'Flow run id.' })
  async resolveSecrets(@Param('runId', ParseUUIDPipe) runId: string, @Body() dto: ResolveSecretsDTO, @Req() req: Request): Promise<{ secrets: Record<string, string> }> {
    const runner = (req as unknown as { runner?: { boundOrganizationId?: string | null } }).runner ?? {};
    return this.orgVaultService.resolveSecretsForRun(runId, dto.secretRefIds, runner);
  }
}
