import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { FlowVersionService } from '../services/flowVersion.service';
import { FlowService } from '../services/flow.service';
import { FlowLockService } from '../services/flowLock.service';

class UnlockBodyDTO {
  force?: boolean;
}

@ApiTags('Flow Versions')
@Controller('organizations/:orgId/flows/:flowId')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class FlowVersionController {
  constructor(
    private readonly flowVersionService: FlowVersionService,
    private readonly flowService: FlowService,
    private readonly flowLockService: FlowLockService,
  ) {}

  // ─── Version list ─────────────────────────────────────────────────────────

  @Get('versions')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async listVersions(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before') before?: string,
  ) {
    return this.flowVersionService.listForFlow(organizationId, flowId, limit, before);
  }

  @Get('versions/:versionId')
  @RequirePermissions(PermissionENUM.FLOW_READ)
  async getVersion(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    return this.flowVersionService.findDetailScoped(organizationId, flowId, versionId);
  }

  // ─── Publish / revert ─────────────────────────────────────────────────────

  @Post('publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async publish(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.publish(organizationId, flowId, user.sub);
  }

  @Post('revert/:flowVersionId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_PUBLISH)
  async revert(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Param('flowVersionId', ParseUUIDPipe) flowVersionId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowService.revert(organizationId, flowId, flowVersionId, user.sub);
  }

  // ─── Lock / unlock ────────────────────────────────────────────────────────

  @Post('lock')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async lock(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowLockService.lock(organizationId, flowId, user.sub);
  }

  @Post('unlock')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async unlock(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: UnlockBodyDTO,
    @CurrentUser() user: RequestUser,
  ) {
    return this.flowLockService.unlock(organizationId, flowId, user.sub, body.force ?? false);
  }
}
