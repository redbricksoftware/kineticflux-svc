import { Body, Controller, Delete, Get, HttpCode, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiBody, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ConnectorOauthAppViewDTO, PermissionENUM, UpsertConnectorOauthAppDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { ConnectorOauthAppService } from '../services/connectorOauthApp.service.js';

/**
 * Platform-admin CRUD over the connector OAuth-app registrations — one row per
 * vendor per DEPLOYMENT, so these routes are `/admin/...` and carry no `:orgId`.
 *
 * Vendor-slug validation lives in the SERVICE (it owns the Vault-path character
 * set), so there is deliberately no `ParseXPipe` or extra `@Param` validator
 * here: one rule, one place. Likewise an empty PUT body is accepted — the
 * upsert has PATCH semantics, and "change nothing" is a legal no-op rather
 * than a client error.
 */
@ApiTags('Connector Apps — Platform')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks platform-scope CONNECTOR_APP_CONFIGURE.' })
@Controller('admin/connector-apps')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ConnectorOauthAppController {
  constructor(private readonly svc: ConnectorOauthAppService) {}

  @ApiOperation({
    summary: 'List every connector OAuth-app registration.',
    description:
      'Returns one redacted view per configured vendor (clientId, redirectUri, config, enabled, plus `hasClientSecret`/`hasSigningSecret` presence flags). The client secret and signing secret are NEVER echoed. Requires platform-scope CONNECTOR_APP_CONFIGURE.',
  })
  @ApiOkResponse({ type: [ConnectorOauthAppViewDTO], description: 'Redacted registrations, ordered by vendor slug.' })
  @Get()
  @RequirePermissions(PermissionENUM.CONNECTOR_APP_CONFIGURE)
  async list(): Promise<ConnectorOauthAppViewDTO[]> {
    return this.svc.listViews();
  }

  @ApiOperation({
    summary: "Create or update one vendor's OAuth-app registration.",
    description:
      'PATCH semantics: only the fields present in the body change, so a rotation may send `clientSecret` alone and the other credentials carry forward. Secrets are written to Vault and never stored on the row or echoed back. Returns the redacted view. Requires platform-scope CONNECTOR_APP_CONFIGURE. Emits `connector_app.updated`, which refreshes the process-local credential snapshot and writes a platform audit row recording the changed field NAMES.',
  })
  @ApiParam({ name: 'vendor', description: 'Vendor slug, lowercased. Must match `^[a-z0-9][a-z0-9_-]{0,63}$`.', example: 'zendesk', type: String })
  @ApiBody({ type: UpsertConnectorOauthAppDTO })
  @ApiOkResponse({ type: ConnectorOauthAppViewDTO, description: 'The updated registration (redacted).' })
  @ApiBadRequestResponse({ description: 'Malformed vendor slug, or a field failed validation (over-long secret, non-URL redirectUri, …).' })
  @Put(':vendor')
  @RequirePermissions(PermissionENUM.CONNECTOR_APP_CONFIGURE)
  async upsert(@CurrentUser() user: RequestUser, @Param('vendor') vendor: string, @Body() body: UpsertConnectorOauthAppDTO): Promise<ConnectorOauthAppViewDTO> {
    return this.svc.upsert(vendor, user.sub, body);
  }

  @ApiOperation({
    summary: "Delete one vendor's OAuth-app registration.",
    description:
      'Soft-deletes the row and PURGES every version of the vendor credential blob from Vault. Idempotent — an unknown vendor still returns 204 and still purges, so credentials orphaned by an earlier partial delete can be cleaned up. Requires platform-scope CONNECTOR_APP_CONFIGURE. Emits `connector_app.deleted`.',
  })
  @ApiParam({ name: 'vendor', description: 'Vendor slug, lowercased. Must match `^[a-z0-9][a-z0-9_-]{0,63}$`.', example: 'zendesk', type: String })
  @ApiNoContentResponse({ description: 'Registration deleted (or already absent).' })
  @ApiBadRequestResponse({ description: 'Malformed vendor slug.' })
  @Delete(':vendor')
  @HttpCode(204)
  @RequirePermissions(PermissionENUM.CONNECTOR_APP_CONFIGURE)
  async remove(@CurrentUser() user: RequestUser, @Param('vendor') vendor: string): Promise<void> {
    await this.svc.remove(vendor, user.sub);
  }
}
