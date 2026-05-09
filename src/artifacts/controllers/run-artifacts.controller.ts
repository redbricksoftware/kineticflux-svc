import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiForbiddenResponse,
  ApiMethodNotAllowedResponse,
} from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RunArtifactResponseDTO } from '@kineticflux/shared-dto/dist/run-artifact/dto/run-artifact.response.dto';
import { ListRunArtifactsResponseDTO } from '@kineticflux/shared-dto/dist/run-artifact/dto/list-run-artifacts.response.dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { CurrentUser } from '../../auth/decorators/user.decorator';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { RunArtifactService } from '../services/run-artifact.service';

/**
 * Public REST surface for RunArtifact:
 *   GET  /organizations/:orgId/runs/:flowRunId/artifacts  (FLOW_READ)
 *   GET  /organizations/:orgId/artifacts/:runArtifactId   (FLOW_READ)
 *   DELETE /organizations/:orgId/artifacts/:runArtifactId (FLOW_EDIT)
 *
 * Org-scoping: all operations filter by :orgId from the path.
 * Signed URLs are minted on every GET (S3 only, 15-min TTL).
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.1
 */
@ApiTags('artifacts')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller()
export class RunArtifactsController {
  constructor(private readonly artifactService: RunArtifactService) {}

  @Get('organizations/:orgId/runs/:flowRunId/artifacts')
  @ApiOperation({
    summary: 'List artifacts for a flow run',
    description:
      'Returns all artifact rows produced by the given flow run, scoped to the org. ' +
      'For S3 artifacts a fresh signed download URL (15-min TTL) is included. ' +
      'For SFTP and LOCAL_FS the signedUrl field is null — see destinationRef for the storage path. ' +
      'Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'flowRunId', type: String, format: 'uuid', description: 'Flow run id' })
  @ApiOkResponse({ type: ListRunArtifactsResponseDTO, description: 'Artifact list with optional signed URLs.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  listForRun(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
  ): Promise<RunArtifactResponseDTO[]> {
    return this.artifactService.listForRun(orgId, flowRunId);
  }

  @Get('organizations/:orgId/artifacts/:runArtifactId')
  @ApiOperation({
    summary: 'Get a single artifact',
    description:
      'Returns a single artifact row by id, scoped to the org. ' +
      'For S3 artifacts the signed URL is re-minted on every call. ' +
      'Cross-org access returns 404 (never leaks existence). Requires FLOW_READ.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'runArtifactId', type: String, format: 'uuid', description: 'Artifact id' })
  @ApiOkResponse({ type: RunArtifactResponseDTO, description: 'The requested artifact.' })
  @ApiNotFoundResponse({ description: 'Artifact not found in this organization.' })
  @RequirePermissions(PermissionENUM.FLOW_READ)
  getOne(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('runArtifactId', ParseUUIDPipe) runArtifactId: string,
  ): Promise<RunArtifactResponseDTO> {
    return this.artifactService.getOne(orgId, runArtifactId);
  }

  @Delete('organizations/:orgId/artifacts/:runArtifactId')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Delete an S3 artifact',
    description:
      'Issues DeleteObject against S3 and removes the metadata row. ' +
      'SFTP and LOCAL_FS artifacts return 405 — those destinations are customer-owned. ' +
      'Requires FLOW_EDIT.',
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'runArtifactId', type: String, format: 'uuid', description: 'Artifact id' })
  @ApiNoContentResponse({ description: 'Artifact deleted (S3 object + row removed).' })
  @ApiNotFoundResponse({ description: 'Artifact not found in this organization.' })
  @ApiMethodNotAllowedResponse({ description: 'Artifact destination is SFTP or LOCAL_FS — customer-owned, cannot delete via platform.' })
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async deleteOne(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('runArtifactId', ParseUUIDPipe) runArtifactId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    await this.artifactService.deleteOne(orgId, runArtifactId, user.sub);
  }
}
