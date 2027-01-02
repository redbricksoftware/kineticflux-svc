import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { pathSegment } from '../../shared/http/pathSegment.js';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { Repository } from 'typeorm';
import { Organization, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { parseRetryAfterSeconds } from '../../shared/http/upstreamRetry.js';
import { BILLING_SECRET_PREFIX } from '../../secretRefs/secretRefNames.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { CreditLimitStateService } from './creditLimitState.service.js';
import { UsageMetersService } from './usageMeters.service.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';

/** How much of an answer of token-svc is logged. */
const LOGGED_BODY_MAX = 512;

const SYSTEM_ACTOR = 'token-svc-provisioner';

type SecretRefIds = { alertWebhookSecretRefId: string; billingWebhookSecretRefId: string };
const hasSecrets = (row: TokenWebhookConfig | null): row is TokenWebhookConfig & SecretRefIds => Boolean(row?.alertWebhookSecretRefId && row.billingWebhookSecretRefId);

/** `retryAfterMs` when token-svc refused only because of its rate limit. */
export type ProvisionResult = { done: boolean; retryAfterMs?: number };

function rateLimitOf(res: Response): { retryAfterMs?: number } {
  if (res.status !== 429) return {};
  return { retryAfterMs: (parseRetryAfterSeconds(Object.fromEntries(res.headers)) ?? 1) * 1000 };
}

export type ProvisionByOrgIdResult = 'provisioned' | 'org_not_found';

/**
 * Provisions a svc organization into token-svc by:
 *   1. Creating the org in token-svc via POST /v1/admin/organizations (idempotent — 409 is treated as "already exists").
 *   2. Generating two per-org HMAC secrets (alert + billing).
 *   3. Upserting a `TokenWebhookConfig` row so the secrets survive restarts.
 *   4. Calling token-svc `PUT /v1/admin/organizations/:id/webhooks` so
 *      token-svc knows where to POST and what secret to sign with.
 *   5. Making sure of the meters that svc counts on, and learning whether the org has
 *      credit limits (see `CreditLimitStateService`).
 *
 * Called fire-and-forget from `OrganizationService.create`. Failures are
 * logged but do NOT roll back the org row — TokenSvcProvisioningScheduler runs it again.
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
    private readonly meters: UsageMetersService,
    private readonly creditLimits: CreditLimitStateService,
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
   * Says whether token-svc has all of it now; TokenSvcProvisioningScheduler tries again if not.
   */
  async provisionOrg(org: Organization): Promise<ProvisionResult> {
    if (!isTokenSvcEnabled()) return { done: false };
    const orgId = org.organizationId;
    try {
      // Reuse existing secrets if already provisioned; only generate new ones on first provision.
      const existing = await this.configRepo.findOneBy({ organizationId: orgId });
      const { refs, created } = hasSecrets(existing) ? { refs: existing } : await this.createConfig(orgId);
      const alertWebhookSecret = created?.alert ?? (await this.secretRefService.resolve(orgId, refs.alertWebhookSecretRefId, SYSTEM_ACTOR));
      const billingWebhookSecret = created?.billing ?? (await this.secretRefService.resolve(orgId, refs.billingWebhookSecretRefId, SYSTEM_ACTOR));

      const adminKey = this.config.get<string>('TOKEN_SVC_ADMIN_KEY');
      if (!adminKey) {
        this.log.warn(`provisionOrg: TOKEN_SVC_ADMIN_KEY not set; skipping token-svc HTTP calls for org=${orgId}`);
        return { done: false };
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
        this.log.error(`provisionOrg: token-svc POST /organizations returned ${createRes.status} for org=${orgId}: ${cleanAndCut(body, LOGGED_BODY_MAX)}`);
        return { done: false, ...rateLimitOf(createRes) };
      }
      if (createRes.status === 409) {
        this.log.log(`provisionOrg: org=${orgId} already exists in token-svc, continuing to webhook update`);
      }

      // Before what can fail for long: token-svc takes no webhook address that is not public.
      await this.creditLimits.learn(orgId);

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
        this.log.error(`provisionOrg: token-svc PUT /webhooks returned ${webhookRes.status} for org=${orgId}: ${cleanAndCut(body, LOGGED_BODY_MAX)}`);
        return { done: false, ...rateLimitOf(webhookRes) };
      }
      await this.meters.ensure();

      // svc-34-F4: provisioning confirmed — write back tokenSvcOrgId so the
      // column reflects "provisioning complete" per the entity doc comment.
      await this.configRepo.update({ organizationId: orgId }, { tokenSvcOrgId: orgId });
      this.log.log(`provisionOrg: successfully provisioned token-svc for org=${orgId}`);
      return { done: true };
    } catch (err) {
      this.log.error(`provisionOrg: failed to provision token-svc for org=${orgId}: ${(err as Error).message}`);
      return { done: false };
    }
  }

  /**
   * Two random HMAC secrets in Vault and the row that names them, all or nothing: a
   * secret without the row held its fixed name, and every later try failed on that
   * name (svc-113-02). `tokenSvcOrgId` stays null until token-svc has confirmed.
   */
  private createConfig(orgId: string): Promise<{ refs: SecretRefIds; created?: { alert: string; billing: string } }> {
    const secret = (what: string) => ({ name: `${BILLING_SECRET_PREFIX}${what}-webhook-secret/${orgId}`, kind: SecretKindENUM.WEBHOOK_SECRET, value: randomBytes(32).toString('hex'), madeFor: SecretMadeForENUM.BILLING });
    const wanted = { alert: secret('alert'), billing: secret('billing') };
    return this.secretRefService.transactionWithNewSecrets(orgId, wanted, SYSTEM_ACTOR, async (em, secrets) => {
      // The try at creation and one from a request can run at the same time: one row, one pair of secrets.
      await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`token-webhook-config:${orgId}`]);
      const existing = await em.findOneBy(TokenWebhookConfig, { organizationId: orgId });
      if (hasSecrets(existing)) return { refs: existing };

      // What an earlier version left behind when it failed half way. Nothing refers to it.
      for (const { name } of Object.values(wanted)) {
        const left = await em.findOneBy(SecretRef, { organizationId: orgId, name, isActive: true });
        if (left) await this.secretRefService.markInactive(em, orgId, left.secretRefId, SYSTEM_ACTOR);
      }
      const [alert, billing] = [await secrets.create('alert'), await secrets.create('billing')];
      const refs = { alertWebhookSecretRefId: alert.ref.secretRefId, billingWebhookSecretRefId: billing.ref.secretRefId };
      // A row without secrets can be there from before migration 1780235888000; it is completed.
      await em.save(TokenWebhookConfig, { organizationId: orgId, tokenSvcOrgId: null, ...refs });
      return { refs, created: { alert: alert.value, billing: billing.value } };
    });
  }
}
