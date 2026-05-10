import { Controller, UseGuards } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { TokenSvcClientService } from '../services/token-svc-client.service';

/**
 * Public catalog proxy routes — any authenticated user. No @RequirePermissions
 * since browsing the catalog has no per-org permission. Routes added by Plan 3 batch C.
 */
@ApiTags('Token-svc — Catalog (public)')
@ApiCookieAuth('jwt')
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@Controller('token-svc/catalog')
@UseGuards(AccessTokenGuard)
export class PublicCatalogController {
  constructor(protected readonly client: TokenSvcClientService) {}
}
