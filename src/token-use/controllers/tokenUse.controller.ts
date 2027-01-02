import { BadRequestException, Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBadRequestResponse, ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse, ApiUnprocessableEntityResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';
import { TokenUseDTO, TokenUseQueryDTO } from '../dto/tokenUse.dto.js';
import { TokenUseService } from '../services/tokenUse.service.js';

const MAX_DAYS = 366;

@ApiTags('Token use')
@ApiBearerAuth()
@Controller('organizations/:orgId/token-use')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class TokenUseController {
  constructor(
    private readonly service: TokenUseService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  @RequirePermissions(PermissionENUM.BILLING_MANAGE)
  @ApiOperation({
    summary: 'Tokens of language models used by the organization, by day and model',
    description: 'Counted by svc itself, also without token-svc. Names no person and no flow. Requires BILLING_MANAGE, which owners and admins have.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOkResponse({ type: TokenUseDTO })
  @ApiBadRequestResponse({ description: 'A day is missing or not valid, the first is after the last, or there are more than 366.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks BILLING_MANAGE in this org.' })
  @ApiUnprocessableEntityResponse({ description: 'Too many rows for one answer (TOKEN_USE_TOO_MUCH): choose a shorter period.' })
  async read(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() { from, to }: TokenUseQueryDTO): Promise<TokenUseDTO> {
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days < 1) throw new BadRequestException('from must not be after to');
    if (days > MAX_DAYS) throw new BadRequestException(`at most ${MAX_DAYS} days at once`);
    const hasTokenSvc = isTokenSvcEnabled() && Boolean(this.config.get<string>('TOKEN_SVC_BASE_URL') && this.config.get<string>('TOKEN_SVC_ADMIN_KEY'));
    return { from, to, ...(await this.service.read(orgId, from, to)), hasTokenSvc };
  }
}
