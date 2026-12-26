import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';

/**
 * Authenticated token-svc read routes that carry no per-org permission gate
 * (public credit rate cards and AI copilot status).
 */
@ApiTags('Token-svc — Public')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid Bearer access token.' })
@Controller('token-svc')
@UseGuards(AccessTokenGuard)
// Auth-only (any authenticated user); intentionally no permission requirement.
@NoPermissionCheck()
export class PublicTokenSvcController {
  constructor(protected readonly client: TokenSvcClientService) {}

  @Get('credit/rate-cards')
  @ApiOperation({ summary: 'List currently published token-to-credit rate cards' })
  @ApiOkResponse({ description: 'Envelope: { items: CreditRateCardDTO[], nextCursor }.' })
  async creditRateCards(): Promise<unknown> {
    return this.client.adminGet('/v1/credit/rate-cards');
  }

  @Get('ai/status')
  @ApiOperation({ summary: 'Read non-sensitive AI copilot status (enabled: false when unconfigured)' })
  @ApiOkResponse({ description: 'AiStatusDTO' })
  async aiStatus(): Promise<unknown> {
    return this.client.adminGet('/v1/ai/status');
  }
}
