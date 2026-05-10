import { Controller, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { TokenSvcClientService } from '../services/token-svc-client.service';

/**
 * Admin proxy routes — gated by PLATFORM_ADMIN. Routes added by Plan 3 batch A.
 * Class-level guards: AccessTokenGuard validates the JWT cookie; PermissionsRESTGuard
 * enforces @RequirePermissions on each handler.
 */
@ApiTags('Token-svc — Admin')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks PLATFORM_ADMIN.' })
@Controller('admin/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class AdminTokenSvcController {
  constructor(
    protected readonly client: TokenSvcClientService,
    protected readonly events: KFEventEmitterV2,
    protected readonly config: ConfigService,
  ) {}
}
