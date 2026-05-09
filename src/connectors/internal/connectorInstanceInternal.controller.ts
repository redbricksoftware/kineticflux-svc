import { Controller, Get, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiBadRequestResponse,
} from '@nestjs/swagger';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';
import { ConnectorInstanceInternalService, type ResolvedS3Credentials } from './connectorInstanceInternal.service';

class ResolvedS3CredentialsResponse implements ResolvedS3Credentials {
  @ApiProperty({ description: 'AWS access key id', example: 'AKIAIOSFODNN7EXAMPLE' })
  accessKeyId: string;

  @ApiProperty({ description: 'AWS secret access key', example: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' })
  secretAccessKey: string;

  @ApiProperty({ description: 'AWS region or S3-compatible region', example: 'us-east-1' })
  region: string;

  @ApiProperty({ description: 'S3 bucket name', example: 'my-kineticflux-artifacts' })
  bucket: string;

  @ApiPropertyOptional({
    description: 'Custom endpoint URL for Minio / Cloudflare R2 / etc. Absent for standard AWS S3.',
    example: 'https://minio.example.com',
    nullable: true,
  })
  endpoint?: string;
}

/**
 * Internal-only endpoint for runner → svc connector credential resolution.
 *
 * Mounted at /internal/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * The runner calls this once at run-start time for each S3 destination in
 * the flow, then caches the result in a process-lifetime Map. This keeps
 * Vault reads to a minimum while ensuring credentials are resolved fresh
 * after a worker restart.
 *
 * Only S3 connector instances are served. Any other vendor returns 400 so
 * we never inadvertently expose non-S3 credentials via this path.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 */
@ApiTags('connectors-internal')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
@Controller('internal/connector-instances')
export class ConnectorInstanceInternalController {
  constructor(
    private readonly service: ConnectorInstanceInternalService,
  ) {}

  @Get(':id/resolved-credentials')
  @ApiOperation({
    summary: 'Resolve S3 credentials for a connector instance (runner only)',
    description:
      'Decrypts and returns the full S3 credential set (accessKeyId, secretAccessKey, region, bucket, ' +
      'optional endpoint) for the given ConnectorInstance. Only S3 instances are supported — ' +
      'any other vendor returns 400. Called by the runner at run-start; results are cached ' +
      'per connectorInstanceId for the worker-process lifetime.',
  })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'ConnectorInstance id' })
  @ApiOkResponse({
    type: ResolvedS3CredentialsResponse,
    description: 'Resolved S3 credential set including non-secret config fields.',
  })
  @ApiNotFoundResponse({ description: 'ConnectorInstance or its SecretRef not found.' })
  @ApiBadRequestResponse({ description: 'Vendor is not S3, or secret is malformed.' })
  async resolveCredentials(
    @Param('id', ParseUUIDPipe) connectorInstanceId: string,
  ): Promise<ResolvedS3CredentialsResponse> {
    return this.service.resolveS3Credentials(connectorInstanceId);
  }
}
