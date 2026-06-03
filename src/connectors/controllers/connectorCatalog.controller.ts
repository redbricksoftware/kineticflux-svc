import { Controller, DefaultValuePipe, Get, Param, ParseBoolPipe, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { Connector } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { ConnectorCatalogService } from '../services/connectorCatalog.service.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';

/**
 * Catalog endpoints are auth-required but carry no explicit @RequirePermissions.
 * The PermissionsRESTGuard denies unauthenticated requests, but catalog reads
 * are intentionally accessible to any authenticated user (same pattern as /roles).
 *
 * To allow this, we guard only with AccessTokenGuard here and do NOT apply
 * PermissionsRESTGuard (which would block routes with no @RequirePermissions).
 */
@ApiTags('Connectors — Catalog')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@Controller('connectors')
@UseGuards(AccessTokenGuard)
// Auth-only (any authenticated user); intentionally no permission requirement.
@NoPermissionCheck()
export class ConnectorCatalogController {
  constructor(private readonly catalogService: ConnectorCatalogService) {}

  @Get()
  @ApiOperation({
    summary: 'List catalog connectors',
    description: 'Returns all connectors in the global catalog. By default, DEPRECATED entries are filtered out; pass includeDeprecated=true to include them. Auth required but no per-org permission — any authenticated user may browse the catalog.',
  })
  @ApiQuery({
    name: 'includeDeprecated',
    required: false,
    type: Boolean,
    description: 'When true, include connectors with status = DEPRECATED. Parsed by ParseBoolPipe (accepts "true"/"false"); defaults to false when omitted.',
    example: false,
  })
  @ApiOkResponse({ type: [Connector], description: 'Catalog connectors visible to the caller.' })
  // W16: ParseBoolPipe + DefaultValuePipe(false) replaces the hand-rolled
  // `=== 'true' || === '1'` string check, giving a typed `boolean` param and a
  // 400 on a malformed value instead of silently coercing to false.
  async list(@Query('includeDeprecated', new DefaultValuePipe(false), ParseBoolPipe) includeDeprecated: boolean) {
    return this.catalogService.list(includeDeprecated);
  }

  @Get(':connectorId')
  @ApiOperation({
    summary: 'Fetch a single catalog connector',
    description: 'Returns one catalog Connector by id. 404 when no row matches. Auth required but no per-org permission.',
  })
  @ApiParam({ name: 'connectorId', type: String, format: 'uuid', description: 'Catalog connector id.' })
  @ApiOkResponse({ type: Connector, description: 'The requested catalog connector.' })
  @ApiNotFoundResponse({ description: 'No catalog connector with that id.' })
  async findOne(@Param('connectorId', ParseUUIDPipe) connectorId: string) {
    return this.catalogService.findOne(connectorId);
  }
}
