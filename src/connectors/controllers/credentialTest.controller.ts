import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiMethodNotAllowedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  CredentialTestRequestDTO,
  CredentialTestResponseDTO,
  PermissionENUM,
} from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ConnectorRegistryService } from '../services/connectorRegistry.service';

// Per-IP throttle for the credential-test probe. Caps the brute-force surface
// against vendor token endpoints (an attacker who has CONNECTOR_MANAGE could
// otherwise lean on /credential-test as a credential-stuffing oracle). 5/min
// matches the existing preview-test cap; tighter values defer to the security
// review per design doc 2026-05-17 §9.
const CREDENTIAL_TEST_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Credential Test')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks CONNECTOR_MANAGE on this organization.' })
@Controller('organizations/:orgId/connectors')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CredentialTestController {
  constructor(private readonly registry: ConnectorRegistryService) {}

  @Post(':vendor/credential-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @Throttle(CREDENTIAL_TEST_THROTTLE)
  @ApiOperation({
    summary: 'Test connector credentials without persisting',
    description:
      'Forwards in-flight credential field values to the runner adapter for the named vendor and returns ' +
      '{status: VERIFIED|FAILED, durationMs, reason?}. The request body is never logged or persisted. ' +
      'Rate-limited to 5 req/min/IP to cap brute-force exposure against vendor token endpoints.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'vendor', type: String, description: 'Connector vendor slug (e.g. "adp").' })
  @ApiOkResponse({ type: CredentialTestResponseDTO })
  @ApiMethodNotAllowedResponse({ description: 'Vendor does not support credential testing.' })
  test(
    @Param('orgId', ParseUUIDPipe) _orgId: string,
    @Param('vendor') vendor: string,
    @Body() body: CredentialTestRequestDTO,
  ): Promise<CredentialTestResponseDTO> {
    return this.registry.run(vendor, body.fields);
  }
}
