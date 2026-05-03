import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  ComponentAIMetadataRowDTO,
  PermissionENUM,
  UpsertComponentAIMetadataDTO,
} from '@integrationbuilder/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { ComponentAIMetadataService } from '../services/component-ai-metadata.service';

@ApiTags('Component AI Metadata')
@Controller('admin/component-ai-metadata')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class ComponentAIMetadataController {
  constructor(private readonly service: ComponentAIMetadataService) {}

  @Get()
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  list(): Promise<ComponentAIMetadataRowDTO[]> {
    return this.service.list();
  }

  @Get(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  get(@Param('componentId') componentId: string): Promise<ComponentAIMetadataRowDTO> {
    return this.service.get(componentId);
  }

  @Put(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  upsert(
    @Param('componentId') componentId: string,
    @Body() body: UpsertComponentAIMetadataDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<ComponentAIMetadataRowDTO> {
    return this.service.upsert(componentId, body, user.sub);
  }

  @Delete(':componentId')
  @RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
  @HttpCode(204)
  async remove(
    @Param('componentId') componentId: string,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    await this.service.remove(componentId, user.sub);
  }
}
