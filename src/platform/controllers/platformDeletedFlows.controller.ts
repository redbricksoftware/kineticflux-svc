import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';

class DeletedFlowsQueryDTO {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

export interface DeletedFlowRowDTO {
  flowId: string;
  name: string;
  deletedAt: string;
  deletedByUserId: string | null;
}

export interface DeletedFlowsListDTO {
  items: DeletedFlowRowDTO[];
  total: number;
  limit: number;
  offset: number;
}

@ApiTags('Platform — Deleted Flows')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('admin/organizations/:orgId/flows')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformDeletedFlowsController {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRead: Repository<Flow>,
  ) {}

  @Get('deleted')
  @ApiOperation({ summary: 'List soft-deleted flows for an organization.' })
  @ApiOkResponse({ description: 'Paginated list of soft-deleted flows.' })
  async listDeleted(@Param('orgId', ParseUUIDPipe) orgId: string, @Query() q: DeletedFlowsQueryDTO): Promise<DeletedFlowsListDTO> {
    const limit = q.limit ?? 25;
    const offset = q.offset ?? 0;

    const [rows, total] = await this.flowRead
      .createQueryBuilder('f')
      // withDeleted(): this view exists to LIST soft-deleted flows (deletedDate
      // is a @DeleteDateColumn — N3); the IS NOT NULL predicate narrows to them.
      .withDeleted()
      .select(['f.flowId', 'f.name', 'f.standardFields.deletedDate', 'f.deletedByUserId'])
      .where('f.organizationId = :orgId', { orgId })
      .andWhere('f.deletedDate IS NOT NULL')
      // Nobody deleted those of template test runs, and there is nothing to restore.
      .andWhere('f.isEphemeralTestRun = false')
      .orderBy('f.standardFields.deletedDate', 'DESC')
      .limit(limit)
      .offset(offset)
      .getManyAndCount();

    const items: DeletedFlowRowDTO[] = rows.map((f) => ({
      flowId: f.flowId,
      name: f.name,
      deletedAt: (f.standardFields?.deletedDate as Date).toISOString(),
      deletedByUserId: f.deletedByUserId ?? null,
    }));

    return { items, total, limit, offset };
  }
}
