import { BadRequestException, Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsOptional, IsString, IsInt, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import type { Response } from 'express';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { PlatformEventLogDTO } from '@kineticflux/shared-dto';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformEventLogService } from '../services/platformEventLog.service.js';
import { PlatformEventLogStream, PlatformEventLogSseLimitError } from '../services/platformEventLogStream.js';
import { ListInputValidationError } from '../services/platformEventLogQuery.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';

class PlatformEventLogQueryDTO {
  @IsOptional() @IsString() cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
  @IsOptional() @IsString() eventName?: string;
  @IsOptional() @IsString() organizationId?: string;
  @IsOptional() @IsString() actorUserId?: string;
  @IsOptional() @IsString() since?: string;
  @IsOptional() @IsString() until?: string;
  @IsOptional() @IsString() redactionStatus?: string;
}

const DEFAULT_STREAM_MS = 15 * 60_000;

@ApiTags('Platform — Event Log')
@ApiBearerAuth()
@ApiUnauthorizedResponse({ description: 'Missing or invalid auth.' })
@ApiForbiddenResponse({ description: 'Caller lacks platform-admin role.' })
@Controller('platform/event-log')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard)
@RequirePermissions(PermissionENUM.PLATFORM_ADMIN)
export class PlatformEventLogController {
  constructor(
    private readonly svc: PlatformEventLogService,
    private readonly eventLogStream: PlatformEventLogStream,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List platform event log (cursor-paginated)' })
  @ApiOkResponse({ description: 'Paginated list of platform event log entries.' })
  async list(@Query() q: PlatformEventLogQueryDTO) {
    try {
      return await this.svc.listEvents(
        {
          cursor: q.cursor,
          limit: q.limit !== undefined ? Number(q.limit) : undefined,
          eventName: q.eventName,
          organizationId: q.organizationId,
          actorUserId: q.actorUserId,
          since: q.since,
          until: q.until,
          redactionStatus: q.redactionStatus,
        },
        new Date(),
      );
    } catch (err) {
      // validateListInput throws ListInputValidationError (status 400) for bad queries.
      if (err instanceof ListInputValidationError) throw new BadRequestException({ code: err.message });
      throw err;
    }
  }

  @Get('stream')
  @ApiOperation({ summary: 'SSE tail of platform event log' })
  async streamEvents(@Query() q: PlatformEventLogQueryDTO, @Req() req: PlatformRequest, @Res() res: Response): Promise<void> {
    const userId = req.user.sub;
    const connId = `${userId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;

    // Subscribe BEFORE flushing headers so a 429 (per-user SSE cap exceeded) can
    // be returned as a real HTTP response. Flushing headers first would commit
    // the 200 status and make the subsequent res.status(429) a no-op.
    const predicate = buildPredicate(q);
    let conn: Awaited<ReturnType<PlatformEventLogStream['subscribe']>>;
    try {
      conn = await this.eventLogStream.subscribe(connId, predicate, undefined, userId);
    } catch (err) {
      if (err instanceof PlatformEventLogSseLimitError) {
        res.status(429).end();
        return;
      }
      throw err;
    }

    // The client left meanwhile, and no 'close' will come any more (svc-933-06).
    if (res.destroyed) {
      conn.unsubscribe();
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    conn.onLog((row: PlatformEventLogDTO) => {
      res.write(`event: log\ndata: ${JSON.stringify(row)}\n\n`);
    });
    conn.onGap((g: { droppedCount: number; since: string }) => {
      res.write(`event: gap\ndata: ${JSON.stringify(g)}\n\n`);
    });

    // Heartbeat every 25s to keep proxies happy. ADR B3: the same tick refreshes
    // this connection's cluster-wide slot, so a live tail never ages out of the
    // accounting ZSET while a crashed pod's entries do.
    const heartbeat = setInterval(() => {
      res.write(': keepalive\n\n');
      this.eventLogStream.touch(connId);
    }, 25_000);

    const stop = (): void => {
      clearInterval(heartbeat);
      clearTimeout(end);
      conn.unsubscribe();
    };
    // The guards ran once, so whoever loses the role would read on for ever. The client
    // connects again with a new token, and they run again. (svc-081-04)
    const endsAt = req.user.exp !== undefined ? req.user.exp * 1000 : Date.now() + DEFAULT_STREAM_MS;
    const end = setTimeout(() => {
      stop();
      res.end();
    }, endsAt - Date.now());

    res.on('close', stop);
  }
}

function buildPredicate(q: PlatformEventLogQueryDTO): (row: PlatformEventLogDTO) => boolean {
  return (row: PlatformEventLogDTO) => {
    if (q.eventName) {
      if (q.eventName.endsWith('*')) {
        if (!row.eventName.startsWith(q.eventName.slice(0, -1))) return false;
      } else if (row.eventName !== q.eventName) return false;
    }
    if (q.organizationId && row.organizationId !== q.organizationId) return false;
    if (q.actorUserId && row.actorUserId !== q.actorUserId) return false;
    if (q.redactionStatus) {
      const statuses = q.redactionStatus.split(',');
      if (!statuses.includes(row.redactionStatus)) return false;
    }
    return true;
  };
}
