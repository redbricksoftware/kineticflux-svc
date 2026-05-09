import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity';

/**
 * Provisions a svc organization into token-svc by:
 *   1. Generating two per-org HMAC secrets (alert + billing).
 *   2. Upserting a `TokenWebhookConfig` row so the secrets survive.
 *   3. Calling token-svc `PUT /v1/admin/organizations/:id/webhooks` so
 *      token-svc knows where to POST and what secret to sign with.
 *
 * Called fire-and-forget from `OrganizationService.create`. Failures are
 * logged but do NOT roll back the org row — provisioning can be re-run later.
 */
@Injectable()
export class TokenSvcProvisioningService {
  private readonly log = new Logger(TokenSvcProvisioningService.name);

  constructor(
    @InjectRepository(TokenWebhookConfig)
    private readonly configRepo: Repository<TokenWebhookConfig>,
  ) {}

  /**
   * Provisions webhook configuration for a newly created organization.
   * Never throws — failures are logged so the caller (org create) is unaffected.
   */
  async provisionOrg(org: Organization): Promise<void> {
    const orgId = org.organizationId;
    try {
      const alertWebhookSecret = randomBytes(32).toString('hex');
      const billingWebhookSecret = randomBytes(32).toString('hex');

      // Persist secrets first so we can verify webhooks even if the HTTP call
      // to token-svc fails this time. An upsert is used for idempotency in
      // case provisionOrg is ever called again for the same org.
      await this.configRepo.upsert(
        [
          {
            organizationId: orgId,
            tokenSvcOrgId: orgId, // token-svc uses svc's orgId as its org identifier
            alertWebhookSecret,
            billingWebhookSecret,
          },
        ],
        { conflictPaths: ['organizationId'], skipUpdateIfNoValuesChanged: false },
      );

      const adminKey = process.env.TOKEN_SVC_ADMIN_KEY;
      if (!adminKey) {
        this.log.warn(`provisionOrg: TOKEN_SVC_ADMIN_KEY not set; skipping token-svc HTTP call for org=${orgId}`);
        return;
      }

      const baseUrl = (process.env.TOKEN_SVC_BASE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
      const callbackBase = (process.env.TOKEN_SVC_CALLBACK_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');

      const alertWebhookUrl = `${callbackBase}/webhooks/token-svc/${orgId}/alert`;
      const billingWebhookUrl = `${callbackBase}/webhooks/token-svc/${orgId}/billing`;

      const response = await fetch(`${baseUrl}/v1/admin/organizations/${orgId}/webhooks`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Admin-Key': adminKey,
        },
        body: JSON.stringify({
          alertWebhookUrl,
          alertWebhookSecret,
          billingWebhookUrl,
          billingWebhookSecret,
        }),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        this.log.error(
          `provisionOrg: token-svc PUT /webhooks returned ${response.status} for org=${orgId}: ${body}`,
        );
      } else {
        this.log.log(`provisionOrg: registered webhooks with token-svc for org=${orgId}`);
      }
    } catch (err) {
      this.log.error(
        `provisionOrg: failed to provision token-svc for org=${orgId}: ${(err as Error).message}`,
      );
    }
  }
}
