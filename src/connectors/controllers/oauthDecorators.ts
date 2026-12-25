import { applyDecorators, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiQuery, ApiServiceUnavailableResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { Public } from '../../auth/decorators/public.decorator.js';

export const DEFAULT_OAUTH_START_THROTTLE = { default: { ttl: 60_000, limit: 5 } } as const;

export function OauthStatusEndpoint(vendor: string, opts: { summary: string; description: string; path?: string }): MethodDecorator {
  return applyDecorators(
    Get(opts.path ?? `organizations/:orgId/connectors/${vendor}/oauth/status`),
    UseGuards(AccessTokenGuard, PermissionsRESTGuard),
    ApiBearerAuth(),
    RequirePermissions(PermissionENUM.CONNECTOR_MANAGE),
    ApiOperation({ summary: opts.summary, description: opts.description }),
    ApiParam({ name: 'orgId', type: String, format: 'uuid' }),
    ApiOkResponse({ schema: { properties: { configured: { type: 'boolean' } }, required: ['configured'] } }),
  );
}

export function OauthStartEndpoint(
  vendor: string,
  opts: {
    summary: string;
    description: string;
    unavailableDescription: string;
    throttle?: Parameters<typeof Throttle>[0];
    path?: string;
  },
): MethodDecorator {
  return applyDecorators(
    Post(opts.path ?? `organizations/:orgId/connectors/${vendor}/oauth/start`),
    UseGuards(AccessTokenGuard, PermissionsRESTGuard),
    ApiBearerAuth(),
    RequirePermissions(PermissionENUM.CONNECTOR_MANAGE),
    Throttle(opts.throttle ?? DEFAULT_OAUTH_START_THROTTLE),
    HttpCode(HttpStatus.OK),
    ApiOperation({ summary: opts.summary, description: opts.description }),
    ApiParam({ name: 'orgId', type: String, format: 'uuid' }),
    ApiOkResponse({ schema: { properties: { authorizeUrl: { type: 'string', format: 'uri' } }, required: ['authorizeUrl'] } }),
    ApiServiceUnavailableResponse({ description: opts.unavailableDescription }),
  );
}

export function OauthCallbackEndpoint(
  vendor: string,
  opts: {
    summary: string;
    description: string;
    extraQueries?: ReadonlyArray<{ name: string; required?: boolean }>;
    path?: string;
  },
): MethodDecorator {
  const extra = (opts.extraQueries ?? []).map((q) => ApiQuery({ name: q.name, type: String, required: q.required ?? false }));
  return applyDecorators(
    Get(opts.path ?? `connectors/${vendor}/oauth/callback`),
    Public(),
    ApiOperation({ summary: opts.summary, description: opts.description }),
    ApiQuery({ name: 'code', type: String, required: true }),
    ApiQuery({ name: 'state', type: String, required: true }),
    ...extra,
  );
}
