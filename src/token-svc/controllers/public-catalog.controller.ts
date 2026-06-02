import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { PublicLlmDTO, PublicModelDTO } from '../dto/index.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';

/**
 * Public catalog proxy routes — any authenticated user. No @RequirePermissions
 * since browsing the catalog has no per-org permission. Routes added by Plan 3 batch C.
 */
@ApiTags('Token-svc — Catalog (public)')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@Controller('token-svc/catalog')
@UseGuards(AccessTokenGuard)
// Auth-only (any authenticated user); intentionally no permission requirement.
@NoPermissionCheck()
export class PublicCatalogController {
  constructor(protected readonly client: TokenSvcClientService) {}

  @Get('llms')
  @ApiOperation({ summary: 'List LLMs in the public catalog' })
  @ApiOkResponse({ description: 'Envelope: { items: PublicLlmDTO[], nextCursor: null }.' })
  async llms(): Promise<{ items: PublicLlmDTO[]; nextCursor: null }> {
    const items = await this.client.adminGet<PublicLlmDTO[]>('/v1/catalog/llms');
    return { items, nextCursor: null };
  }

  @Get('models')
  @ApiOperation({ summary: 'List models in the public catalog (filterable by llm slug)' })
  @ApiQuery({ name: 'llm', required: false, type: String })
  @ApiOkResponse({ description: 'Envelope: { items: PublicModelDTO[], nextCursor: null }.' })
  async models(@Query('llm') llm?: string): Promise<{ items: PublicModelDTO[]; nextCursor: null }> {
    const items = await this.client.adminGet<PublicModelDTO[]>('/v1/catalog/models', { llm });
    return { items, nextCursor: null };
  }
}
