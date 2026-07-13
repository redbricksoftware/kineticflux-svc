import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../../auth/decorators/public.decorator.js';
import { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import { canonicalServerUrl, getPublicBaseUrl } from '../oauth.config.js';

/** The RFC 9728 OAuth 2.0 Protected Resource Metadata document shape — field names are the spec's, not ours. */
interface ProtectedResourceMetadataDocument {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
}

/**
 * RFC 9728 protected-resource-metadata discovery endpoint for a virtual MCP
 * server (spec D §4). Unauthenticated by design — an MCP client fetches this
 * BEFORE it has a token, to discover which authorization server issues tokens
 * for this resource.
 *
 * Route lives at ROOT (`@Public()`, no Nest global prefix — see main.ts) so
 * the well-known path matches RFC 9728 exactly: `/.well-known/oauth-protected-
 * resource/organizations/:orgId/mcp/:slug`. This is a DIFFERENT path from the
 * authorization-server metadata document (`/.well-known/oauth-authorization-
 * server`, owned by the express-mounted `mcpAuthRouter` — see mountOauth.ts);
 * the two never collide.
 */
@Public()
@ApiExcludeController() // discovery document, not part of the authenticated REST API surface
@Controller('.well-known/oauth-protected-resource')
export class ProtectedResourceMetadataController {
  constructor(private readonly serverLookup: McpServerLookupService) {}

  @Get('organizations/:orgId/mcp/:slug')
  async get(@Param('orgId') orgId: string, @Param('slug') slug: string): Promise<ProtectedResourceMetadataDocument> {
    const server = await this.serverLookup.findEnabled(orgId, slug);
    if (!server) {
      throw new NotFoundException('Unknown or disabled MCP server');
    }

    return {
      resource: canonicalServerUrl(orgId, slug),
      authorization_servers: [getPublicBaseUrl()],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    };
  }
}
