import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Category, Flow, FlowVersion, MyCommunityTemplateRowDTO, PublishCommunityTemplateDTO, Template, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_ARCHIVED, TEMPLATE_COMMUNITY_PUBLISHED, type CommunityTemplatePublishedPayload } from '../events/template.events.js';
import { applyBlanking } from './templateBlanking.js';
import { loadOrgFlowGraph } from './templateGraphSource.js';
import { rethrowIfNameCollision } from './templateNameCollision.js';

/**
 * Publisher-facing surface for COMMUNITY-scope templates (community-templates
 * Task 6, spec 2026-07-04-community-templates-design.md §4): publish a new
 * community template, stage/re-run an update, unpublish (archive), and list
 * the caller's own community rows across every review status.
 *
 * The catalog list/detail (cross-org, attribution-safe) and report/rating
 * routes land on the same controller in Tasks 7-8; this service owns only
 * the publisher-side mutation paths, all org-scoped by construction (every
 * lookup carries `{ organizationId, scope: COMMUNITY }` — no @cross-org
 * marker needed here).
 */
@Injectable()
export class CommunityTemplateService {
  constructor(
    @InjectRepository(Template)
    private readonly templateWrite: Repository<Template>,
    @InjectRepository(Template, 'read')
    private readonly templateRead: Repository<Template>,
    @InjectRepository(Flow, 'read')
    private readonly flowRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionRead: Repository<FlowVersion>,
    @InjectRepository(Category, 'read')
    private readonly categoryRead: Repository<Category>,
    private readonly events: KFEventEmitterV2,
  ) {}

  // ─── publish ─────────────────────────────────────────────────────────────

  /**
   * First publish of a flow as a community template. Inserts a SCANNING row
   * and emits `template.community_published` (mode INITIAL) so the Task 5
   * scan pipeline picks it up.
   *
   * Blanking is fail-closed (spec §4.1): applyBlanking runs BEFORE any row is
   * written — a throw here aborts the whole publish with no save, no event.
   */
  async publish(orgId: string, userId: string, dto: PublishCommunityTemplateDTO): Promise<Template> {
    const { nodes, edges } = await loadOrgFlowGraph(this.flowRead, this.flowVersionRead, dto.sourceFlowId, orgId);
    const blanked = applyBlanking(nodes, dto.blankedFields ?? []);
    const categories = await this.loadCategories(dto.categoryIds ?? []);

    let saved: Template;
    try {
      saved = await this.templateWrite.save({
        scope: TemplateScopeENUM.COMMUNITY,
        organizationId: orgId,
        name: dto.name,
        description: dto.description ?? null,
        icon: dto.icon ?? null,
        gradient: dto.gradient ?? null,
        nodes: blanked,
        edges,
        categories,
        createdBy: userId,
        publishedByUserId: userId,
        attribution: dto.attribution,
        reviewStatus: TemplateReviewStatusENUM.SCANNING,
        reviewNote: null,
        sourceFlowId: dto.sourceFlowId,
      });
    } catch (err) {
      rethrowIfNameCollision(err);
      throw err;
    }

    await this.events.sendMessage(TEMPLATE_COMMUNITY_PUBLISHED, {
      templateId: saved.templateId,
      organizationId: orgId,
      mode: 'INITIAL',
    } satisfies CommunityTemplatePublishedPayload);

    return saved;
  }

  // ─── publishUpdate ───────────────────────────────────────────────────────

  /**
   * Publisher-initiated update to an existing community template.
   *
   * - LIVE row: stages the new (blanked) graph on `pendingNodes`/`pendingEdges`
   *   and sets `pendingReviewStatus=SCANNING` — the old graph stays LIVE and
   *   visible in the catalog until the new one clears scan/review (spec §4,
   *   "publisher update path"). Metadata (name/description/icon/gradient) and
   *   categories/attribution — none of which need re-scanning — apply
   *   immediately; there is no staging column for them.
   * - REJECTED row: no live graph to protect, so this is a full in-place
   *   republish — the PRIMARY nodes/edges/metadata are replaced directly and
   *   the row re-enters SCANNING with reviewNote/scanVerdict cleared.
   * - Any other state (ARCHIVED/unpublished, already SCANNING, or a pending
   *   update already staged) is rejected with 409 — only one update may be
   *   in flight at a time, and an unpublished row must be republished (not
   *   updated) first.
   * - `categoryIds` is optional on the DTO; when omitted the row's existing
   *   categories are preserved (only replaced when explicitly supplied) —
   *   an omitted list must never silently wipe them.
   */
  async publishUpdate(orgId: string, userId: string, templateId: string, dto: PublishCommunityTemplateDTO): Promise<Template> {
    const template = await this.templateWrite.findOne({
      where: { templateId, organizationId: orgId, scope: TemplateScopeENUM.COMMUNITY },
      relations: { categories: true },
    });
    if (!template) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }

