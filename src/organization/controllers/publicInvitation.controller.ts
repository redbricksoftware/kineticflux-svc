import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiConflictResponse, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse, ApiUnprocessableEntityResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { setRefreshCookie } from '../../auth/controllers/auth.controller.js';
import { extractFromCookie } from '../../auth/strategies/refreshToken.strategy.js';
import { NoPermissionCheck } from '../../auth/decorators/permissions.decorator.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { type ActingPerson, ActingUser, CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { AcceptInvitationDTO, AcceptNewInvitationDTO, PreviewInvitationDTO } from '../dto/organizationInvitation.dto.js';
import { OrganizationInvitationService, type AcceptedInvitationDTO, type InvitationPreviewResponseDTO } from '../services/organizationInvitation.service.js';

const INVITATION_PUBLIC_THROTTLE = { default: { ttl: 60_000, limit: 10 } } as const;

@ApiTags('Invitations')
@Controller('invitations')
export class PublicInvitationController {
  constructor(private readonly service: OrganizationInvitationService) {}

  @Post('preview')
  @Public()
  @Throttle(INVITATION_PUBLIC_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preview an organization invitation by token' })
  @ApiOkResponse({ description: 'Invitation status and details when valid.' })
  preview(@Body() dto: PreviewInvitationDTO): Promise<InvitationPreviewResponseDTO> {
    return this.service.preview(dto.token);
  }

  @Post('accept')
  @UseGuards(AccessTokenGuard)
  @NoPermissionCheck()
  @Throttle(INVITATION_PUBLIC_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept an organization invitation as the signed-in user' })
  @ApiOkResponse({ description: 'Invitation accepted; access token version incremented.' })
  @ApiUnauthorizedResponse()
  @ApiForbiddenResponse({ description: 'Invalid, expired, wrong email, closed account, or impersonating.' })
  @ApiConflictResponse({ description: 'Already used or already a member.' })
  @ApiUnprocessableEntityResponse({ description: 'Account still holds a staff-chosen password for a vault-authority role.' })
  accept(@CurrentUser() user: RequestUser, @ActingUser() acting: ActingPerson, @Body() dto: AcceptInvitationDTO): Promise<AcceptedInvitationDTO> {
    return this.service.accept(dto, user.sub, acting.sub);
  }

  @Post('accept-new')
  @Public()
  @Throttle(INVITATION_PUBLIC_THROTTLE)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Create a new account and accept an organization invitation' })
  @ApiOkResponse({ description: 'Account created, invitation accepted, session opened.' })
  @ApiConflictResponse({ description: 'Account already exists or invitation already used.' })
  @ApiForbiddenResponse({ description: 'Invalid, expired, or impersonating.' })
  async acceptNew(@Body() dto: AcceptNewInvitationDTO, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { session, body } = await this.service.acceptNew(dto, extractFromCookie(req));
    setRefreshCookie(res, req, session);
    return body;
  }
}
