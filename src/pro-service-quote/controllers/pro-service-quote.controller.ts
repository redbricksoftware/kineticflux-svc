import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  CreateProServiceQuoteDTO,
  PermissionENUM,
  PreviewProServiceQuoteDTO,
  ProServiceQuoteRead,
  QuoteStatusENUM,
  UpdateProServiceQuoteDTO,
} from '@kineticflux/shared-dto';
import { CurrentUser, type RequestUser } from '../../auth/decorators/user.decorator';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { ProServiceQuoteService } from '../services/pro-service-quote.service';
import { ActiveRequestError, IllegalTransitionError } from '../errors';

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
  async preview(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
  ): Promise<PreviewProServiceQuoteDTO> {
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
  async submit(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('flowId', ParseUUIDPipe) flowId: string,
    @Body() body: CreateProServiceQuoteDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<ProServiceQuoteRead> {
    try {
      const saved = await this.svc.submit({ organizationId: orgId, flowId, requesterUserId: user.sub, body });
      return this.svc.toRead(saved, null, null, null);
    } catch (err) {
      this.mapKnownErrors(err);
      throw err;
    }
  }

  @ApiOperation({ summary: 'List pro-service quotes for an org' })
  @ApiResponse({ status: 200, description: 'Paginated list of quotes.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Get('pro-service-quotes')
  async list(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Query('status') status: QuoteStatusENUM | undefined,
    @Query('limit') limit = '50',
    @Query('cursor') cursor?: string,
  ): Promise<{ items: ProServiceQuoteRead[]; nextCursor: string | null }> {
    const result = await this.svc.list({ organizationId: orgId, status, limit: Number(limit), cursor });
    return {
      items: result.items.map((q) => this.svc.toRead(q, null, null, null)),
      nextCursor: result.nextCursor,
    };
  }

  @ApiOperation({ summary: 'Get a single pro-service quote' })
  @ApiResponse({ status: 200, description: 'Quote found.' })
  @ApiResponse({ status: 404, description: 'Quote not found.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Get('pro-service-quotes/:id')
  async get(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<ProServiceQuoteRead> {
    try {
      const row = await this.svc.getOwn({ organizationId: orgId, quoteId: id });
      return this.svc.toRead(row, null, null, null);
    } catch {
      throw new NotFoundException('quote_not_found');
    }
  }

  @ApiOperation({ summary: 'Update a pro-service quote (org surface: orgNotes or close)' })
  @ApiResponse({ status: 200, description: 'Quote updated.' })
  @ApiResponse({ status: 400, description: 'Field not allowed on org surface.' })
  @ApiResponse({ status: 403, description: 'Cannot close this quote.' })
  @ApiResponse({ status: 404, description: 'Quote not found.' })
  @ApiResponse({ status: 409, description: 'Illegal state transition.' })
  @RequirePermissions(PermissionENUM.PRO_SERVICE_QUOTE_VIEW)
  @Patch('pro-service-quotes/:id')
  async patch(
    @Param('orgId', ParseUUIDPipe) orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateProServiceQuoteDTO,
    @CurrentUser() user: RequestUser,
  ): Promise<ProServiceQuoteRead> {
    // org-surface PATCH only accepts orgNotes + status=CLOSED
    // Check only keys that are present and non-undefined (ValidationPipe may
    // leave undefined properties on the DTO instance for declared-but-absent fields)
    const allowedKeys = new Set(['orgNotes', 'status']);
    for (const key of Object.keys(body)) {
      if ((body as Record<string, unknown>)[key] !== undefined && !allowedKeys.has(key)) {
        throw new BadRequestException(`field_not_allowed_on_org_surface: ${key}`);
      }
    }

    const existing = await this.svc.getOwn({ organizationId: orgId, quoteId: id }).catch(() => {
      throw new NotFoundException('quote_not_found');
    });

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
      return this.svc.toRead(saved, null, null, null);
    } catch (err) {
      if (err instanceof Error && err.message === 'cannot_close') {
        throw new ForbiddenException('cannot_close');
      }
      if (err instanceof IllegalTransitionError) {
        throw new ConflictException(err.message);
      }
      if (err instanceof Error && err.message === 'only_close_allowed_on_org_surface') {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  private mapKnownErrors(err: unknown): void {
    if (err instanceof ActiveRequestError) {
      throw new ConflictException({ code: 'ps_request_active' });
    }
    if (err instanceof Error && err.message === 'flow_not_found') {
      throw new NotFoundException('flow_not_found');
    }
  }
}
