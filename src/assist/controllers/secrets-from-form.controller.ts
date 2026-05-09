import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { PermissionENUM, SecretFromFormDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { SecretFromFormService } from '../services/secret-from-form.service';
import { ApiProperty } from '@nestjs/swagger';

/**
 * Response body for the secrets-from-form endpoint.
 *
 * The plaintext secret is encrypted and stored as a SecretRef; only the
 * variableName the LLM should reference is returned.
 */
class SecretFromFormResponseDTO {
  @ApiProperty({
    description: 'Token the LLM uses to reference the freshly-stored secret. Substituted at run time when the form submission is replayed.',
    example: 'secret_apiKey_a1b2c3',
    type: String,
  })
  variableName!: string;
}

/**
 * Frontend-direct secret intake for Assist inline forms. The browser POSTs
 * the plaintext to this route; the value is encrypted at rest (Vault) and
 * only a `variableName` is returned for the LLM to reference. The plaintext
 * is NEVER sent to the LLM and is redacted from request logs.
 */
@ApiTags('Assist Secrets')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated but lacks FLOW_EDIT in this org.' })
@ApiNotFoundResponse({ description: 'Organization, flow, or referenced form-prompt message not found.' })
@Controller('organizations/:orgId/flows/:flowId/assist/secrets')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class SecretsFromFormController {
  constructor(private readonly svc: SecretFromFormService) {}

  @Post('from-form')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary: 'Encrypt and store an Assist inline-form secret.',
    description:
      'Frontend-direct intake of a plaintext secret captured by an Assist inline form. The plaintext is encrypted at rest via Vault and a stable `variableName` is returned. The plaintext value is NEVER sent to the LLM and is redacted from request logs. Requires FLOW_EDIT in the route org. Org-scoped by `orgId`.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Organization id.' })
  @ApiParam({ name: 'flowId', type: String, format: 'uuid', description: 'Flow id this secret is being captured for.' })
  @ApiBody({ type: SecretFromFormDTO })
  @ApiCreatedResponse({ type: SecretFromFormResponseDTO, description: 'Variable name the LLM uses to reference the stored secret.' })
  @ApiBadRequestResponse({ description: 'Body validation failed (invalid uuid, oversized secret, missing fieldName, etc.).' })
  async create(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: SecretFromFormDTO, @CurrentUser() user: RequestUser): Promise<{ variableName: string }> {
    return this.svc.create(orgId, flowId, user.sub, body);
  }
}
