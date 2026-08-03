import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CreateProServiceQuoteDTO, PermissionENUM, PreviewProServiceQuoteDTO, ProServiceQuoteOrgRead, QuoteStatusENUM, UpdateProServiceQuoteDTO } from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { ProServiceQuoteService } from '../services/pro-service-quote.service.js';
import { ActiveRequestError, IllegalTransitionError } from '../errors.js';

@ApiTags('Pro-Service Quotes')
@ApiBearerAuth()
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@Controller('organizations/:orgId')
export class ProServiceQuoteController {
  constructor(private readonly svc: ProServiceQuoteService) {}

  @ApiOperation({ summary: 'Preview a pro-service quote estimate for a flow' })
  @ApiResponse({ status: 200, description: 'Preview estimate returned.' })
  @ApiResponse({ status: 404, description: 'Flow not found.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT)
  @Post('flows/:flowId/pro-service-quotes/preview')
  async preview(@Param('orgId', ParseUUIDPipe) orgId: string, @Param('flowId', ParseUUIDPipe) flowId: string): Promise<PreviewProServiceQuoteDTO> {
    try {
      return await this.svc.preview({ organizationId: orgId, flowId });
    } catch (err) {
      this.mapKnownErrors(err);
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
      return this.svc.toOrgRead(saved, null, null, null);
    } catch (err) {
      this.mapKnownErrors(err);
      throw err;
    }
  }

  @ApiOperation({ summary: 'List pro-service quotes for an org' })
  @ApiResponse({ status: 200, description: 'Paginated list of quotes.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Get('pro-service-quotes')
  async list(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('status') status: QuoteStatusENUM | undefined, @Query('limit') limit = '50', @Query('cursor') cursor?: string): Promise<{ items: ProServiceQuoteOrgRead[]; nextCursor: string | null }> {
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
      items: result.items.map((q) => this.svc.toOrgRead(q, null, null, null)),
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
    return this.svc.toOrgRead(row, null, null, null);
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
        isAdmin: false,
        actorIsRequester,
        body,
      });
      return this.svc.toOrgRead(saved, null, null, null);
    } catch (err) {
      if (err instanceof IllegalTransitionError) {
        throw new ConflictException(err.message);
      }
      throw err;
    }
  }

  private mapKnownErrors(err: unknown): void {
    if (err instanceof ActiveRequestError) {
      throw new ConflictException({ code: 'ps_request_active' });
    }
  }
}
