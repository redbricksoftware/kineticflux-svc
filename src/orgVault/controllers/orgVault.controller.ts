import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiAcceptedResponse, ApiBearerAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiHeader, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { WorksWithoutRedis } from '../../shared/guards/rateLimit.guard.js';
import { OrgVaultService } from '../services/orgVault.service.js';
import { VaultOperationService } from '../services/vaultOperation.service.js';
import { InitOrgVaultDTO } from '../dtos/initOrgVault.dto.js';
import { RotateOrgVaultDTO } from '../dtos/rotateOrgVault.dto.js';
import { RotatePreviewDTO } from '../dtos/rotatePreview.dto.js';
import { CancelRotationDTO } from '../dtos/cancelRotation.dto.js';
import { RotateCommitDTO } from '../dtos/rotateCommit.dto.js';
import { ResumeRotateOrgVaultDTO } from '../dtos/resumeRotation.dto.js';
import { VerifyOrgTokenDTO } from '../dtos/verifyOrgToken.dto.js';
import { RecoverOrgVaultDTO } from '../dtos/recoverOrgVault.dto.js';
import { MigrateOrgVaultDTO } from '../dtos/migrateOrgVault.dto.js';
import { AddRecoverySharesDTO } from '../dtos/addRecoveryShares.dto.js';

// Tight per-IP throttle for EVERY canary-verify unlock oracle (audit: T_org
// brute-force). 3 requests / minute / IP. P0.2: this is applied not just to
// verify-token but to every route that derives K_derived from a user-supplied
// token and verifies it against the canary (rotate, rotate/preview,
// rotate/commit, resume-rotation, recovery-shares) — each is an equivalent
// token-guessing oracle.
//
// SVC-SEC-013 (accepted-risk decision, LAUNCH-CHECKLIST-ACCEPTED-RISKS.md
// "Vault brute-force lockout is per-pod"): the per-org consecutive-failure lockout
// (VaultUnlockAttemptTrackerService) is DELIBERATELY per-pod in-memory — K_derived
// itself is per-pod and never in Redis, and adding a Redis unlock-counter would
// introduce the first vault-security-relevant Redis dependency. The REAL cross-pod
// bound is therefore this route @Throttle. It was tightened 5→3 req/min/IP (each
// route keeps its own counter, so a legit preview+commit+verify admin flow — 1 call
// per route — is unaffected) to shrink the per-IP online-dictionary budget. NOTE:
// this is per-IP; the deployment MUST front svc with an LB/WAF per-source cap so a
// distributed attacker cannot fan the guess budget out across many source IPs.
const VERIFY_TOKEN_THROTTLE = { default: { ttl: 60_000, limit: 3 } } as const;

