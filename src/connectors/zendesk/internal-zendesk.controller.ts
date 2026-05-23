import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';
import { ZendeskInstallationsService } from './zendesk-installations.service';

class RefreshZendeskInstallationDTO {
  @IsUUID()
  installationId!: string;
}

/**
 * Internal-only endpoints for runner → svc Zendesk connector operations.
 *
 * Mounted at /internal/connectors/zendesk/... (NOT under /organizations/:orgId/).
 * Auth: InternalRunnerGuard (bearer token from SVC_INTERNAL_TOKEN env var).
 *
 * S8 will extend this controller with a /resolve endpoint for installation lookup.
 */
@ApiTags('connectors-zendesk-internal')
@ApiBearerAuth()
@ApiResponse({ status: 401, description: 'Invalid or missing SVC_INTERNAL_TOKEN bearer.' })
@UseGuards(InternalRunnerGuard)
@Controller('internal/connectors/zendesk')
export class InternalZendeskController {
  constructor(private readonly installations: ZendeskInstallationsService) {}

  @ApiOperation({ summary: 'Refresh Zendesk OAuth access token (runner only)' })
  @ApiResponse({ status: 201, description: 'Returns a fresh access token.' })
  @ApiResponse({ status: 404, description: 'Installation not found.' })
  @Post('refresh')
  async refresh(@Body() body: RefreshZendeskInstallationDTO): Promise<{ accessToken: string }> {
    return this.installations.refresh(body.installationId);
  }
}
