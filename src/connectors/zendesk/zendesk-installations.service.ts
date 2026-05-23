import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';

interface ZendeskTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

export const ZENDESK_OAUTH_CLIENT_ID = 'ZENDESK_OAUTH_CLIENT_ID';
export const ZENDESK_OAUTH_CLIENT_SECRET = 'ZENDESK_OAUTH_CLIENT_SECRET';

@Injectable()
export class ZendeskInstallationsService {
  private readonly logger = new Logger(ZendeskInstallationsService.name);

  constructor(
    @InjectRepository(ZendeskInstallation)
    private readonly write: Repository<ZendeskInstallation>,
    @InjectRepository(ZendeskInstallation, 'read')
    private readonly read: Repository<ZendeskInstallation>,
    private readonly events: KFEventEmitterV2,
    private readonly secrets: SecretRefService,
    @Inject(ZENDESK_OAUTH_CLIENT_ID) private readonly clientId: string,
    @Inject(ZENDESK_OAUTH_CLIENT_SECRET) private readonly clientSecret: string,
  ) {}

  async create(input: {
    organizationId: string;
    subdomain: string;
    accessTokenRefId: string;
    refreshTokenRefId: string;
    scopes: string;
    obtainedAt: Date;
  }): Promise<ZendeskInstallation> {
    const entity = this.write.create(input);
    const row = await this.write.save(entity);
    this.events.emit('connector.zendesk_installation.created', {
      installationId: row.zendeskInstallationId,
      organizationId: row.organizationId,
    });
    return row;
  }

  async findAllByOrg(
    organizationId: string,
    opts: { cursor?: string; limit?: number } = {},
  ): Promise<{ items: ZendeskInstallation[]; nextCursor: string | null }> {
    const limit = Math.min(opts.limit ?? 25, 100);
    const qb = this.read
      .createQueryBuilder('zi')
      .where('zi."organizationId" = :organizationId', { organizationId })
      .orderBy('zi."createdDate"', 'DESC')
      .limit(limit + 1);

    if (opts.cursor) {
      qb.andWhere('zi."createdDate" < :cursor', { cursor: opts.cursor });
    }

    const rows = await qb.getMany();
    const items = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit
        ? (items[items.length - 1].standardFields?.createdDate?.toISOString() ?? null)
        : null;

    return { items, nextCursor };
  }

  async findOneScoped(
    zendeskInstallationId: string,
    organizationId: string,
  ): Promise<ZendeskInstallation | null> {
    return this.read.findOne({ where: { zendeskInstallationId, organizationId } });
  }

  async deleteScoped(
    zendeskInstallationId: string,
    organizationId: string,
    actorUserId: string = 'system',
  ): Promise<void> {
    const row = await this.write.findOne({ where: { zendeskInstallationId, organizationId } });
    if (!row) throw new NotFoundException('Zendesk installation not found');

    // SF-2: Best-effort token revocation at Zendesk before invalidating the local secret.
    try {
      const accessToken = await this.secrets.resolve(row.organizationId, row.accessTokenRefId);
      await fetch(`https://${row.subdomain}.zendesk.com/oauth/tokens/${accessToken}`, {
        method: 'DELETE',
      });
    } catch (e) {
      this.logger.warn(
        `Zendesk vendor token revocation failed (continuing): ${(e as Error).message}`,
      );
    }

    await this.write.softRemove(row);

    // SF-2: Invalidate local SecretRefs — non-fatal if vault is unreachable.
    for (const refId of [row.accessTokenRefId, row.refreshTokenRefId]) {
      try {
        await this.secrets.softDelete(row.organizationId, refId, actorUserId);
      } catch (e) {
        this.logger.warn(
          `SecretRef softDelete failed for ${refId} (continuing): ${(e as Error).message}`,
        );
      }
    }

    this.events.emit('connector.zendesk_installation.deleted', {
      installationId: zendeskInstallationId,
      organizationId,
    });
  }

