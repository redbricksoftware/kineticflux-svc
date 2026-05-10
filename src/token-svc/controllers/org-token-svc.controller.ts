import { Controller, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { TokenSvcClientService } from '../services/token-svc-client.service';
import { OrgKeyResolverService } from '../services/org-key-resolver.service';

/**
 * Org-self proxy routes — gated by per-org membership scoped via :orgId.
 * Routes added by Plan 3 batch B.
 */
@ApiTags('Token-svc — Org')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Caller is not a member of :orgId, or :orgId is unknown to token-svc.' })
@Controller('organizations/:orgId/token-svc')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class OrgTokenSvcController {
  constructor(
    protected readonly client: TokenSvcClientService,
    protected readonly resolver: OrgKeyResolverService,
  ) {}
}