    if (template.status === TemplateStatusENUM.ARCHIVED) {
      throw new ConflictException('Cannot update an unpublished (archived) community template — republish it first');
    }
    if (template.reviewStatus === TemplateReviewStatusENUM.SCANNING || template.pendingReviewStatus !== null) {
      throw new ConflictException('An update is already in progress for this community template');
    }
    const isRejected = template.reviewStatus === TemplateReviewStatusENUM.REJECTED;
    if (!isRejected && template.reviewStatus !== TemplateReviewStatusENUM.LIVE) {
      throw new ConflictException(`Cannot publish an update while reviewStatus is ${String(template.reviewStatus)}`);
    }

    const { nodes, edges } = await loadOrgFlowGraph(this.flowRead, this.flowVersionRead, dto.sourceFlowId, orgId);
    const blanked = applyBlanking(nodes, dto.blankedFields ?? []);
    // categoryIds is @IsOptional() — an omitted list means "leave categories alone",
    // not "clear them". Only replace when the publisher explicitly sent a list
    // (mirrors TemplateService.updateFromSource's identical guard).
    const categories = dto.categoryIds !== undefined ? await this.loadCategories(dto.categoryIds) : template.categories;

    template.name = dto.name;
    template.description = dto.description ?? null;
    template.icon = dto.icon ?? null;
    template.gradient = dto.gradient ?? null;
    template.categories = categories;
    template.attribution = dto.attribution;
    template.updatedBy = userId;

    const mode: CommunityTemplatePublishedPayload['mode'] = isRejected ? 'INITIAL' : 'UPDATE';
    if (isRejected) {
      // Full republish in place: no live graph to protect.
      template.nodes = blanked;
      template.edges = edges;
      template.sourceFlowId = dto.sourceFlowId;
      template.reviewStatus = TemplateReviewStatusENUM.SCANNING;
      template.reviewNote = null;
      template.scanVerdict = null;
    } else {
      // LIVE: stage the update; the old graph stays live until the new one clears scan/review.
      template.pendingNodes = blanked;
      template.pendingEdges = edges;
      template.pendingReviewStatus = TemplateReviewStatusENUM.SCANNING;
      template.pendingScanVerdict = null;
    }

    let saved: Template;
    try {
      saved = await this.templateWrite.save(template);
    } catch (err) {
      rethrowIfNameCollision(err);
      throw err;
    }

    await this.events.sendMessage(TEMPLATE_COMMUNITY_PUBLISHED, {
      templateId: saved.templateId,
      organizationId: orgId,
      mode,
    } satisfies CommunityTemplatePublishedPayload);

    return saved;
  }

  // ─── archive ─────────────────────────────────────────────────────────────

  /** Publisher unpublish — archives their own community template (spec §4, "Unpublish"). */
  async archive(orgId: string, userId: string, templateId: string): Promise<void> {
    const template = await this.templateWrite.findOne({
      where: { templateId, organizationId: orgId, scope: TemplateScopeENUM.COMMUNITY },
    });
    if (!template) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }

    template.status = TemplateStatusENUM.ARCHIVED;
    const saved = await this.templateWrite.save(template);

    await this.events.sendMessage(TEMPLATE_ARCHIVED, {
      templateId: saved.templateId,
      scope: saved.scope,
      organizationId: saved.organizationId,
      name: saved.name,
      actorUserId: userId,
    });
  }

  // ─── listMine ────────────────────────────────────────────────────────────

  /**
   * The publisher's own community rows, across every review status
   * (including REJECTED/SUSPENDED — spec §4/§6). Read-replica query, org- +
   * scope-filtered. Never carries `scanVerdict` (spec §9 — admin-read-only).
   */
  async listMine(orgId: string): Promise<MyCommunityTemplateRowDTO[]> {
    const rows = await this.templateRead.find({
      where: { organizationId: orgId, scope: TemplateScopeENUM.COMMUNITY },
      order: { createdAt: 'DESC' },
    });
    return rows.map((t) => this.toMyRowDTO(t));
  }

  // ─── Private helpers ─────────────────────────────────────────────────────

  private toMyRowDTO(t: Template): MyCommunityTemplateRowDTO {
    return {
      templateId: t.templateId,
      name: t.name,
      description: t.description,
      status: t.status,
      reviewStatus: t.reviewStatus!,
      pendingReviewStatus: t.pendingReviewStatus,
      reviewNote: t.reviewNote,
      attribution: t.attribution!,
      installCount: t.installCount,
      reportCount: t.reportCount,
      // Live rating aggregation lands in Task 8 (COUNT over template_ratings);
      // the Template entity carries no denormalized thumbsUpCount column.
      thumbsUpCount: 0,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    };
  }

  /**
   * Verify each categoryId exists; throw 422 with the unknown IDs if any are
   * missing. Mirrors TemplateService's private `_validateAndLoadCategories`
   * (not extracted — small enough to duplicate rather than couple the two
   * services on a third shared helper).
   */
  private async loadCategories(categoryIds: string[]): Promise<Category[]> {
    if (categoryIds.length === 0) return [];

    const found = await this.categoryRead.findBy({ categoryId: In(categoryIds) });
    const foundIds = new Set(found.map((c) => c.categoryId));
    const unknownCategoryIds = categoryIds.filter((id) => !foundIds.has(id));

    if (unknownCategoryIds.length > 0) {
      throw new UnprocessableEntityException({ message: 'Some category IDs do not exist', unknownCategoryIds });
    }

    return found;
  }
}
