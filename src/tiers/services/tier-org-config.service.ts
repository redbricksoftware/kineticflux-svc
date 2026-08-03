import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Organization, TierOrgConfig, TierOrgConfigViewDTO, UpdateTierOrgConfigDTO } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TIER_CONFIG_EVENTS } from '../events/tier-config.events.js';
import { ProviderAllowlistService } from './provider-allowlist.service.js';

@Injectable()
export class TierOrgConfigService {
  constructor(
    @InjectRepository(TierOrgConfig) private readonly repo: Repository<TierOrgConfig>,
    @InjectRepository(TierOrgConfig, 'read') private readonly repoRead: Repository<TierOrgConfig>,
    @InjectRepository(Organization, 'read') private readonly organizationRepoRead: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
    private readonly providerAllowlist: ProviderAllowlistService,
  ) {}

  private toView(cfg: TierOrgConfig | null): TierOrgConfigViewDTO {
    return {
      providerAllowlist: cfg?.providerAllowlist ?? [],
      modelDisclosure: cfg?.modelDisclosure ?? false,
      updatedAt: cfg?.standardFields?.updatedDate instanceof Date ? cfg.standardFields.updatedDate.toISOString() : null,
    };
  }

  /** Returns the effective tier policy for an org. No row yet = platform defaults (empty allowlist, disclosure off). */
  async getForOrg(organizationId: string): Promise<TierOrgConfigViewDTO> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    const cfg = await this.repoRead.findOne({ where: { organizationId } });
    return this.toView(cfg);
  }

  async update(organizationId: string, patch: UpdateTierOrgConfigDTO, actorUserId: string): Promise<TierOrgConfigViewDTO> {
    // SEC-B-03 (security review, Flux B Task 21): enforced here — not in the
    // controller — so the >=2/no-starve invariant travels with every write
    // path, not just the one route that happens to call it today.
    if (patch.providerAllowlist !== undefined) {
      await this.providerAllowlist.assertChangeKeepsCoverage(patch.providerAllowlist);
    }

    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);

    // SVC-SEC-121: this is a read-modify-WRITE of a security control
    // (`providerAllowlist`), so the merge base must NOT come from the read
    // replica. Under replica lag a disclosure-only PATCH would re-save a stale
    // `providerAllowlist` — silently reverting a just-tightened allowlist, or
    // widening it back to `[]` (= every provider eligible) — and
    // ORG_CONFIG_UPDATED would then fire with the clobbered values, so the
    // audit trail looks legitimate. The merge base is read from the WRITER
    // (the one sanctioned exception to the read-replica rule), inside a
    // transaction under a `pessimistic_write` row lock so a concurrent PATCH
    // cannot interleave its own read→save between ours either.
    //
    // Residual: two concurrent FIRST writes for an org with no row yet have
    // nothing to lock, so one loses the PK race and surfaces a unique-violation
    // 500. That is loud and never silently widens the control — the opposite of
    // the failure this fix removes.
    const saved = await this.repo.manager.transaction(async (em) => {
      const existing = await em.findOne(TierOrgConfig, {
        where: { organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      return em.save(TierOrgConfig, {
        ...existing,
        organizationId,
        providerAllowlist: patch.providerAllowlist ?? existing?.providerAllowlist ?? [],
        modelDisclosure: patch.modelDisclosure ?? existing?.modelDisclosure ?? false,
        updatedByUserId: actorUserId,
      } as TierOrgConfig);
    });

    this.events.emit(TIER_CONFIG_EVENTS.ORG_CONFIG_UPDATED, {
      organizationId,
      providerAllowlist: saved.providerAllowlist,
      modelDisclosure: saved.modelDisclosure,
      updatedByUserId: actorUserId,
    });

    return this.toView(saved);
  }
}
