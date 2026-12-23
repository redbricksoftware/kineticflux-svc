import { pathSegment } from '../../shared/http/pathSegment.js';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { Organization, SecretMadeForENUM } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { BILLING_SECRET_PREFIX } from '../../secretRefs/secretRefNames.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';

export type ProvisionByOrgIdResult = 'provisioned' | 'org_not_found';

/**
 * Provisions a svc organization into token-svc by:
 *   1. Creating the org in token-svc via POST /v1/admin/organizations (idempotent — 409 is treated as "already exists").
 *   2. Generating two per-org HMAC secrets (alert + billing).
 *   3. Upserting a `TokenWebhookConfig` row so the secrets survive restarts.
 *   4. Calling token-svc `PUT /v1/admin/organizations/:id/webhooks` so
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
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    // W13 (PATTERN-CONFIG): use ConfigService so env reads participate in
    // NestJS config validation and fail-fast on missing vars.
    private readonly config: ConfigService,
    // svc-20-F3: store webhook signing secrets in Vault via SecretRefService
    // rather than as plaintext text columns.
    private readonly secretRefService: SecretRefService,
  ) {}

  /**
   * Looks up the org from svc DB and provisions it into token-svc.
   * Used for lazy provisioning when a proxy route discovers an org is not
   * known to token-svc (e.g., the create-time fire-and-forget call was lost
   * because token-svc was down or env was missing).
   *
   * Inherits `provisionOrg`'s no-throw guarantee — failures are logged.
   */
  async provisionByOrgId(orgId: string): Promise<ProvisionByOrgIdResult> {
    const org = await this.orgReadRepo.findOne({ where: { organizationId: orgId } });
    if (!org) return 'org_not_found';
    await this.provisionOrg(org);
    return 'provisioned';
  }

  /**
   * Provisions a newly created organization into token-svc.
   * Never throws — failures are logged so the caller (org create) is unaffected.
   */
  async provisionOrg(org: Organization): Promise<void> {
    const orgId = org.organizationId;
    try {
      // Reuse existing secrets if already provisioned; only generate new ones on first provision.
      let config = await this.configRepo.findOneBy({ organizationId: orgId });
      let alertWebhookSecret: string;
      let billingWebhookSecret: string;
      if (!config) {
        // svc-20-F3: store webhook signing secrets in Vault rather than as
        // plaintext text columns.  Generate two 32-byte random HMAC secrets,
        // write each to Vault via SecretRefService, then persist only the
        // secretRefId on the TokenWebhookConfig row.
        const alertPlaintext = randomBytes(32).toString('hex');
        const billingPlaintext = randomBytes(32).toString('hex');
        const SYSTEM_ACTOR = 'token-svc-provisioner';

        const alertRef = await this.secretRefService.create(orgId, { name: `${BILLING_SECRET_PREFIX}alert-webhook-secret/${orgId}`, kind: SecretKindENUM.WEBHOOK_SECRET, value: alertPlaintext, madeFor: SecretMadeForENUM.BILLING }, SYSTEM_ACTOR);
        const billingRef = await this.secretRefService.create(orgId, { name: `${BILLING_SECRET_PREFIX}billing-webhook-secret/${orgId}`, kind: SecretKindENUM.WEBHOOK_SECRET, value: billingPlaintext, madeFor: SecretMadeForENUM.BILLING }, SYSTEM_ACTOR);

        // svc-34-F4: set tokenSvcOrgId to null here (provisioning not yet
        // complete); we will write the confirmed id after a successful
        // PUT /webhooks, aligning the column with its doc comment.
        config = this.configRepo.create({
          organizationId: orgId,
          tokenSvcOrgId: null,
          alertWebhookSecretRefId: alertRef.secretRefId,
          billingWebhookSecretRefId: billingRef.secretRefId,
        });
        try {
          await this.configRepo.save(config);
        } catch (dbErr) {
          // W13: Surface DB-save failures distinctly so they are not silently
          // absorbed by the outer catch. A missing TokenWebhookConfig means
          // future lazy-provisions will regenerate different secrets each time.
          this.log.error(`provisionOrg: failed to persist TokenWebhookConfig for org=${orgId}`, { error: (dbErr as Error).message });
          throw dbErr;
        }

        alertWebhookSecret = alertPlaintext;
        billingWebhookSecret = billingPlaintext;
      } else {
        // Existing row: resolve secrets from Vault via secretRefIds.
        // Plaintext columns were dropped by migration 1780235888000.
        if (!config.alertWebhookSecretRefId || !config.billingWebhookSecretRefId) {
          this.log.error(`provisionOrg: TokenWebhookConfig for org=${orgId} has no secretRefIds — row may be from a failed provisioning; re-provision to create vault-backed secrets`);
          return;
        }
        alertWebhookSecret = await this.secretRefService.resolve(orgId, config.alertWebhookSecretRefId, 'token-svc-provisioner');
        billingWebhookSecret = await this.secretRefService.resolve(orgId, config.billingWebhookSecretRefId, 'token-svc-provisioner');
      }

      const adminKey = this.config.get<string>('TOKEN_SVC_ADMIN_KEY');
      if (!adminKey) {
        this.log.warn(`provisionOrg: TOKEN_SVC_ADMIN_KEY not set; skipping token-svc HTTP calls for org=${orgId}`);
        return;
      }

      const baseUrl = (this.config.get<string>('TOKEN_SVC_BASE_URL') ?? 'http://localhost:3001').replace(/\/$/, '');
      const callbackBase = (this.config.get<string>('TOKEN_SVC_CALLBACK_BASE_URL') ?? 'http://localhost:3000').replace(/\/$/, '');
      const headers = { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey };

      // Step 1: create the org record in token-svc. A 409 means the org already
      // exists (idempotent re-provision), so we skip the error and continue.
      const createRes = await fetch(`${baseUrl}/v1/admin/organizations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: orgId, name: org.name }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!createRes.ok && createRes.status !== 409) {
        const body = await createRes.text().catch(() => '');
        this.log.error(`provisionOrg: token-svc POST /organizations returned ${createRes.status} for org=${orgId}: ${body}`);
        return;
      }
      if (createRes.status === 409) {
        this.log.log(`provisionOrg: org=${orgId} already exists in token-svc, continuing to webhook update`);
      }

      // Step 2: register webhook endpoints and signing secrets.
      const webhookRes = await fetch(`${baseUrl}/v1/admin/organizations/${pathSegment('orgId', orgId)}/webhooks`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          alertWebhookUrl: `${callbackBase}/webhooks/token-svc/${orgId}/alert`,
          alertWebhookSecret,
          billingWebhookUrl: `${callbackBase}/webhooks/token-svc/${orgId}/billing`,
          billingWebhookSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!webhookRes.ok) {
        const body = await webhookRes.text().catch(() => '');
        this.log.error(`provisionOrg: token-svc PUT /webhooks returned ${webhookRes.status} for org=${orgId}: ${body}`);
      } else {
        // svc-34-F4: provisioning confirmed — write back tokenSvcOrgId so the
        // column reflects "provisioning complete" per the entity doc comment.
        await this.configRepo.update({ organizationId: orgId }, { tokenSvcOrgId: orgId });
        this.log.log(`provisionOrg: successfully provisioned token-svc for org=${orgId}`);
      }
    } catch (err) {
      this.log.error(`provisionOrg: failed to provision token-svc for org=${orgId}: ${(err as Error).message}`);
    }
  }
}
