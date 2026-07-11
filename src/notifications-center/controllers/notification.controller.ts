import { Controller, Get, Param, ParseUUIDPipe, Patch, Query, Sse, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Observable } from 'rxjs';
import { PermissionENUM } from '@kineticflux/shared-dto/enums/index';
import type { NotificationDTO, NotificationListDTO } from '@kineticflux/shared-dto/notification/notification.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { NotificationService } from '../services/notification.service.js';
import { NotificationSseService, type MessageEvent } from '../services/notificationSse.service.js';

/**
 * In-app notification bell: list/unread-count/mark-read + a live SSE stream.
 * Every route reads the CALLER's own notifications (userId comes from the
 * JWT `sub`, never a query param). The REST routes (list/unread-count/
 * mark-read/read-all) are org-scoped: a user can only ever see their own
 * rows within the org on the `:orgId` path that they hold FLOW_READ in.
 * The `stream()` SSE route is per-user only, NOT per-(user, org): opening
 * it still requires FLOW_READ in the `:orgId` on the path, but the live
 * frames it pushes are not filtered by that org — a connected user receives
 * their own notifications across every org they belong to (no cross-user
 * disclosure). Notification creation is server-side only
 * (`NotificationService.create`), not exposed via REST.
 */
@ApiTags('Notifications')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth cookie.' })
@ApiForbiddenResponse({ description: 'Caller lacks the required permission for this organization.' })
@Controller('organizations/:orgId/notifications')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@RequirePermissions(PermissionENUM.FLOW_READ)
export class NotificationController {
  constructor(
    private readonly notifications: NotificationService,
    private readonly sse: NotificationSseService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List notifications for the current user',
    description: "Cursor-paginated, scoped to the caller's own notifications within this org. Pass the returned `nextCursor` as the `cursor` query param to advance. Requires FLOW_READ.",
  })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max items to return (capped at 200).' })
  @ApiQuery({ name: 'cursor', required: false, type: String, description: 'Opaque pagination cursor from a previous response.' })
  @ApiOkResponse({ description: 'Paginated notification list. Shape: { items: NotificationDTO[], nextCursor: string | null }.' })
  async list(@Param('orgId', ParseUUIDPipe) organizationId: string, @CurrentUser() user: RequestUser, @Query('limit') rawLimit?: string, @Query('cursor') cursor?: string): Promise<NotificationListDTO> {
    const limit = rawLimit !== undefined ? parseInt(rawLimit, 10) : undefined;
    return this.notifications.listForUser(organizationId, user.sub, { limit, cursor });
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Unread notification count for the current user', description: 'Requires FLOW_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ description: '{ count: number }' })
  async unreadCount(@Param('orgId', ParseUUIDPipe) organizationId: string, @CurrentUser() user: RequestUser): Promise<{ count: number }> {
    const count = await this.notifications.unreadCount(organizationId, user.sub);
    return { count };
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark a single notification read', description: 'Idempotent. 404 if the notification does not belong to the caller within this org. Requires FLOW_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiParam({ name: 'id', type: String, format: 'uuid', description: 'Notification id' })
  @ApiOkResponse({ description: 'The updated notification.' })
  async markRead(@Param('orgId', ParseUUIDPipe) organizationId: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: RequestUser): Promise<NotificationDTO> {
    return this.notifications.markRead(organizationId, user.sub, id);
  }

  @Patch('read-all')
  @ApiOperation({ summary: "Mark all of the caller's notifications read within this org", description: 'Requires FLOW_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  @ApiOkResponse({ description: '{ updated: number }' })
  async markAllRead(@Param('orgId', ParseUUIDPipe) organizationId: string, @CurrentUser() user: RequestUser): Promise<{ updated: number }> {
    return this.notifications.markAllRead(organizationId, user.sub);
  }

  @Sse('stream')
  @ApiOperation({ summary: 'Live SSE stream of notification bell updates for the current user', description: 'Requires FLOW_READ.' })
  @ApiParam({ name: 'orgId', type: String, format: 'uuid', description: 'Owning organization id' })
  stream(@CurrentUser() user: RequestUser): Observable<MessageEvent> {
    return this.sse.subscribe(user.sub);
  }
}
