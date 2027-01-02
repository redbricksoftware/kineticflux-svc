import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { CreateProServiceQuoteDTO, PermissionENUM, PreviewProServiceQuoteDTO, ProServiceQuoteOrgRead, QuoteStatusENUM, UpdateProServiceQuoteDTO } from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { ASSIST_STREAM_THROTTLE } from '../../assist/controllers/assist-throttle.const.js';
import { ProServiceQuotesEnabledGuard } from '../guards/proServiceQuotesEnabled.guard.js';
import { ProServiceQuoteService } from '../services/pro-service-quote.service.js';
import { mapQuoteDomainError } from './quote-domain-error.mapper.js';

@ApiTags('Pro-Service Quotes')
@ApiBearerAuth()
@UseGuards(ProServiceQuotesEnabledGuard, AccessTokenGuard, PermissionsRESTGuard)
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller('organizations/:orgId')
export class ProServiceQuoteController {
  constructor(private readonly svc: ProServiceQuoteService) {}

  @ApiOperation({ summary: 'Preview a pro-service quote estimate for a flow' })
  @ApiResponse({ status: 200, description: 'Preview estimate returned.' })
  @ApiResponse({ status: 404, description: 'Flow not found.' })
  @ApiResponse({ status: 429, description: 'Too many previews in a minute.' })
  // It drafts a text with an LLM, at the cost of the platform for some organizations (svc-089-03).
  @Throttle(ASSIST_STREAM_THROTTLE)
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT)
  @Post('flows/:flowId/pro-service-quotes/preview')
  async preview(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Res({ passthrough: true }) res: Response): Promise<PreviewProServiceQuoteDTO> {
    const left = new AbortController();
    res.once('close', () => left.abort());
    try {
      return await this.svc.preview({ organizationId: orgId, flowId, signal: left.signal });
    } catch (err) {
      mapQuoteDomainError(err);
      throw err;
    }
  }

  @ApiOperation({ summary: 'Submit a pro-service quote request for a flow' })
  @ApiResponse({ status: 201, description: 'Quote submitted.' })
  @ApiResponse({ status: 404, description: 'Flow not found.' })
  @ApiResponse({ status: 409, description: 'Active quote already exists for this flow.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT)
  @HttpCode(HttpStatus.CREATED)
  @Post('flows/:flowId/pro-service-quotes')
  async submit(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string, @Body() body: CreateProServiceQuoteDTO, @CurrentUser() user: RequestUser): Promise<ProServiceQuoteOrgRead> {
    try {
      const saved = await this.svc.submit({ organizationId: orgId, flowId, requesterUserId: user.sub, body });
      return this.svc.toOrgRead(saved);
    } catch (err) {
      mapQuoteDomainError(err);
      throw err;
    }
  }

  @ApiOperation({ summary: 'List pro-service quotes for an org' })
  @ApiResponse({ status: 200, description: 'Paginated list of quotes.' })
  @ApiResponse({ status: 400, description: 'Malformed status, limit, or cursor.' })
  @ApiQuery({ name: 'status', required: false, enum: QuoteStatusENUM })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Get('pro-service-quotes')
  // proservicequ-1-4: `status` lands in a `where` clause compared against the
  // Postgres `quote_status_enum` column, so an unrecognised value used to reach
  // the driver and come back as a 22P02 500 (`invalid input value for enum`).
  // ParseEnumPipe rejects it as a 400 at the boundary — same class of fix as the
  // svc-30-F5 cursor-shape guard below, expressed with the built-in pipe that
  // dependencyGraphREST.controller.ts already uses for enum query params.
  // `optional: true` lets an ABSENT status through untouched (it means "all
  // statuses"); an empty `?status=` is a supplied-but-bogus value and 400s.
  async list(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('status', new ParseEnumPipe(QuoteStatusENUM, { optional: true })) status: QuoteStatusENUM | undefined,
    @Query('limit') limit = '50',
    @Query('cursor') cursor?: string,
  ): Promise<{ items: ProServiceQuoteOrgRead[]; nextCursor: string | null }> {
    const limitNum = Number(limit);
    if (!Number.isFinite(limitNum) || limitNum !== Math.trunc(limitNum)) {
      throw new BadRequestException('limit must be a finite integer');
    }
    // svc-30-F5: cursor is compared against a uuid column — validate shape to
    // return 400 instead of a Postgres 22P02 (invalid uuid syntax) 500.
    if (cursor !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) {
      throw new BadRequestException('cursor must be a valid UUID');
    }
    const result = await this.svc.list({ organizationId: orgId, status, limit: limitNum, cursor });
    return {
      items: result.items.map((q) => this.svc.toOrgRead(q)),
      nextCursor: result.nextCursor,
    };
  }

  @ApiOperation({ summary: 'Get a single pro-service quote' })
  @ApiResponse({ status: 200, description: 'Quote found.' })
  @ApiResponse({ status: 404, description: 'Quote not found.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Get('pro-service-quotes/:id')
  async get(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('id', ParseUUIDPipe) id: string): Promise<ProServiceQuoteOrgRead> {
    // svc-29-F6: removed bare catch that swallowed all errors into a 404.
    // NotFoundException from getOwn propagates naturally; infrastructure errors
    // now surface as 5xx so they are visible in error tracking.
    const row = await this.svc.getOwn({ organizationId: orgId, quoteId: id });
    return this.svc.toOrgRead(row);
  }

  @ApiOperation({ summary: 'Update a pro-service quote (org surface: orgNotes or close)' })
  @ApiResponse({ status: 200, description: 'Quote updated.' })
  @ApiResponse({ status: 400, description: 'Field not allowed on org surface.' })
  @ApiResponse({ status: 403, description: 'Cannot close this quote.' })
  @ApiResponse({ status: 404, description: 'Quote not found.' })
  @ApiResponse({ status: 409, description: 'Illegal state transition.' })
  // SVC-ARCH-007: this is a mutating route (orgNotes edit / close), so it must
  // require the requester write-class permission used by this controller's POST
  // create/preview endpoints — not the read-only PRO_SERVICE_QUOTE_VIEW.
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT)
  @Patch('pro-service-quotes/:id')
  async patch(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateProServiceQuoteDTO, @CurrentUser() user: RequestUser): Promise<ProServiceQuoteOrgRead> {
    // org-surface PATCH only accepts orgNotes + status=CLOSED
    // Check only keys that are present and non-undefined (ValidationPipe may
    // leave undefined properties on the DTO instance for declared-but-absent fields)
    const allowedKeys = new Set(['orgNotes', 'status']);
    for (const key of Object.keys(body)) {
      if ((body as Record<string, unknown>)[key] !== undefined && !allowedKeys.has(key)) {
        throw new BadRequestException(`field_not_allowed_on_org_surface: ${key}`);
      }
    }

    // SVC-BUG-033: removed a bare catch that swallowed EVERY getOwn failure
    // (DB connection loss, timeout — not just a missing/wrong-org quote) into
    // a 404. getOwn already throws NotFoundException for a genuinely-missing
    // quote; let it propagate naturally so infrastructure errors surface as
    // 5xx and stay visible in error tracking. Mirrors get() (svc-29-F6).
    const existing = await this.svc.getOwn({ organizationId: orgId, quoteId: id });

    const actorIsRequester = existing.requesterUserId === user.sub;

    try {
      const saved = await this.svc.patchOrg({
        organizationId: orgId,
        quoteId: id,
        actorUserId: user.sub,
        actorIsRequester,
        body,
      });
      return this.svc.toOrgRead(saved);
    } catch (err) {
      mapQuoteDomainError(err);
      throw err;
    }
  }
}