  /**
   * Resolve the current Zendesk OAuth access token + subdomain for a given installation.
   *
   * Cross-org lookup by PK is intentional — this is called exclusively via an
   * InternalRunnerGuard-gated endpoint. The `zendeskInstallationId` UUID is
   * unguessable. The dev-only MissingOrgFilterError guard will fire in dev; that
   * is accepted and documented because the runner has no org context at lookup time.
   *
   * See: memory feedback_org-filter-guard-pk-lookup-anti-pattern
   */
  async resolveAccessToken(
    zendeskInstallationId: string,
  ): Promise<{ subdomain: string; accessToken: string }> {
    const row = await this.write.findOne({ where: { zendeskInstallationId } });
    if (!row) throw new NotFoundException('Zendesk installation not found');
    const accessToken = await this.secrets.resolve(row.organizationId, row.accessTokenRefId);
    return { subdomain: row.subdomain, accessToken };
  }

  /**
   * Refresh the Zendesk OAuth access token for a given installation.
   *
   * Cross-org lookup by PK is intentional here — this method is called
   * exclusively via an InternalRunnerGuard-gated endpoint. The caller is the
   * runner service principal (not a user), and the `zendeskInstallationId` UUID
   * is unguessable by an attacker. The dev-only MissingOrgFilterError guard
   * will fire on this method in development; that is accepted and documented
   * because the runner has no org context at token-refresh time.
   *
   * See: memory feedback_org-filter-guard-pk-lookup-anti-pattern
   */
  async refresh(zendeskInstallationId: string): Promise<{ accessToken: string }> {
    const row = await this.write.findOne({ where: { zendeskInstallationId } });
    if (!row) throw new NotFoundException('Zendesk installation not found');

    // Resolve the current refresh token from Vault via SecretRefService.
    const refreshToken = await this.secrets.resolve(row.organizationId, row.refreshTokenRefId);

    // Call Zendesk's token endpoint with grant_type=refresh_token.
    const response = await fetch(
      `https://${row.subdomain}.zendesk.com/oauth/tokens`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }),
      },
    );

    if (!response.ok) {
      throw new Error(`Zendesk token refresh failed: HTTP ${response.status}`);
    }

    const body = (await response.json()) as ZendeskTokenResponse;
    if (!body.access_token) {
      throw new Error(`Zendesk token refresh failed: no access_token in response`);
    }

    // Persist the new access token as a fresh SecretRef.
    const newAccessRef = await this.secrets.create(
      row.organizationId,
      {
        name: `Zendesk access token — ${row.subdomain} (refreshed)`,
        kind: SecretKindENUM.OAUTH_TOKEN,
        value: body.access_token,
      },
      // actor: system/runner principal — use a sentinel value
      'system',
    );

    // Capture old ref IDs before we overwrite them — needed for SF-2 invalidation.
    const oldAccessTokenRefId = row.accessTokenRefId;
    const oldRefreshTokenRefId = row.refreshTokenRefId;

    // Optionally rotate the refresh token if Zendesk issued a new one.
    let newRefreshTokenRefId: string | undefined;
    if (body.refresh_token) {
      const newRefreshRef = await this.secrets.create(
        row.organizationId,
        {
          name: `Zendesk refresh token — ${row.subdomain} (rotated)`,
          kind: SecretKindENUM.OAUTH_TOKEN,
          value: body.refresh_token,
        },
        'system',
      );
      newRefreshTokenRefId = newRefreshRef.secretRefId;
    }

    await this.write.update(
      { zendeskInstallationId },
      {
        accessTokenRefId: newAccessRef.secretRefId,
        ...(newRefreshTokenRefId ? { refreshTokenRefId: newRefreshTokenRefId } : {}),
        lastRefreshedAt: new Date(),
      },
    );

    // SF-2: Invalidate the old SecretRefs now that the row points at the new ones.
    // Always invalidate the old access token. Only invalidate old refresh token
    // if Zendesk rotated it (i.e. a new refresh token was issued).
    const refsToInvalidate = [oldAccessTokenRefId];
    if (newRefreshTokenRefId) {
      refsToInvalidate.push(oldRefreshTokenRefId);
    }
    for (const refId of refsToInvalidate) {
      try {
        await this.secrets.softDelete(row.organizationId, refId, 'system');
      } catch (e) {
        this.logger.warn(
          `SecretRef softDelete failed for ${refId} after refresh (continuing): ${(e as Error).message}`,
        );
      }
    }

    this.events.emit('connector.zendesk_installation.refreshed', {
      installationId: zendeskInstallationId,
    });

    return { accessToken: body.access_token };
  }
}
