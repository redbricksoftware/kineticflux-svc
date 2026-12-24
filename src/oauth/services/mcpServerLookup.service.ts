import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type FindOptionsWhere, Repository } from 'typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { parseCanonicalServerUrl } from '../oauth.config.js';

/**
 * Resolves a virtual MCP server (spec D §4) by org+slug or by its canonical
 * OAuth 2.1 resource URL. Read-only — reads from the primary (writer) connection
 * so disabling a server or deleting an org takes effect immediately; nothing here
 * mutates state. The servers of a deleted organization are not found, so its
 * clients get no token and the tokens they have open nothing. (svc-962-04)
 */
@Injectable()
export class McpServerLookupService {
  constructor(
    @InjectRepository(McpServer)
    private readonly mcpServerRepo: Repository<McpServer>,
  ) {}

  /** Looks up an enabled MCP server by its org-scoped slug. Disabled servers resolve to null. */
  async findEnabled(organizationId: string, slug: string): Promise<McpServer | null> {
    return this.find({ organizationId, slug, isEnabled: true });
  }

  /**
   * Resolves a server by its id within an org — used by the client_credentials
   * branch to recover the `slug` bound to a confidential client (whose row
   * carries `mcpServerId` + `organizationId` but not the slug) so it can build
   * the token `aud` / validate an RFC 8707 `resource`. Scoped by
   * `organizationId` (not a bare PK lookup) so the dev org-filter guard is
   * satisfied. Returns the row regardless of `isEnabled` — enablement is
   * re-checked at resource time by the Task 11 guard, not at mint time.
   */
  async findByIdInOrg(mcpServerId: string, organizationId: string): Promise<McpServer | null> {
    return this.find({ mcpServerId, organizationId });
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

  private find(where: FindOptionsWhere<McpServer>): Promise<McpServer | null> {
    return this.mcpServerRepo.createQueryBuilder('s').innerJoin('s.organization', 'o').where(where).getOne(); // joins no deleted one
  }
}