@ApiTags('OrgVault')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks the required permission for this organization.' })
@Controller('organizations/:orgId/vault')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class OrgVaultController {
  constructor(
    private readonly orgVaultService: OrgVaultService,
    private readonly operations: VaultOperationService,
  ) {}

  @Post('initialize')
  @HttpCode(201)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Initialize org vault',
    description:
      'Creates the per-org Transit key in Vault, derives K_derived from a generated T_org, ' +
      'encrypts the canary, and optionally splits T_org into Shamir recovery shares. ' +
      'If the vault exists already, returns 409. If the answer was lost, send the same request with the same Idempotency-Key: ' +
      'the same person gets the same token again, and recovery shares that work, for ten minutes and until the token has been used once. Requires MANAGE_ORG_VAULT.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'A new random key of at least 32 bytes, base64url (43 to 128 characters). It gives access to the token: keep it like one.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiCreatedResponse({ description: 'Vault initialized. generatedToken is its token: nobody can choose one.' })
  async initialize(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: InitOrgVaultDTO, @CurrentUser() user: RequestUser, @Headers('idempotency-key') retryKey?: string) {
    if (retryKey !== undefined && !/^[\w-]{43,128}$/.test(retryKey)) throw new BadRequestException('Idempotency-Key must be 43 to 128 characters of base64url: a random key of at least 32 bytes');
    return this.orgVaultService.initialize(orgId, dto, user.sub, retryKey);
  }

  @Post('rotate')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Rotate org vault token (legacy single-call)',
    description:
      'DEPRECATED — prefer POST /rotate/preview + POST /rotate/commit (bug #34 + #36). ' +
      'Changes the key in one go. If it is interrupted, or its answer is lost, repeat it with the same currentToken: ' +
      'it completes the same change and returns the same new token, for ten minutes and until that has been used once. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'Rotation completed. generatedToken is the new token: nobody can choose one.' })
  async rotate(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: RotateOrgVaultDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.rotate(orgId, dto, user.sub);
  }

  @Post('rotate/preview')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Preview a Rotate (phase 1 of the two-phase Rotate)',
    description:
      'Generates the new org token, re-splits the recovery shares from K_derived_new (preserving the existing ' +
      'totalShares + threshold + holderHints), and persists pendingKekVersion / pendingCanaryCiphertext on the ' +
      'org-vault row. NO rewrap, NO finalize, and the recovery_shares metadata stays untouched until the matching ' +
      '/rotate/commit succeeds. POST /rotate/cancel gives the change up. If some secrets are already encrypted with the ' +
      'new token of a failed commit, that token is returned again. Returns the new token AND every new share — both must be saved before commit. ' +
      'Closes bug #34 + #36. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'Pending rotation persisted. newToken + newShares returned once.' })
  async rotatePreview(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: RotatePreviewDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.rotatePreview(orgId, dto, user.sub);
  }

  @Post('rotate/commit')
  @HttpCode(202)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Commit a Rotate (phase 2 of the two-phase Rotate)',
    description:
      'Verifies the user holds BOTH the currentToken and the newToken returned by /rotate/preview, then spawns ' +
      'an async rewrap task and returns 202 Accepted with an operationId. The rewrap loop, finalization (bumps ' +
      'kekVersion, promotes the pending canary, sets Transit min_decryption_version), and recovery_shares metadata ' +
      'replacement run asynchronously. Subscribe to the vault SSE stream (/vault/events) to track progress via ' +
      'rotation.started, rotation.progress, and rotation.completed (or rotation.failed) events keyed by operationId. ' +
      'If rewrap fails the user can re-call commit or /resume-rotation since they hold the token. ' +
      'Closes bug #34 + #36. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiAcceptedResponse({ description: '202 Accepted — { operationId }. Subscribe to vault SSE stream for progress.' })
  async rotateCommit(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: RotateCommitDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.rotateCommit(orgId, dto, user.sub);
  }

  @Post('rotate/cancel')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Give up a previewed Rotate',
    description:
      'Forgets the new token of a /rotate/preview that was not committed. The current token and recovery shares stay valid. ' +
      '409 when some secrets are already encrypted with the new token: then the rotation can only be completed. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'No rotation is in progress any more.' })
  async cancelRotation(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: CancelRotationDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.cancelRotation(orgId, dto, user.sub);
  }

  @Post('resume-rotation')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Resume an in-progress vault rotation',
    description:
      'Completes a rotation or recovery that was interrupted. Send currentToken, newToken or both: either proves enough, because ' +
      'the change recorded the other. If this call has completed it and its answer was lost, the same request with currentToken gets the new token again, for ten minutes and until somebody uses it. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'Rotation resumed.' })
  async resumeRotation(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: ResumeRotateOrgVaultDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.resumeRotation(orgId, dto, user.sub);
  }

  @Post('verify-token')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Verify org token and warm K_derived cache',
    description:
      'Checks that the supplied T_org decrypts the stored canary. If valid, caches K_derived in-process for the ' +
      'lifetime of this pod. Returns { valid: boolean } on a normal attempt — never a 4xx on a single wrong token. ' +
      'Brute-force protected: throttled to 3/min/IP, and after repeated consecutive failures the organization is ' +
      'temporarily locked out and further attempts return 429 until the window elapses. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: '{ valid: boolean }' })
  @ApiTooManyRequestsResponse({ description: 'Per-IP throttle exceeded, or the org is locked out after repeated failed attempts (VAULT_VERIFY_LOCKED_OUT).' })
  async verifyToken(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: VerifyOrgTokenDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.verifyToken(orgId, dto, user.sub);
  }

  @Get('status')
  @RequirePermissions(PermissionENUM.VIEW_ORG_VAULT_STATUS)
  @ApiOperation({
    summary: 'Get org vault status',
    description: 'Returns current vault lifecycle status (UNINITIALIZED / ACTIVE / LOCKED), KEK version, and whether a ' + 'rotation is in progress. No secrets are returned. Requires VIEW_ORG_VAULT_STATUS.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'Vault status summary.' })
  async getStatus(@Param('orgId', ParseUUIDPipe) orgId: string) {
    return this.orgVaultService.getStatus(orgId);
  }

  @Get('operations/latest')
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'How the last background operation on the vault has ended',
    description: 'The same as /vault/operations/:operationId, for a client that does not have the id. `operation` is null when there was none. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: '{ operation }' })
  async latestOperation(@Param('orgId', ParseUUIDPipe) orgId: string) {
    return { operation: await this.operations.latest(orgId) };
  }

  @Get('operations/:operationId')
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'How a background operation on the vault has ended',
    description:
      'For the operationId of /vault/rotate/commit or /vault/migrate, also when its events were missed or the server was restarted. status: running; succeeded; failed, with a code and text in `error`; ' +
      'or given_up, when the server that worked on it has stopped: read /vault/status and resume. done, failed and total count secrets and are final when it has ended. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'operationId', type: String, format: 'uuid' })
  @ApiOkResponse({ description: '{ operationId, kind, status, startedAt, endedAt, done, failed, total, error }' })
  @ApiNotFoundResponse({ description: 'This organization has no such operation.' })
  async getOperation(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('operationId', ParseUUIDPipe) operationId: string) {
    return this.operations.get(orgId, operationId);
  }

  @Post('destroy-old-data')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Destroy now what vault changes have replaced',
    description:
      'Replaced and deleted secret values, unencrypted ones from before a migration, and old KEK versions are kept for a set time (VAULT_OLD_DATA_KEEP_MS, 7 days by default), ' +
      'so that a backup of the database can be used. Call this after a rotation that was made because the token has leaked, or when no unencrypted value may be left. ' +
      'Afterwards secrets cannot be read with any older backup of the database; with the built-in secret store (SECRET_STORE=builtin), which is part of that backup, only after its master key was changed and the old one destroyed too. Returns what is left, as in /status: not zero when Vault fails or there is a lot; svc then goes on by itself. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: '{ values, plaintextValues, oldKeyUsable, destroyedBy }' })
  async destroyOldData(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.destroyOldData(orgId, user.sub);
  }

  @Post('lock')
  @WorksWithoutRedis()
  @HttpCode(200)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Lock the org vault',
    description:
      'Secrets cannot be read on any server until /verify-token or a recovery unlocks the vault, and flows that use secrets cannot start. ' +
      'A run in progress may use secrets until it ends, but only if auto-unseal is on. With auto-unseal off it fails at its next encrypted secret. Works while Redis is down. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: "{ status: 'LOCKED' }" })
  async lock(@Param('orgId', ParseUUIDPipe) orgId: string, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.lock(orgId, user.sub);
  }

  @Post('recovery-shares')
  @HttpCode(200)
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Replace recovery shares',
    description: 'Proves possession of T_org, Shamir-splits K_derived into a new m-of-n share set, ' + 'and atomically replaces the old share metadata. Shares are returned once and never ' + 'stored server-side. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'New recovery shares. Delivered once — never persisted.' })
  async addRecoveryShares(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: AddRecoverySharesDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.addRecoveryShares(orgId, dto, user.sub);
  }

  @Post('recover')
  @HttpCode(200)
  // SECURITY (svc-21-F1): recover reconstructs K_derived from Shamir shares and
  // verifies the canary — an equivalent oracle to verify-token. Apply the same
  // per-IP throttle AND the per-org consecutive-failure lockout that all other
  // K_derived-deriving routes carry. The lockout enforcement is wired inside
  // OrgVaultService.recover (matching verifyToken / rotate / addRecoveryShares).
  @Throttle(VERIFY_TOKEN_THROTTLE)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Recover org vault via Shamir shares',
    description:
      'Reassembles the key from the provided shares and changes it to a new token. If it is interrupted, or its answer is lost, repeat it ' +
      'with the same shares: it completes the same change and returns the same new token, for ten minutes and until that has been used once. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiOkResponse({ description: 'Recovery successful. generatedToken is the new token: nobody can choose one.' })
  @ApiTooManyRequestsResponse({ description: 'Per-IP throttle exceeded, or the org is locked out after repeated failed attempts (VAULT_VERIFY_LOCKED_OUT).' })
  async recover(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() dto: RecoverOrgVaultDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.recover(orgId, dto, user.sub);
  }

  @Post('migrate')
  @HttpCode(202)
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiOperation({
    summary: 'Trigger vault migration for the org',
    description:
      'Validates that the vault is ACTIVE and K_derived is cached, then spawns an async migration task that ' +
      're-encrypts all PHASE1 SecretRefs under the org-scoped KEK. Returns 202 Accepted with an operationId ' +
      'immediately. Subscribe to the vault SSE stream (/vault/events) to track progress via ' +
      'migration.started, migration.progress, and migration.completed (or migration.failed) events keyed by ' +
      'operationId. Idempotent — safe to call multiple times. Requires MANAGE_ORG_VAULT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiAcceptedResponse({ description: '202 Accepted — { operationId }. Subscribe to vault SSE stream for progress.' })
  async migrate(@Param('orgId', ParseUUIDPipe) orgId: string, @Body() _dto: MigrateOrgVaultDTO, @CurrentUser() user: RequestUser) {
    return this.orgVaultService.migrate(orgId, user.sub);
  }
}
