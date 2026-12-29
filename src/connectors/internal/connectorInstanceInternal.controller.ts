import { BadRequestException, Body, Controller, Get, Headers, HttpStatus, Param, ParseUUIDPipe, Post, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { SkipThrottle } from '@nestjs/throttler';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiExtraModels,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiProperty,
  ApiPropertyOptional,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  getSchemaPath,
} from '@nestjs/swagger';
import { isUUID } from 'class-validator';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';
import type { ResolvedConnectorCredentialsEnvelope, ResolvedS3Credentials, ResolvedSftpCredentials } from './credentials/envelope.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { AdpProxyService } from './adpProxy.service.js';
import { ADP_REACHED_HEADER, ADP_REFUSED_HEADER, AdpRefusedInterceptor } from './adpReached.js';
import { AdpProxyRequestDTO } from './adpProxy.request.dto.js';

class ResolvedS3CredentialsResponse implements ResolvedS3Credentials {
  @ApiProperty({ description: 'AWS access key id', example: 'AKIAIOSFODNN7EXAMPLE' })
  accessKeyId!: string;

  @ApiProperty({ description: 'AWS secret access key', example: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' })
  secretAccessKey!: string;

  @ApiProperty({ description: 'AWS region or S3-compatible region', example: 'us-east-1' })
  region!: string;

  @ApiProperty({ description: 'S3 bucket name', example: 'my-kineticflux-artifacts' })
  bucket!: string;

  @ApiPropertyOptional({
    description: 'Custom endpoint URL for Minio / Cloudflare R2 / etc. Absent for standard AWS S3.',
    example: 'https://minio.example.com',
    nullable: true,
  })
  endpoint?: string;
}

class ResolvedSftpCredentialsResponse implements ResolvedSftpCredentials {
  @ApiProperty({ description: 'SFTP host', example: 'sftp.partner.example.com' })
  host!: string;

  @ApiPropertyOptional({ description: 'TCP port. Default 22.', example: 22 })
  port?: number;

  @ApiProperty({ description: 'SFTP username', example: 'svc_kineticflux' })
  username!: string;

  @ApiProperty({
    description: 'Pinned SHA256 host-key fingerprint; null when host verification is disabled.',
    nullable: true,
    example: 'SHA256:abc...',
  })
  hostKeyFingerprint!: string | null;

  @ApiProperty({ description: 'Auth mode discriminator', enum: ['password', 'ssh_key', 'ssh_key_with_passphrase'] })
  authMode!: 'password' | 'ssh_key' | 'ssh_key_with_passphrase';

  @ApiPropertyOptional({ description: 'Password (only for authMode=password)' })
  password?: string;

  @ApiPropertyOptional({ description: 'PEM-encoded private key (ssh_key / ssh_key_with_passphrase)' })
  privateKey?: string;

  @ApiPropertyOptional({ description: 'Passphrase (ssh_key_with_passphrase only)' })
  passphrase?: string;
}

class ResolvedCredentialsEnvelopeResponse {
  @ApiProperty({
    description: 'Discriminator. Runner-side dispatcher branches on this to pick the cred parser.',
    enum: ['S3_ACCESS_KEY', 'SFTP', 'API_KEY'],
  })
  authType!: ResolvedConnectorCredentialsEnvelope['authType'];

  @ApiProperty({
    description:
      'Credential payload — shape depends on `authType`. For the generic `API_KEY` authType this is an ' +
      "arbitrary-keyed record of the vendor's schema-declared credential fields (SVC-BUG-319: schema-driven, " +
      'not a fixed `{ apiKey }`). The response is a plain object and is NOT class-validated, so an arbitrary ' +
      '`creds` shape is returned verbatim to the runner.',
    oneOf: [{ $ref: getSchemaPath(ResolvedS3CredentialsResponse) }, { $ref: getSchemaPath(ResolvedSftpCredentialsResponse) }, { type: 'object', additionalProperties: true }],
  })
  creds!: ResolvedS3Credentials | ResolvedSftpCredentials | Record<string, unknown>;

  @ApiPropertyOptional({ type: String, format: 'date-time', description: 'When `creds` stop working, for a token that can end before the runner would ask again.' })
  expiresAt?: string;
}

/**
 * Internal-only endpoint for runner → svc connector credential resolution.
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * The runner calls this once at run-start time for each connector
 * destination in the flow, then caches the result in a process-lifetime
 * Map. This keeps Vault reads to a minimum while ensuring credentials are
 * resolved fresh after a worker restart.
 *
 * Response shape is a tagged envelope `{ authType, creds }`; the runner
 * side dispatches on `authType` (`S3_ACCESS_KEY`, `SFTP`, ...). New
 * auth-types extend the union by adding a materialiser in the service.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 * See: meta/docs/superpowers/specs/2026-05-11-sftp-connector-design.md §3.7
 */
@ApiTags('connectors-internal')
@ApiBearerAuth()
@ApiExtraModels(ResolvedS3CredentialsResponse, ResolvedSftpCredentialsResponse)
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
// RES-SVC-12: internal-plane calls are exempt from the global browser-sized
// throttle. The shared secret + v2 HMAC + nonce-replay check IS the abuse
// control here, and the ThrottlerGuard's limit is sized for browsers — so a
// recovery storm of runner retries (exactly when svc most needs to accept
// them) could be 429'd by a budget that was never meant to apply to them.
@SkipThrottle()
@Controller('internal/connector-instances')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class ConnectorInstanceInternalController {
  constructor(
    private readonly service: ConnectorInstanceInternalService,
    private readonly adpProxy: AdpProxyService,
  ) {}

  // ── ADP mTLS egress proxy ────────────────────────────────────────────────────

  @Post(':id/adp-request')
  @UseInterceptors(AdpRefusedInterceptor)
  @ApiOperation({
    summary: 'Execute an ADP API request via the svc mTLS egress proxy (runner only)',
    description:
      'Performs the OAuth token mint (client_credentials + mTLS) and the resource call ' +
      "to the ADP host of the connection's region on behalf of the runner. cert/key/clientSecret never leave svc. " +
      'Returns the raw { statusCode, body } so the runner decides raise_on_status and pagination. ' +
      'Org is derived from X-KF-Run-Id (G2 IDOR binding — same as resolved-credentials). ' +
      'Ref: meta/todo_and_plans/_archive/2026-06-02-adp-mtls-egress-proxy.md',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'ConnectorInstance id (must be MTLS_OAUTH2 authType)' })
  @ApiHeader({
    name: 'X-KF-Run-Id',
    required: true,
    description: 'Id of the flow run the runner is executing. svc derives the owning org from it (G2 IDOR binding).',
  })
  @ApiBody({ type: AdpProxyRequestDTO, description: 'ADP request spec: method, path, optional query and body.' })
  @ApiOkResponse({
    description: 'Raw ADP response envelope. statusCode mirrors ADP HTTP status; body is the parsed JSON (or raw string for non-JSON responses).',
    schema: {
      type: 'object',
      required: ['statusCode', 'body'],
      properties: {
        statusCode: { type: 'integer', example: 200 },
        body: { description: 'Parsed ADP response body.' },
      },
    },
  })
  @ApiNotFoundResponse({ description: 'Run or ConnectorInstance not found (or wrong org).' })
  @ApiServiceUnavailableResponse({ description: `Try again; a write only with \`${ADP_REACHED_HEADER}: no\`, which says that ADP did not get it.` })
  @ApiBadRequestResponse({ description: 'X-KF-Run-Id missing/invalid, wrong authType, path/method rejected, or ADP returned an error. `' + ADP_REFUSED_HEADER + '` says which, if it is for a person to correct.' })
  @ApiResponse({ status: HttpStatus.FAILED_DEPENDENCY, description: 'A write went out to ADP and its outcome is unknown. Do not send it again.' })
  async adpRequest(@Param('id', ParseUUIDPipe) connectorInstanceId: string, @Headers('x-kf-run-id') runId: string | undefined, @Body() dto: AdpProxyRequestDTO, @Res({ passthrough: true }) res: Response): Promise<{ statusCode: number; body: unknown }> {
    // Require the run-id binding — same fail-closed pattern as resolveCredentials.
    if (!runId || !isUUID(runId)) {
      throw new BadRequestException('X-KF-Run-Id header is required and must be a UUID');
    }
    // It is `no` until here, see adpNotReachedMiddleware.
    const reached = (value: boolean): void => void res.setHeader(ADP_REACHED_HEADER, value ? 'maybe' : 'no');
    return this.adpProxy.executeForRun(connectorInstanceId, runId, dto, reached);
  }

  // ── Credential resolution (existing) ─────────────────────────────────────────

  @Get(':id/resolved-credentials')
  @ApiOperation({
    summary: 'Resolve credentials for a connector instance (runner only)',
    description:
      'Decrypts and returns a tagged credentials envelope `{ authType, creds }` for the given ' +
      'ConnectorInstance. Supports S3_ACCESS_KEY and SFTP auth-types; any other auth-type ' +
      'returns 400. Called by the runner at run-start; results are cached per connectorInstanceId ' +
      'for the worker-process lifetime. ' +
      'G2 IDOR fix: the caller MUST send the id of the run it is executing in the `X-KF-Run-Id` ' +
      'header. svc derives the organization from that run and scopes the credential lookup to it, ' +
      'so a connector instance belonging to another organization 404s instead of leaking creds.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'ConnectorInstance id' })
  @ApiHeader({ name: 'X-KF-Run-Id', required: true, description: 'Id of the flow run the runner is executing. svc resolves the owning org from it and scopes the lookup (G2 IDOR binding).' })
  @ApiOkResponse({
    type: ResolvedCredentialsEnvelopeResponse,
    description: 'Tagged credentials envelope. `authType` selects the `creds` shape.',
  })
  @ApiNotFoundResponse({ description: "Run not found, or ConnectorInstance not found in the run's org, or its SecretRef not found." })
  @ApiBadRequestResponse({ description: 'X-KF-Run-Id header missing/malformed, the authType is not supported, or the secret is malformed.' })
  async resolveCredentials(@Param('id', ParseUUIDPipe) connectorInstanceId: string, @Headers('x-kf-run-id') runId?: string): Promise<ResolvedConnectorCredentialsEnvelope> {
    // Require the run-id binding. Fail closed if it is missing or malformed so
    // an unscoped lookup can never happen (the lookup's org is derived from the
    // run, never supplied directly).
    if (!runId || !isUUID(runId)) {
      throw new BadRequestException('X-KF-Run-Id header is required and must be a UUID');
    }
    return this.service.resolveCredentialsEnvelopeForRun(connectorInstanceId, runId);
  }
}
