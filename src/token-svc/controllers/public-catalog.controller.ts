import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { TokenSvcClientService } from '../services/token-svc-client.service';
import { PublicLlmDTO, PublicModelDTO } from '../dto';

/**
 * Public catalog proxy routes — any authenticated user. No @RequirePermissions
 * since browsing the catalog has no per-org permission. Routes added by Plan 3 batch C.
 */
@ApiTags('Token-svc — Catalog (public)')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@Controller('token-svc/catalog')
@UseGuards(AccessTokenGuard)
export class PublicCatalogController {
  constructor(protected readonly client: TokenSvcClientService) {}

  @Get('llms')
  @ApiOperation({ summary: 'List LLMs in the public catalog' })
  @ApiOkResponse({ type: [PublicLlmDTO] })
  async llms(): Promise<PublicLlmDTO[]> {
    return this.client.adminGet<PublicLlmDTO[]>('/v1/catalog/llms');
  }

  @Get('models')
  @ApiOperation({ summary: 'List models in the public catalog (filterable by llm slug)' })
  @ApiQuery({ name: 'llm', required: false, type: String })
  @ApiOkResponse({ type: [PublicModelDTO] })
  async models(@Query('llm') llm?: string): Promise<PublicModelDTO[]> {
    return this.client.adminGet<PublicModelDTO[]>('/v1/catalog/models', { llm });
  }
}
