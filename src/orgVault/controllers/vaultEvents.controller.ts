import { Controller, Get, Headers, Param, ParseUUIDPipe, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiProduces, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { VaultEventBusService } from '../services/vaultEventBus.service.js';

@ApiTags('OrgVault')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid JWT cookie.' })
@ApiForbiddenResponse({ description: 'Authenticated user lacks MANAGE_ORG_VAULT for this org.' })
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@Controller('organizations/:orgId/vault')
export class VaultEventsController {
  constructor(private readonly vaultEventBus: VaultEventBusService) {}

  @Get('events')
  @RequirePermissions(PermissionENUM.MANAGE_ORG_VAULT)
  @ApiProduces('text/event-stream')
  @ApiParam({ name: 'orgId', type: String, format: 'uuid' })
  @ApiOperation({
    summary: 'Stream vault lifecycle events as SSE',
    description:
      'Opens an EventSource-compatible SSE stream of vault events for the given org. ' +
      'Covers rotation progress, migration progress, lock/unlock, and share changes. ' +
      'Honors Last-Event-ID for replay from the in-memory buffer. Requires MANAGE_ORG_VAULT.',
  })
  @ApiOkResponse({ description: 'SSE stream of vault events.' })
  stream(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Res() res: Response,
  ): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    this.vaultEventBus.subscribe(orgId, res, lastEventId);

    res.on('close', () => {
      this.vaultEventBus.unsubscribe(orgId, res);
    });
  }
}
