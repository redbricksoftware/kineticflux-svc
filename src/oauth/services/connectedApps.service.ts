import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { OAUTH_EVENTS } from '../events/oauth.events.js';
import { OauthAuditService } from './oauthAudit.service.js';

/** Whose connections a caller may see and cut off: their own, or those made to one organization. */
export type ConnectedAppsScope = { userId: string } | { organizationId: string; userId?: string };

export interface ConnectedApp {
  consentGrantId: string;
  clientId: string;
  /** The name the app gave itself when it registered. It is not verified. */
  clientName: string;
  organizationId: string;
  organizationName: string;
  mcpServerId: string;
  serverName: string;
  serverSlug: string;
  scopes: string[];
  grantedAt: string;
  user: { userId: string; emailOrUserName: string; name: string };
}

export interface ConnectedAppsPage {
  items: ConnectedApp[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * The apps people connected to the organization's MCP servers, and how to cut
 * one off (svc-071-01, ruling D18).
 *
 * The consent row in Postgres is the one authority. The resource guard reads it
 * on every request and the token endpoint reads it before and after it issues
 * anything, both from the primary, so a revocation needs no message to the
 * other servers and works while Redis is down.
 *
 * Every query here uses the primary too: a list that still shows an app the
 * user just revoked would look like the button did nothing.
 */
@Injectable()
export class ConnectedAppsService {
  constructor(
    @InjectRepository(OAuthConsentGrant) private readonly grants: Repository<OAuthConsentGrant>,
    private readonly audit: OauthAuditService,
  ) {}

  async list(scope: ConnectedAppsScope, page: { limit: number; offset: number }): Promise<ConnectedAppsPage> {
    const [grants, total] = await this.grants.findAndCount({
      where: { ...scope, revokedAt: IsNull() },
      relations: { client: true, mcpServer: true, user: true },
      select: {
        client: { clientId: true, clientName: true },
        mcpServer: { mcpServerId: true, name: true, slug: true },
        user: { userId: true, emailOrUserName: true, name: true },
      },
      order: { grantedAt: 'DESC', consentGrantId: 'DESC' },
      take: page.limit,
      skip: page.offset,
      comment: '@cross-org: a user sees their own connections in every organization',
    });
    const names = await this.organizationNames(grants.map((g) => g.organizationId));
    const items = grants.map((g) => ({
      consentGrantId: g.consentGrantId,
      clientId: g.clientId,
      clientName: g.client.clientName,
      organizationId: g.organizationId,
      organizationName: names.get(g.organizationId) ?? '',
      mcpServerId: g.mcpServerId,
      serverName: g.mcpServer.name,
      serverSlug: g.mcpServer.slug,
      scopes: g.scopes,
      grantedAt: g.grantedAt.toISOString(),
      user: { userId: g.user.userId, emailOrUserName: g.user.emailOrUserName, name: g.user.name },
    }));
    return { items, total, ...page };
  }

  /**
   * Cuts off one connected app: no access token issued under this consent, no
   * refresh token and no unused authorization code works after this returns.
   * Repeating it is harmless. A consent outside the caller's scope is a 404.
   */
  async revoke(scope: ConnectedAppsScope, consentGrantId: string, actorUserId: string): Promise<void> {
    const revoked = await this.grants.manager.transaction(async (em) => {
      // The consent row first, then the tokens. OAuthAuthorizationService.consentInForce relies on that order.
      const grant = await em.findOne(OAuthConsentGrant, {
        where: { ...scope, consentGrantId },
        lock: { mode: 'pessimistic_write' },
        comment: '@cross-org: a user revokes their own connection in any organization',
      });
      if (!grant) throw new NotFoundException('This connected app was not found.');
      if (grant.revokedAt) return null;
      const { userId, clientId, mcpServerId, organizationId } = grant;
      await em.update(OAuthConsentGrant, { consentGrantId, organizationId }, { revokedAt: () => 'now()' });
      await em.delete(OAuthRefreshToken, { userId, clientId, mcpServerId, organizationId });
      await em.delete(OAuthAuthorizationCode, { userId, clientId, mcpServerId, organizationId });
      return { userId, clientId, mcpServerId, organizationId };
    });
    if (revoked) this.audit.record(OAUTH_EVENTS.CONSENT_REVOKED, { consentGrantId, ...revoked, actorUserId });
  }

  private async organizationNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const orgs = await this.grants.manager
      .createQueryBuilder(Organization, 'o')
      .select(['o.organizationId', 'o.name'])
      .where('o.organizationId IN (:...ids)', { ids: [...new Set(ids)] })
      .getMany();
    return new Map(orgs.map((o) => [o.organizationId, o.name]));
  }
}
