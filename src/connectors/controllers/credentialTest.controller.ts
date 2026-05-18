import { Body, Controller, HttpCode, HttpStatus, Logger, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBadRequestResponse, ApiForbiddenResponse, ApiMethodNotAllowedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CredentialTestRequestDTO, CredentialTestResponseDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { ConnectorRegistryService } from '../services/connectorRegistry.service';
import { PerUserVendorThrottlerGuard } from '../guards/perUserVendor.throttler.guard';

// Per-(user, vendor) throttle for the credential-test probe. Caps the
// brute-force surface against vendor token endpoints (an attacker who has
// CONNECTOR_MANAGE could otherwise lean on /credential-test as a credential-
// stuffing oracle). 5/min matches the existing preview-test cap; tighter
// values defer to the security review per design doc 2026-05-17 §9. The
// tracker is keyed by PerUserVendorThrottlerGuard.getTracker so co-tenants
// behind a shared egress IP can't grief each other and so different vendors
// don't share a budget (one stripe brute-force shouldn't lock out adp).
const CREDENTIAL_TEST_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

@ApiTags('Connectors — Credential Test')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks CONNECTOR_MANAGE on this organization.' })
@Controller('organizations/:orgId/connectors')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CredentialTestController {
  private readonly logger = new Logger(CredentialTestController.name);

  constructor(private readonly registry: ConnectorRegistryService) {}

  @Post(':vendor/credential-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @UseGuards(PerUserVendorThrottlerGuard)
  @Throttle(CREDENTIAL_TEST_THROTTLE)
  @ApiOperation({
    summary: 'Test connector credentials without persisting',
    description:
      'Forwards in-flight credential field values to the runner adapter for the named vendor and returns ' +
      '{status: VERIFIED|FAILED, durationMs, reason?}. The request body is shape-validated against the ' +
      "vendor's credential schema before the adapter is invoked (a malformed body 400s and never reaches " +
      'the adapter). The body is never logged or persisted. Rate-limited to 5 req/min per (user, vendor) ' +
      'pair to cap brute-force exposure against vendor token endpoints without coupling co-tenants behind ' +
      'a shared egress IP.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'vendor', type: String, description: 'Connector vendor slug (e.g. "adp").' })
  @ApiOkResponse({ type: CredentialTestResponseDTO })
  @ApiBadRequestResponse({ description: 'Body fields fail schema-driven shape validation (unknown key, missing required field, or wrong primitive type).' })
  @ApiMethodNotAllowedResponse({ description: 'Vendor does not support credential testing.' })
  async test(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('vendor') vendor: string, @Body() body: CredentialTestRequestDTO): Promise<CredentialTestResponseDTO> {
    // Forensic breadcrumb — org + vendor only. The body is NEVER logged
    // (every field is a candidate secret; even the field keys can leak
    // schema details for vendor enumeration). Tenant scoping is enforced
    // by AccessTokenGuard + PermissionsRESTGuard above; this line is for
    // correlating a rate-limit trip or a 400 to its org without parsing JWTs.
    this.logger.debug(`credential-test org=${orgId} vendor=${vendor}`);
    // Shape-validate FIRST so the adapter can assume a well-formed payload —
    // a malformed body 400s here without ever burning a vendor token endpoint
    // call. The validator throws BadRequestException (Nest serialises to 400)
    // for unknown keys, missing required fields, or wrong primitive types.
    // `async` is required so the synchronous throw becomes a rejected promise
    // (Nest's exception filter handles both forms, but the controller-spec
    // direct-call needs the Promise shape for `.rejects` assertions).
    this.registry.validateFieldsShape(vendor, body.fields);
    return this.registry.run(vendor, body.fields);
  }
}
