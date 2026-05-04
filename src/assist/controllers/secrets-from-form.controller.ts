import { Body, Controller, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PermissionENUM, SecretFromFormDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { SecretFromFormService } from '../services/secret-from-form.service';

/**
 * Frontend-direct secret intake for Assist inline forms. The browser POSTs
 * the plaintext to this route; the value is encrypted at rest (Vault) and
 * only a `variableName` is returned for the LLM to reference. The plaintext
 * is NEVER sent to the LLM and is redacted from request logs.
 */
@ApiTags('Assist Secrets')
@Controller('organizations/:orgId/flows/:flowId/assist/secrets')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class SecretsFromFormController {
  constructor(private readonly svc: SecretFromFormService) {}

  @Post('from-form')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  @ApiOperation({
    summary:
      'Frontend-direct secret intake from inline form. Encrypts at rest via Vault. Body and value are NEVER sent to the LLM.',
  })
  async create(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: SecretFromFormDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<{ variableName: string }> {
    return this.svc.create(orgId, flowId, user.sub, body);
  }
}
