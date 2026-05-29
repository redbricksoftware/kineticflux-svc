import { Controller, Get, Param } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { Public } from '../../auth/decorators/public.decorator.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';

/**
 * Returns the credential-field shape for a vendor so the in-canvas auth modal
 * can render the right inputs. Intentionally **un-authed** (no AccessTokenGuard,
 * no permission decorator): the response is build-time-stable shape metadata
 * with no secret values, and gating it would force the canvas to hold an
 * access token to discover what a connection requires — which the front-end
 * can already do once for the catalog. Per design doc 2026-05-17 §5.1.
 *
 * Mounted at /connectors/:vendor/credential-schema (non-org-scoped — same
 * vendor list applies to every org).
 */
@ApiTags('Connectors — Credential Schema')
@Controller('connectors')
// Intentionally un-authed (see class doc) — exempt from the global auth pipeline.
@Public()
export class CredentialSchemaController {
  constructor(private readonly registry: ConnectorRegistryService) {}

  @Get(':vendor/credential-schema')
  @ApiOperation({
    summary: 'Credential schema for a vendor',
    description: 'Returns the credential-field shape (key, displayName, type, required) for the given vendor. Used by the canvas auth modal to render the right inputs. No secret values exposed; no auth required.',
  })
  @ApiOkResponse({ type: Object })
  @ApiNotFoundResponse({ description: 'No credential schema registered for the given vendor.' })
  get(@Param('vendor') vendor: string): CredentialSchemaDTO {
    return this.registry.getSchema(vendor);
  }
}
