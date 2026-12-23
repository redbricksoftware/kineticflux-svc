import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBadRequestResponse, ApiBearerAuth, ApiConflictResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse, ApiUnprocessableEntityResponse } from '@nestjs/swagger';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser } from '../../auth/decorators/user.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { auditActorOf } from '../../auth/helpers/auditActor.js';
import { ClosedAdministratorDTO, CloseAdministratorDTO } from '../dto/closeAdministrator.dto.js';
import { CloseAdministratorService } from '../services/closeAdministrator.service.js';

/** Beside AdminUserController: closing an account that is the last administrator of an organization also names an owner. */
@ApiTags('Admin Users')
@ApiBearerAuth()
@Controller('admin/users')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class CloseAdministratorController {
  constructor(private readonly service: CloseAdministratorService) {}

  // The same right as to name a first owner: whoever may do this decides who controls an organization's vault.
  @Post(':userId/close-administrator')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionENUM.SUPER_ADMIN_SUPER_ADMIN)
  @ApiOperation({
    summary: 'Close the account of the last administrator of an organization',
    description:
      'For a person who is lost or not to be trusted any more. Closes the account, ends its membership of the organizations in newOwners and makes the named people their OWNER, all or nothing. Audited with the reason; the members are told by mail. The answer and the mail to each new owner list the machine access that goes on working. Requires SUPER_ADMIN_SUPER_ADMIN.',
  })
  @ApiOkResponse({ type: ClosedAdministratorDTO })
  @ApiBadRequestResponse({ description: 'Validation failure on the body.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid access token.' })
  @ApiForbiddenResponse({ description: 'Caller lacks SUPER_ADMIN_SUPER_ADMIN, or the new owner is platform staff (FIRST_OWNER_IS_STAFF, for the organization in organizationId).' })
  @ApiNotFoundResponse({ description: 'No user with the given ID.' })
  @ApiConflictResponse({
    description: 'LAST_OWNER or LAST_ADMINISTRATOR: the organizations in organizationIds need a new owner too. ADMINISTRATOR_NOT_LOST: those in organizationIds do not. TWO_NEW_OWNERS. LAST_SUPER_ADMIN: the user is the last active super admin.',
  })
  @ApiUnprocessableEntityResponse({ description: 'FIRST_OWNER_NO_ACCOUNT or FIRST_OWNER_HAS_STAFF_PASSWORD: the new owner for the organization in organizationId cannot be used.' })
  close(@Param('userId', ParseUUIDPipe) userId: string, @Body() dto: CloseAdministratorDTO, @CurrentUser() user: RequestUser): Promise<ClosedAdministratorDTO> {
    return this.service.close(userId, dto, auditActorOf(user));
  }
}
