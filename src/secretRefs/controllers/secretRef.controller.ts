import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreateSecretRefDTO,
  PermissionENUM,
  SecretKindENUM,
} from '@integrationbuilder/shared-dto';
import type { Request } from 'express';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { SecretRefService } from '../services/secretRef.service';

@ApiTags('SecretRefs')
@Controller('organizations/:orgId/secret-refs')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class SecretRefController {
  constructor(private readonly service: SecretRefService) {}

  @Get()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async list(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Query('kind') kind?: SecretKindENUM,
  ) {
    const rows = await this.service.list(organizationId, kind);
    return rows.map((r) => ({
      secretRefId: r.secretRefId,
      name: r.name,
      kind: r.kind,
      vaultPath: r.vaultPath,
      isActive: r.isActive,
    }));
  }

  @Post()
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async create(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Body() body: Omit<CreateSecretRefDTO, 'organizationId'>,
    @Req() req: Request,
  ) {
    const userId = (req.user as { userId: string })?.userId ?? 'unknown';
    const created = await this.service.create({ ...body, organizationId }, userId, req.ip);
    return {
      secretRefId: created.secretRefId,
      name: created.name,
      kind: created.kind,
      vaultPath: created.vaultPath,
      isActive: created.isActive,
    };
  }

  @Delete(':secretRefId')
  @RequirePermissions(PermissionENUM.FLOW_EDIT)
  async remove(
    @Param('orgId', ParseUUIDPipe) organizationId: string,
    @Param('secretRefId', ParseUUIDPipe) secretRefId: string,
    @Req() req: Request,
  ) {
    const userId = (req.user as { userId: string })?.userId ?? 'unknown';
    return this.service.softDelete(organizationId, secretRefId, userId, req.ip);
  }
}
