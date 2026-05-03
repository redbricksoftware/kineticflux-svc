import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreateMembershipDTO,
  PermissionENUM,
  RoleMembership,
  UpdateMembershipDTO,
} from '@integrationbuilder/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import {
  MembershipService,
  OrgMembershipResponse,
} from '../services/membership.service';

@ApiTags('memberships')
@Controller('organizations/:orgId/memberships')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.MEMBERSHIP_MANAGE)
export class MembershipController {
  constructor(private readonly service: MembershipService) {}

  @Get()
  list(
    @Param('orgId', ParseUUIDPipe) orgId: string,
  ): Promise<OrgMembershipResponse[]> {
    return this.service.list(orgId);
  }

  @Post()
  create(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Body() dto: CreateMembershipDTO,
  ): Promise<RoleMembership> {
    return this.service.create(orgId, dto);
  }

  @Patch(':membershipId')
  update(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
    @Body() dto: UpdateMembershipDTO,
  ): Promise<RoleMembership> {
    return this.service.update(orgId, membershipId, dto);
  }

  @Delete(':membershipId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
  ): Promise<void> {
    await this.service.delete(orgId, membershipId);
  }
}
