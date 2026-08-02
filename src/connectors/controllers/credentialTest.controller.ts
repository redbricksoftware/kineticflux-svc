import { Body, Controller, HttpCode, HttpStatus, Logger, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiBadRequestResponse, ApiForbiddenResponse, ApiMethodNotAllowedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { CredentialTestRequestDTO, CredentialTestResponseDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import { CRED_TEST_DEFAULT_LIMIT, CRED_TEST_DEFAULT_TTL_MS, CRED_TEST_THROTTLER_NAME, PerUserVendorThrottlerGuard } from '../guards/perUserVendor.throttler.guard.js';

// Per-(user, vendor) throttle for the credential-test probe. Caps the
// brute-force surface against vendor token endpoints (an attacker who has
// CONNECTOR_MANAGE could otherwise lean on /credential-test as a credential-
// stuffing oracle). 5/min matches the existing preview-test cap; tighter
// values defer to the security review per design doc 2026-05-17 §9. The
// tracker is keyed by PerUserVendorThrottlerGuard.getTracker so co-tenants
// behind a shared egress IP can't grief each other and so different vendors
// don't share a budget (one stripe brute-force shouldn't lock out adp).
//
// SVC-BUG-320: keyed by CRED_TEST_THROTTLER_NAME ('cred-test'), NOT 'default'.
// PerUserVendorThrottlerGuard owns that name exclusively (see its
// `onModuleInit` doc) — the app-wide, IP-keyed, pre-auth global ThrottlerGuard
// never processes it, so this override can never leak into that guard's
// enforcement the way overriding 'default' used to.
const CREDENTIAL_TEST_THROTTLE = { [CRED_TEST_THROTTLER_NAME]: { ttl: CRED_TEST_DEFAULT_TTL_MS, limit: CRED_TEST_DEFAULT_LIMIT } } as const;

@ApiTags('Connectors — Credential Test')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks CONNECTOR_MANAGE on this organization.' })
@Controller('organizations/:orgId/connectors')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CredentialTestController {
  private readonly logger = new Logger(CredentialTestController.name);

  constructor(
    private readonly registry: ConnectorRegistryService,
    private readonly ssrfGuard: CredentialSsrfGuardService,
  ) {}

  @Post(':vendor/credential-test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.CONNECTOR_MANAGE)
  @UseGuards(PerUserVendorThrottlerGuard)
  @Throttle(CREDENTIAL_TEST_THROTTLE)
  // SVC-BUG-320: skip the global, IP-keyed, pre-auth 'default' ThrottlerGuard
  // for this route — PerUserVendorThrottlerGuard's 'cred-test'-named budget
  // (above) is the sole rate limit here, by design. Without this, the global
  // guard's generic 300/min-per-IP budget still applies (harmless — it's
  // wide open and shared with every other route), but the point of this
  // guard is that the CO-TENANT-SAFE per-(user,vendor) limit fully replaces
  // IP-based limiting on this specific route rather than layering under it.
  @SkipThrottle()
  @ApiOperation({
    summary: 'Test connector credentials without persisting',
    description:
      'Forwards in-flight credential field values to the runner adapter for the named vendor and returns ' +
      '{status: VERIFIED|FAILED, durationMs, reason?}. The request body is shape-validated against the ' +
      "vendor's credential schema before the adapter is invoked (a malformed body 400s and never reaches " +
      'the adapter). For vendors with a user-supplied URL/host field, the same DNS-resolving SSRF guard the ' +
      'create/save path enforces runs first — a private/loopback/link-local/metadata target 400s and never ' +
      'reaches the adapter (no blind-SSRF probe). The body is never logged or persisted. Rate-limited to 5 ' +
      'req/min per (user, vendor) pair to cap brute-force exposure against vendor token endpoints without ' +
      'coupling co-tenants behind a shared egress IP.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id.' })
  @ApiParam({ name: 'vendor', type: String, description: 'Connector vendor slug (e.g. "adp").' })
  @ApiOkResponse({ type: CredentialTestResponseDTO })
  @ApiBadRequestResponse({ description: 'Body fields fail schema-driven shape validation (unknown key, missing required field, or wrong primitive type), or a URL/host field resolves to a blocked (private/loopback/link-local/metadata) address.' })
  @ApiMethodNotAllowedResponse({ description: 'Vendor does not support credential testing.' })
  async test(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('vendor') vendor: string, @Body() body: CredentialTestRequestDTO): Promise<CredentialTestResponseDTO> {
    // Forensic breadcrumb — org + vendor only. The body is NEVER logged
    // (every field is a candidate secret; even the field keys can leak
    // schema details for vendor enumeration). Tenant scoping is enforced
    // by AccessTokenGuard + PermissionsRESTGuard above; this line is for
    // correlating a rate-limit trip or a 400 to its org without parsing JWTs.
    // Pass vendor as a structured pino field (NOT string-interpolated into the
    // message). Interpolating raw @Param('vendor') into the message string lets
    // an attacker embed newlines/control chars to forge log lines in
    // line-oriented sinks. The value is data, not narrative (svc-11-F3).
    this.logger.debug('credential-test', { orgId, vendor });
    // SSRF guard BEFORE dispatching to the adapter. The runner test adapter
    // opens a socket / HTTP request to the URL/host fields in `body.fields`, so
    // without this an attacker with CONNECTOR_MANAGE could use credential-test
    // as a blind SSRF probe against internal hosts (the create/save path guards
    // these same fields; the test path must too). Routes through the SAME single
    // schema-driven dispatcher as the persistence paths — no per-vendor ladder —
    // and no-ops for vendors with no URL/host field. (Task 1.1 PATTERN-SSRF)
    await this.ssrfGuard.enforceCredentialFieldsSsrfGuard(vendor, body.fields);
    // `validateAndRun` shape-validates FIRST so the adapter can assume a
    // well-formed payload — a malformed body 400s here without ever burning a
    // vendor token endpoint call. The shape gate throws BadRequestException
    // (Nest serialises to 400) for unknown keys, missing required fields, or
    // wrong primitive types. `async` is required so the synchronous throw
    // becomes a rejected promise (Nest's exception filter handles both forms,
    // but the controller-spec direct-call needs the Promise shape for
    // `.rejects` assertions).
    return this.registry.validateAndRun(vendor, body.fields);
  }
}
