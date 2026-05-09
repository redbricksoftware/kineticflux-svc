import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { ConnectorCatalogService } from '../services/connectorCatalog.service';

/**
 * Catalog endpoints are auth-required but carry no explicit @RequirePermissions.
 * The PermissionsRESTGuard denies unauthenticated requests, but catalog reads
 * are intentionally accessible to any authenticated user (same pattern as /roles).
 *
 * To allow this, we guard only with AccessTokenGuard here and do NOT apply
 * PermissionsRESTGuard (which would block routes with no @RequirePermissions).
 */
@ApiTags('Connectors — Catalog')
@Controller('connectors')
@UseGuards(AccessTokenGuard)
export class ConnectorCatalogController {
  constructor(private readonly catalogService: ConnectorCatalogService) {}

  @Get()
  @ApiQuery({ name: 'includeDeprecated', required: false, type: Boolean })
  async list(@Query('includeDeprecated') includeDeprecated?: string) {
    const withDeprecated = includeDeprecated === 'true' || includeDeprecated === '1';
    return this.catalogService.list(withDeprecated);
  }

  @Get(':connectorId')
  async findOne(@Param('connectorId', ParseUUIDPipe) connectorId: string) {
    return this.catalogService.findOne(connectorId);
  }
}
