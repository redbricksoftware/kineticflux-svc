import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, type Repository } from 'typeorm';
import type { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { CapabilityFloorDTO, ModelCapabilityDTO, TierCandidateDTO } from '@kineticflux/shared-dto/tiers/index';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { CreateTierRoutingDTO, TierCheckDTO, TierProblemCode, TierProblemDTO, TierWarningDTO, UpdateTierRoutingDTO } from '../dto/tierRouting.dto.js';
import { TierRouting } from '../entities/tier-routing.entity.js';
import { TIER_PROVIDERS } from '../platformKeys.js';
import { LATEST_FIRST, type PublishedCandidate } from '../tierAvailability.js';
import { PlatformLlmCredentialService } from './platform-llm-credential.service.js';

/** As far as it is read here, what the token service says about a model in its catalog. */
type CatalogModel = ModelCapabilityDTO & { slug: string; isActive: boolean; retiredAt: string | null };

/** With the draft as it is now, null when it is gone. */
const draftChanged = (current: TierRouting | null) => new ConflictException({ code: 'TIER_DRAFT_CHANGED', message: 'This draft was changed meanwhile. Nothing was saved or published: look at it again.', current });

const notADraft = (row: TierRouting) => new ConflictException({ code: 'TIER_NOT_A_DRAFT', message: `The tier ${row.tierKey} ${row.version} is published and cannot be changed: create another version.` });

const notFound = () => new NotFoundException('Tier version not found');

/** What of the floor a model does not reach, in words. */
export function belowFloor(cap: ModelCapabilityDTO, floor: CapabilityFloorDTO): string | null {
  // The catalog has 0 for a model that nobody described. No prompt fits into that, so every call would be refused.
  if (cap.maxContextTokens <= 0) return 'its context window is not known';
  if (cap.maxContextTokens < floor.minContextTokens) return `a context window of ${cap.maxContextTokens} tokens is below the floor of ${floor.minContextTokens}`;
  if (floor.requiresToolCalling && !cap.supportsToolCalling) return 'no tool calling';
  if (floor.requiresStructuredOutput && !cap.supportsStructuredOutput) return 'no structured output';
  if (floor.requiresStreaming && !cap.supportsStreaming) return 'no streaming';
  if (floor.requiresVision && !cap.supportsVision) return 'no vision';
  return null;
}

/**
 * The versions of the capability tiers: drafts, publishing, and which one a run takes. The catalog of the
 * token service is asked only while a version is checked; everything else is in the database here.
 */
@Injectable()
export class TierRoutingService {
  constructor(
    @InjectRepository(TierRouting) private readonly repo: Repository<TierRouting>,
    @InjectRepository(TierRouting, 'read') private readonly repoRead: Repository<TierRouting>,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly keys: PlatformLlmCredentialService,
  ) {}

  async createDraft({ tierKey, version, candidates, capabilityFloor, slaProfile }: CreateTierRoutingDTO): Promise<TierRouting> {
    try {
      return await this.repo.save(this.repo.create({ tierKey, version, candidates, capabilityFloor, slaProfile, status: 'DRAFT', publishedAt: null, publishedByUserId: null }));
    } catch (err) {
      if (!(err instanceof QueryFailedError) || (err.driverError as { code?: string }).code !== '23505') throw err;
      throw new ConflictException({ code: 'TIER_VERSION_EXISTS', message: `The tier ${tierKey} ${version} already exists: edit or delete its draft, or use another version.` });
    }
  }

  /** From the primary: the one who saved a draft looks at the list next, and names its revision. */
  listDrafts(): Promise<TierRouting[]> {
    return this.repo.find({ where: { status: 'DRAFT' }, order: { createdAt: 'DESC', id: 'DESC' } });
  }

  /** Every published version of every tier, the latest one first. */
  listPublished(): Promise<TierRouting[]> {
    return this.repoRead.find({ where: { status: 'PUBLISHED' }, order: LATEST_FIRST });
  }

  async updateDraft(id: string, { candidates, capabilityFloor, slaProfile, expectedRevision }: UpdateTierRoutingDTO): Promise<TierRouting> {
    const patch = Object.fromEntries(Object.entries({ candidates, capabilityFloor, slaProfile }).filter(([, value]) => value !== undefined));
    const seen = { id, status: 'DRAFT' as const, ...(expectedRevision === undefined ? {} : { revision: expectedRevision }) };
    // One transaction, so that the answer is what this save wrote, with its revision.
    return this.repo.manager.transaction(async (em) => {
      const repo = em.getRepository(TierRouting);
      const done = Object.keys(patch).length > 0 ? (await repo.update(seen, patch)).affected : await repo.countBy(seen);
      const row = await this.draft(id, repo);
      if (!done && expectedRevision !== undefined) throw draftChanged(row);
      return row;
    });
  }

  /** Says what is gone: afterwards nobody can look it up. */
  async deleteDraft(id: string): Promise<Pick<TierRouting, 'id' | 'tierKey' | 'version'>> {
    const { tierKey, version } = await this.draft(id);
    if (!(await this.repo.delete({ id, status: 'DRAFT' })).affected) await this.draft(id);
    return { id, tierKey, version };
  }

  private async draft(id: string, repo = this.repo): Promise<TierRouting> {
    const row = await repo.findOneBy({ id });
    if (!row) throw notFound();
    if (row.status !== 'DRAFT') throw notADraft(row);
    return row;
  }

  /** What would keep a version from being published, also for one that is: a key can be taken away later. */
  async check(id: string): Promise<TierCheckDTO> {
    const row = await this.repo.findOneBy({ id });
    if (!row) throw notFound();
    const { problems, warnings } = await this.examine(row);
    return { problems, warnings };
  }

  /**
   * One candidate is enough: an installation may have the key of one vendor only. Nobody takes over then,
   * and the answer says so.
   */
  async publish(id: string, publishedByUserId: string, expectedRevision?: number): Promise<{ row: TierRouting; warnings: TierWarningDTO[] }> {
    const checked = await this.draft(id);
    // From here on publishAsChecked holds it to this revision, under the lock.
    if (expectedRevision !== undefined && checked.revision !== expectedRevision) throw draftChanged(checked);
    const { problems, warnings, candidates } = await this.examine(checked);
    if (problems.length > 0) {
      const message = `The tier ${checked.tierKey} ${checked.version} was not published. ${problems.map((problem) => problem.message).join(' ')}`;
      throw new BadRequestException({ code: 'TIER_NOT_PUBLISHABLE', message, problems });
    }
    return { row: await this.publishAsChecked(checked, candidates, publishedByUserId), warnings };
  }

  /** Only what was checked: the draft can have been edited, published or deleted meanwhile. */
  private publishAsChecked(checked: TierRouting, candidates: PublishedCandidate[], publishedByUserId: string): Promise<TierRouting> {
    return this.repo.manager.transaction(async (em) => {
      const row = await em.findOne(TierRouting, { where: { id: checked.id }, lock: { mode: 'pessimistic_write' } });
      if (!row || !isDeepStrictEqual(row, checked)) throw draftChanged(row);
      return em.save(TierRouting, Object.assign(row, { candidates, status: 'PUBLISHED' as const, publishedAt: new Date(), publishedByUserId }));
    });
  }

  /** The version that a run takes: the pinned one, or the latest. */
  async findPublished(tierKey: TierKeyENUM, version?: string): Promise<TierRouting | null> {
    return findWithReplicaFallback('tier_routing', this.repoRead, this.repo, (repo) => repo.findOne({ where: { tierKey, status: 'PUBLISHED', ...(version === undefined ? {} : { version }) }, order: LATEST_FIRST }));
  }

  private async examine({ candidates, capabilityFloor }: TierRouting): Promise<TierCheckDTO & { candidates: PublishedCandidate[] }> {
    const providers = [...new Set(candidates.map(({ provider }) => provider))];
    const catalog = new Map(
      await Promise.all(
        providers
          .filter((provider) => TIER_PROVIDERS.includes(provider))
          .map(async (llm) => {
            const { items } = await this.tokenSvc.adminGet<{ items: CatalogModel[] }>('/v1/catalog/models', { llm });
            return [llm, new Map(items.map((model) => [model.slug, model]))] as const;
          }),
      ),
    );

    const problems: TierProblemDTO[] = [];
    const checked: PublishedCandidate[] = [];
    for (const { provider, modelSlug, config } of candidates) {
      const refuse = (code: TierProblemCode, message: string) => problems.push({ code, provider, modelSlug, message });
      const missing = this.keys.missingFor(provider);
      if (missing === null) {
        refuse('TIER_PROVIDER_NOT_SUPPORTED', `${provider}: a tier can use ${TIER_PROVIDERS.join(', ')}.`);
        continue;
      }
      if (missing.length > 0) refuse('TIER_KEY_MISSING', `${provider}/${modelSlug}: this installation has no key for ${provider}. Set ${missing.join(', ')} for svc and restart it.`);
      const model = catalog.get(provider)?.get(modelSlug);
      if (!model) {
        refuse('TIER_MODEL_UNKNOWN', `${provider}/${modelSlug} is not in the catalog of the token service.`);
        continue;
      }
      if (!model.isActive || model.retiredAt) refuse('TIER_MODEL_RETIRED', `${provider}/${modelSlug} is retired.`);
      const { maxContextTokens, supportsToolCalling, supportsStructuredOutput, supportsStreaming, supportsVision } = model;
      const capabilities = { maxContextTokens, supportsToolCalling, supportsStructuredOutput, supportsStreaming, supportsVision };
      const short = belowFloor(capabilities, capabilityFloor);
      if (short) refuse('TIER_MODEL_BELOW_FLOOR', `${provider}/${modelSlug} is below the floor of the tier: ${short}.`);
      const candidate: TierCandidateDTO = { provider, modelSlug, ...(config === undefined ? {} : { config }) };
      checked.push({ ...candidate, capabilities });
    }

    const warnings: TierWarningDTO[] =
      providers.length > 1 ? [] : [{ code: 'TIER_NO_FALLBACK', message: `All models of this tier are of ${providers.join()}. When ${providers.join()} is down or refuses the key, no other one takes over and the step fails.` }];
    return { problems, warnings, candidates: checked };
  }
}
