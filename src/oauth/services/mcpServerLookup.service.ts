import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { parseCanonicalServerUrl } from '../oauth.config.js';

/**
 * Resolves a virtual MCP server (spec D §4) by org+slug or by its canonical
 * OAuth 2.1 resource URL. Read-only — every query goes through the read
 * replica; nothing here mutates state.
 */
@Injectable()
export class McpServerLookupService {
  constructor(
    @InjectRepository(McpServer, 'read')
    private readonly mcpServerRead: Repository<McpServer>,
  ) {}

  /** Looks up an enabled MCP server by its org-scoped slug. Disabled servers resolve to null. */
  async findEnabled(organizationId: string, slug: string): Promise<McpServer | null> {
    return this.mcpServerRead.findOne({ where: { organizationId, slug, isEnabled: true } });
  }

  /**
   * Resolves a `resource` parameter (RFC 8707) — typically the audience of an
   * incoming MCP OAuth token — back to the McpServer it names. Parses via
   * `parseCanonicalServerUrl` FIRST so a malformed/foreign URL never reaches
   * the repository at all.
   */
  async resolveResource(resourceUrl: string): Promise<McpServer | null> {
    const parsed = parseCanonicalServerUrl(resourceUrl);
    if (!parsed) return null;
    return this.findEnabled(parsed.organizationId, parsed.slug);
  }
}
