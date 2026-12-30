import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { Category, type ComponentManifestDTO, CreateTemplateDTO, Flow, FlowEdge, FlowNode, FlowVersion, PatchTemplateDTO, PermissionENUM, RoleENUM, Template, TemplateScopeENUM, TemplateStatusENUM, UpdateTemplateDTO } from '@kineticflux/shared-dto';
import { DataSource, OptimisticLockVersionMismatchError, Repository, In } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import { liveGraph, openUpgrades } from '../../flows/liveGraph.js';
import { knownSteps, refuseNewer, refuseNoVersion, withVersions } from '../../flows/stepVersions.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { blankSecretFieldsForServe } from '../../shared/templates/templateFieldClassifier.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_ARCHIVED, TEMPLATE_CREATED, TEMPLATE_DELETED, TEMPLATE_PLATFORM_INGESTED_FROM_ORG, TEMPLATE_UNARCHIVED, TEMPLATE_UPDATED } from '../events/template.events.js';
import { type SavedTemplate, stepsForTemplate } from './templateFromFlow.js';
import { canEditTemplate } from './templatePermissions.js';
import { loadOrgFlowGraph } from './templateGraphSource.js';
import { isForeignKeyViolation, rethrowIfNameCollision } from './templateNameCollision.js';

// ─── Caller interface ──────────────────────────────────────────────────────────

export interface TemplateCaller {
  /** Who is recorded as having done it: during impersonation the administrator. */
  userId: string;
  /** Whose templates count as their own: during impersonation the target. (svc-1003-02) */
  actingUserId: string;
  hasPlatformPermission(p: PermissionENUM): boolean;
  hasOrgRole(orgId: string, roles: RoleENUM[]): boolean;
  membershipOrgIds: string[];
  /** Whether this person sees the credentials in the flows of the organization. */
  mayEditFlowsOf(orgId: string): boolean;
}

// ─── List args ─────────────────────────────────────────────────────────────────

/**
 * Defensive server-side ceiling on `list()` (roulette templateserv-1-3). The
 * endpoint returns a bare `TemplateRowDTO[]` (no envelope) — web's
 * `useListTemplates` consumes that array shape directly — so we deliberately do
 * NOT switch to a `{ items, nextCursor }` cursor response here, which would break
 * the browser client. Instead we cap the row count so an unfiltered `scope=ALL`
 * request cannot materialize an unbounded result set into memory. Full cursor
 * pagination (svc envelope + web + UI-lib consumers) is tracked as a cross-repo
 * follow-up; this cap is the safe, non-breaking stopgap.
 */
export const TEMPLATE_LIST_MAX = 1000;

export interface ListTemplatesArgs {
  scope?: TemplateScopeENUM | 'ALL';
  categoryName?: string;
  createdByMe?: boolean;
  includeArchived?: boolean;
}

@Injectable()
export class TemplateService {
  /** All component manifests keyed by componentId — the secret-blanking gate. */
  private readonly manifestById: ReadonlyMap<string, ComponentManifestDTO>;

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
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
    // Provided by ComponentsModule (TemplatesModule imports it). @Optional so
    // unit specs that construct the service directly fall back to ALL_MANIFESTS.
    @Optional()
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    manifests?: ReadonlyArray<ComponentManifestDTO>,
  ) {
    this.manifestById = new Map((manifests ?? ALL_MANIFESTS).map((m) => [m.componentId, m]));
  }

  // ─── list ────────────────────────────────────────────────────────────────────

  async list(args: ListTemplatesArgs, caller: TemplateCaller): Promise<Template[]> {
    const isPlatformAdmin = caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN);

    // Authorization guard for includeArchived
    if (args.includeArchived === true && !isPlatformAdmin && !args.createdByMe) {
      throw new ForbiddenException('PLATFORM_ADMIN or createdByMe=true required to view archived templates');
    }

    const qb = this.templateRead.createQueryBuilder('t');
    qb.leftJoinAndSelect('t.categories', 'category');

    // Base: not soft-deleted. deletedDate is a @DeleteDateColumn, but TypeORM
    // only auto-filters it on find()/findOne() and entity JOINs — NOT on a
    // QueryBuilder's main entity — so the predicate is explicit here.
    qb.andWhere('t.deletedDate IS NULL');

    // COMMUNITY rows are served EXCLUSIVELY by the community catalog routes
    // (CommunityTemplateController, community-templates Task 7, plan decision 5)
    // — never by this legacy admin/org listing, even for PLATFORM_ADMIN with
    // scope=ALL. Unconditional (applied regardless of `args.scope`) so an
    // explicit `scope=COMMUNITY` request also yields zero rows here rather than
    // bypassing the COMMUNITY_TEMPLATES consent gate + scan/review pipeline.
    qb.andWhere('t.scope <> :communityScope', { communityScope: TemplateScopeENUM.COMMUNITY });

    // Archive filter
    if (args.includeArchived !== true) {
      qb.andWhere('t.status = :activeStatus', { activeStatus: TemplateStatusENUM.ACTIVE });
    }

    // Scope filter (explicit)
    if (args.scope && args.scope !== 'ALL') {
      qb.andWhere('t.scope = :scope', { scope: args.scope });
    }

    // Tenant scoping for non-platform-admins
    if (!isPlatformAdmin) {
      if (caller.membershipOrgIds.length === 0) {
        qb.andWhere('t.scope = :platformScope', { platformScope: TemplateScopeENUM.PLATFORM });
      } else {
        qb.andWhere(`(t.scope = :platformScope OR (t.scope = :orgScope AND t.organizationId IN (:...orgIds)))`, {
          platformScope: TemplateScopeENUM.PLATFORM,
          orgScope: TemplateScopeENUM.ORG,
          orgIds: caller.membershipOrgIds,
        });
      }
    }

    // createdByMe filter
    if (args.createdByMe === true) {
      qb.andWhere('t.createdBy = :userId', { userId: caller.actingUserId });
    }

    // Category filter
    if (args.categoryName) {
      qb.innerJoin('t.categories', 'filterCat', 'LOWER(filterCat.name) = LOWER(:categoryName)', {
        categoryName: args.categoryName,
      });
    }

    qb.orderBy('t.name', 'ASC');
    // Defensive ceiling — see TEMPLATE_LIST_MAX. Bounds the result set without
    // changing the bare-array response shape web depends on.
    qb.take(TEMPLATE_LIST_MAX);
    return qb.getMany();
  }

  // ─── assist-facing wrappers (no caller permission check; relies on caller
  //     being already org-scoped at the controller level via FLOW_EDIT) ────

  /**
   * Org-scoped projection used by AssistService through string-token DI.
   * Returns templates visible to `orgId` — both PLATFORM-scoped templates
   * and ORG-scoped templates owned by the same org. Excludes archived/deleted.
   */
  async listForOrg(orgId: string): Promise<Array<{ id: string; name: string; aiSummary: string | null; aiUsageNotes: string | null }>> {
    const rows = await this.templateRead
      .createQueryBuilder('t')
      .where('t.deletedDate IS NULL')
      .andWhere('t.status = :activeStatus', { activeStatus: TemplateStatusENUM.ACTIVE })
      .andWhere('(t.scope = :platform OR (t.scope = :org AND t.organizationId = :orgId))', {
        platform: TemplateScopeENUM.PLATFORM,
        org: TemplateScopeENUM.ORG,
        orgId,
      })
      .orderBy('t.name', 'ASC')
      .getMany();
    return rows.map((t) => ({
      id: t.templateId,
      name: t.name,
      aiSummary: t.aiSummary,
      aiUsageNotes: t.aiUsageNotes,
    }));
  }

  /**
   * Org-scoped fetch by id. Returns null when the template is not visible
   * to the org (does not exist, archived/deleted, org-scoped to another
   * tenant, or COMMUNITY-scope — see the `_isAssistVisible` doc). No throw —
   * callers (AssistService) treat missing templates as "no template context."
   */
  async getById(orgId: string, templateId: string): Promise<{ id: string; name: string; aiSummary: string | null; aiUsageNotes: string | null } | null> {
    // findOne auto-appends `WHERE deletedDate IS NULL` (@DeleteDateColumn), so a
    // soft-deleted template never returns here — `!t` covers it. Archived is an
    // explicit status check (archived templates exist but aren't AI context).
    const t = await this.templateRead.findOne({ where: { templateId } });
    if (!t || t.status === TemplateStatusENUM.ARCHIVED) return null;
    if (!this._isAssistVisible(t, orgId)) return null;
    return {
      id: t.templateId,
      name: t.name,
      aiSummary: t.aiSummary,
      aiUsageNotes: t.aiUsageNotes,
    };
  }

  /**
   * Returns the template's nodes/edges in a shape AssistService can splice
   * into a working flow graph. Same visibility rules as `getById`. Throws
   * NotFoundException when the template is not visible — callers expect a
   * resolved graph.
   *
   * SECURITY (community-templates Task 7): this is the Assist `apply_template`
   * tool's data source (`src/assist/tools/mutation/apply-template.tool.ts`),
   * reachable with an arbitrary caller-supplied `templateId` and NO other
   * scope check upstream. Without the COMMUNITY exclusion below, any org's
   * Assist session could splice ANOTHER org's still-unreviewed (SCANNING /
   * PENDING_REVIEW / REJECTED / SUSPENDED) community template graph directly
   * into a working flow — bypassing both the COMMUNITY_TEMPLATES consent gate
   * and the entire scan/review pipeline those rows exist to enforce.
   */
  async applyTo(orgId: string, templateId: string): Promise<{ vertices: unknown[]; edges: unknown[] }> {
    // Soft-deleted templates are auto-filtered by findOne (@DeleteDateColumn);
    // archived templates are excluded explicitly via status.
    const t = await this.templateRead.findOne({ where: { templateId } });
    if (!t || t.status === TemplateStatusENUM.ARCHIVED) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }
    if (!this._isAssistVisible(t, orgId)) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }
    return {
      // SVC-SEC-146 serve backstop: the Assist `apply_template` tool splices
      // these vertices straight into a working flow. A HISTORICAL PLATFORM/ORG
      // template published while the publish blanker was a no-op still carries
      // secrets at rest, so re-blank the server-authoritative fields before they
      // cross into another org's flow. Same classification as publish-time.
      vertices: blankSecretFieldsForServe(t.nodes ?? [], this.manifestById),
      edges: t.edges ?? [],
    };
  }

  /**
   * Shared visibility predicate for the assist-facing wrappers (`getById`,
   * `applyTo`) — mirrors `listForOrg`'s SQL predicate
   * `(scope=PLATFORM OR (scope=ORG AND organizationId=orgId))`, i.e. PLATFORM-
   * scoped templates, or ORG-scoped templates owned by the caller's own org.
   * COMMUNITY-scope templates are ALWAYS excluded here — they are served
   * exclusively by the community catalog (`CommunityTemplateService`), which
   * enforces the LIVE-only + consent + cross-org-attribution-safe contract
   * these two callers do not implement (community-templates Task 7).
   */
  private _isAssistVisible(t: Template, orgId: string): boolean {
    if (t.scope === TemplateScopeENUM.PLATFORM) return true;
    if (t.scope === TemplateScopeENUM.ORG) return t.organizationId === orgId;
    return false; // COMMUNITY (and any future non-PLATFORM/ORG scope)
  }

  // ─── get ─────────────────────────────────────────────────────────────────────

  async get(templateId: string, caller: TemplateCaller): Promise<Template> {
    // findOne auto-filters soft-deleted rows (deletedDate IS NULL). Archived
    // templates ARE returned here — the admin detail view shows them.
    const template = await this.templateRead.findOne({
      where: { templateId },
      relations: { categories: true },
    });

    if (!template) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }

    // Use 404 (not 403) to avoid existence leak
    if (!this._canViewTemplate(caller, template)) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }

    // SVC-SEC-146 serve backstop — see `_reload`. Applies to the read-detail
    // path (`toTemplateDetailDTO`) for a HISTORICAL row published while the
    // publish blanker was a no-op.
    template.nodes = blankSecretFieldsForServe(template.nodes ?? [], this.manifestById);

    return template;
  }

  // ─── create ──────────────────────────────────────────────────────────────────

  async create(dto: CreateTemplateDTO, caller: TemplateCaller): Promise<SavedTemplate> {
    // Permission check
    if (dto.scope === TemplateScopeENUM.PLATFORM) {
      if (!caller.hasPlatformPermission(PermissionENUM.TEMPLATE_CREATE_PLATFORM)) {
        throw new ForbiddenException('TEMPLATE_CREATE_PLATFORM permission required');
      }
    } else {
      // ORG scope
      if (!dto.organizationId) {
        throw new ForbiddenException('organizationId is required for ORG-scoped templates');
      }
      // Platform admins are not org members but are entitled to create org-scoped
      // templates in any organization. Skip the membership check for them; the
      // permission check below is the authoritative gate.
      const isPlatformAdmin = caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN);
      if (!isPlatformAdmin && !caller.membershipOrgIds.includes(dto.organizationId)) {
        throw new ForbiddenException('Caller is not a member of the specified organization');
      }
      // TEMPLATE_CREATE_ORG may be held as a platform-level permission (PLATFORM_ADMIN)
      // or as an org-scoped permission (MEMBER, ADMIN, OWNER). hasPlatformPermission only
      // checks the null-org entry; hasOrgRole checks the org-scoped entry via proxy perms.
      const hasOrgCreatePerm = caller.hasPlatformPermission(PermissionENUM.TEMPLATE_CREATE_ORG) || caller.hasOrgRole(dto.organizationId, [RoleENUM.MEMBER, RoleENUM.ADMIN, RoleENUM.OWNER]);
      if (!hasOrgCreatePerm) {
        throw new ForbiddenException('TEMPLATE_CREATE_ORG permission required');
      }
    }

    // Load source flow. ORG-scope templates use the shared org-scoped
    // loader (community-templates Task 6 extraction); PLATFORM-scope keeps
    // the cross-org lookup + caller-membership check below.
    let flow: Flow;
    let graph: { nodes: FlowNode[]; edges: FlowEdge[] };
    if (dto.scope === TemplateScopeENUM.ORG) {
      const loaded = await loadOrgFlowGraph(this.flowRead, this.flowVersionRead, dto.sourceFlowId, dto.organizationId!);
      flow = loaded.flow;
      graph = { nodes: loaded.nodes, edges: loaded.edges };
    } else {
      flow = await this._loadSourceFlow(dto.sourceFlowId, caller);
      graph = await this._loadPublishedGraph(flow);
    }

    // Apply blanking
    const { nodes, blankedFields } = stepsForTemplate(graph.nodes ?? [], dto.blankedFields ?? [], this.manifestById, caller.mayEditFlowsOf(flow.organizationId));
    const edges = graph.edges ?? [];

    // Validate category IDs
    const categories = await this._validateAndLoadCategories(dto.categoryIds ?? []);

    // Save in transaction
    const saved = await this.dataSource.transaction(async (em) => {
      const template = em.create(Template, {
        scope: dto.scope,
        organizationId: dto.scope === TemplateScopeENUM.ORG ? dto.organizationId : null,
        name: dto.name,
        description: dto.description ?? null,
        icon: dto.icon ?? null,
        gradient: dto.gradient ?? null,
        aiSummary: dto.aiSummary ?? null,
        aiUsageNotes: dto.aiUsageNotes ?? null,
        nodes,
        edges,
        createdBy: caller.userId,
        updatedBy: caller.userId,
        categories,
      });

      try {
        return await em.save(Template, template);
      } catch (err) {
        rethrowIfNameCollision(err);
        throw err;
      }
    });

    await this.events.sendMessage(TEMPLATE_CREATED, {
      templateId: saved.templateId,
      scope: saved.scope,
      organizationId: saved.organizationId,
      name: saved.name,
      actorUserId: caller.userId,
    });

    if (saved.scope === TemplateScopeENUM.PLATFORM) {
      await this.events.sendMessage(TEMPLATE_PLATFORM_INGESTED_FROM_ORG, {
        templateId: saved.templateId,
        targetTemplateId: saved.templateId,
        sourceFlowId: dto.sourceFlowId,
        sourceOrganizationId: flow.organizationId,
        actorUserId: caller.userId,
      });
    }

    return Object.assign(await this._reload(saved.templateId), { blankedFields });
  }

  // ─── update ──────────────────────────────────────────────────────────────────

  async update(templateId: string, dto: UpdateTemplateDTO, caller: TemplateCaller): Promise<SavedTemplate> {
    if (dto.graph && dto.sourceFlowId) {
      throw new BadRequestException({ code: 'BOTH_GRAPH_AND_SOURCE', message: 'Provide either graph or sourceFlowId, not both' });
    }
    if (!dto.graph && !dto.sourceFlowId) {
      throw new BadRequestException({ code: 'NEITHER_GRAPH_NOR_SOURCE', message: 'Provide either graph or sourceFlowId' });
    }
    return dto.graph ? this.updateInline(templateId, dto, caller) : this.updateFromSource(templateId, dto, caller);
  }

  private async updateFromSource(templateId: string, dto: UpdateTemplateDTO, caller: TemplateCaller): Promise<SavedTemplate> {
    const template = await this._loadAndCheckEditable(templateId, caller);
    this._assertLockVersion(template, dto.lockVersion);

    // Load source flow. ORG-scope templates use the shared org-scoped loader
    // (community-templates Task 6 extraction); PLATFORM-scope keeps the
    // cross-org lookup + caller-membership check below.
    let flow: Flow;
    let graph: { nodes: FlowNode[]; edges: FlowEdge[] };
    if (template.scope === TemplateScopeENUM.ORG) {
      const loaded = await loadOrgFlowGraph(this.flowRead, this.flowVersionRead, dto.sourceFlowId!, template.organizationId!);
      flow = loaded.flow;
      graph = { nodes: loaded.nodes, edges: loaded.edges };
    } else {
      flow = await this._loadSourceFlow(dto.sourceFlowId!, caller);
      graph = await this._loadPublishedGraph(flow);
    }

    const { nodes, blankedFields } = stepsForTemplate(graph.nodes ?? [], dto.blankedFields ?? [], this.manifestById, caller.mayEditFlowsOf(flow.organizationId));
    const edges = graph.edges ?? [];

    const prevCategories = template.categories;
    const nextCategories = dto.categoryIds !== undefined ? await this._validateAndLoadCategories(dto.categoryIds) : prevCategories;

    template.name = dto.name;
    template.description = dto.description ?? null;
    template.icon = dto.icon ?? null;
    template.gradient = dto.gradient ?? null;
    template.aiSummary = dto.aiSummary ?? null;
    template.aiUsageNotes = dto.aiUsageNotes ?? null;
    template.nodes = nodes;
    template.edges = edges;
    template.updatedBy = caller.userId;

    await this._commitVersionedUpdate(template, dto.lockVersion, prevCategories, nextCategories, dto.categoryIds !== undefined);

    await this.events.sendMessage(TEMPLATE_UPDATED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
      actorUserId: caller.userId,
      mode: 'sourced',
    });

    if (template.scope === TemplateScopeENUM.PLATFORM) {
      await this.events.sendMessage(TEMPLATE_PLATFORM_INGESTED_FROM_ORG, {
        templateId: template.templateId,
        targetTemplateId: template.templateId,
        sourceFlowId: dto.sourceFlowId,
        sourceOrganizationId: flow.organizationId,
        actorUserId: caller.userId,
      });
    }

    return Object.assign(await this._reload(template.templateId), { blankedFields });
  }

  private async updateInline(templateId: string, dto: UpdateTemplateDTO, caller: TemplateCaller): Promise<SavedTemplate> {
    const template = await this._loadAndCheckEditable(templateId, caller);
    this._assertLockVersion(template, dto.lockVersion);

    const sent = dto.graph!.nodes ?? [];
    refuseNoVersion(sent);
    const steps = withVersions(sent, knownSteps(template.nodes));
    refuseNewer(openUpgrades(liveGraph({ ...dto.graph!, nodes: steps, edges: dto.graph!.edges ?? [] }).steps), 'The template was not saved.');
    // The graph is the caller's own, so nothing in it is hidden from them.
    const { nodes, blankedFields } = stepsForTemplate(steps, dto.blankedFields ?? [], this.manifestById, true);
    const edges = dto.graph!.edges ?? [];

    const prevCategories = template.categories;
    const nextCategories = dto.categoryIds !== undefined ? await this._validateAndLoadCategories(dto.categoryIds) : prevCategories;

    template.name = dto.name;
    template.description = dto.description ?? null;
    template.icon = dto.icon ?? null;
    template.gradient = dto.gradient ?? null;
    template.aiSummary = dto.aiSummary ?? null;
    template.aiUsageNotes = dto.aiUsageNotes ?? null;
    template.nodes = nodes;
    template.edges = edges;
    template.updatedBy = caller.userId;

    await this._commitVersionedUpdate(template, dto.lockVersion, prevCategories, nextCategories, dto.categoryIds !== undefined);

    await this.events.sendMessage(TEMPLATE_UPDATED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
      actorUserId: caller.userId,
      mode: 'inline',
    });

    return Object.assign(await this._reload(template.templateId), { blankedFields });
  }

  /**
   * Commit a full-replace template update under a DB-enforced optimistic lock.
   *
   * F2 (roulette): `em.save()` predicates its UPDATE on the primary key ONLY —
   * TypeORM 1.1.0 increments the @VersionColumn in the SET clause but never adds
   * it to the WHERE — so two authorized editors that each pass the pre-transaction
   * `_assertLockVersion` before either commits would silently last-write-win, and
   * the `OptimisticLockVersionMismatchError` branch in `_handleSaveError` was
   * unreachable via `em.save`. This uses a version-predicated conditional UPDATE
   * instead: the DB rejects a write whose claimed `lockVersion` no longer matches
   * (`affected === 0`), surfaced as the same TEMPLATE_STALE 409 via
   * `_handleSaveError` (which also covers a concurrent hard-delete → 404). The
   * pre-transaction `_assertLockVersion` stays as a fast-reject for an already-
   * stale submit; this closes the genuine interleave the pre-check cannot see.
   */
  private async _commitVersionedUpdate(template: Template, claimedLockVersion: number, prevCategories: Category[], nextCategories: Category[], categoriesChanged: boolean): Promise<void> {
    try {
      await this.dataSource.transaction(async (em) => {
        const result = await em
          .createQueryBuilder()
          .update(Template)
          .set({
            name: template.name,
            description: template.description,
            icon: template.icon,
            gradient: template.gradient,
            aiSummary: template.aiSummary,
            aiUsageNotes: template.aiUsageNotes,
            // jsonb columns: cast past TypeORM's QueryDeepPartialEntity recursion,
            // which chokes on the FlowNode/FlowEdge union. The stored value is the
            // plain graph object; scalar fields above stay type-checked.
            nodes: template.nodes as unknown as QueryDeepPartialEntity<Template>['nodes'],
            edges: template.edges as unknown as QueryDeepPartialEntity<Template>['edges'],
            updatedBy: template.updatedBy,
            // lockVersion + 1 and updatedAt = CURRENT_TIMESTAMP are appended
            // automatically by TypeORM's UpdateQueryBuilder for the
            // @VersionColumn / @UpdateDateColumn.
          })
          .where('"templateId" = :templateId AND "lockVersion" = :claimed', {
            templateId: template.templateId,
            claimed: claimedLockVersion,
          })
          .execute();

        if (result.affected === 0) {
          // The row version advanced (genuine interleave) or the row was
          // concurrently hard-deleted. Route through _handleSaveError for the
          // TEMPLATE_STALE 409 (or 404 if it is truly gone).
          throw new OptimisticLockVersionMismatchError(Template.name, claimedLockVersion, claimedLockVersion + 1);
        }

        // A version-predicated UPDATE does not maintain the ManyToMany join
        // table, so sync `template_categories` explicitly (delta only) inside the
        // same transaction when the caller supplied a new category set.
        if (categoriesChanged) {
          const prevIds = new Set(prevCategories.map((c) => c.categoryId));
          const nextIds = new Set(nextCategories.map((c) => c.categoryId));
          const toAdd = nextCategories.filter((c) => !prevIds.has(c.categoryId));
          const toRemove = prevCategories.filter((c) => !nextIds.has(c.categoryId));
          if (toAdd.length > 0 || toRemove.length > 0) {
            await em.createQueryBuilder().relation(Template, 'categories').of(template.templateId).addAndRemove(toAdd, toRemove);
          }
        }
      });
    } catch (err) {
      await this._handleSaveError(err, template.templateId, claimedLockVersion);
      throw err; // unreachable (_handleSaveError returns never), kept for control-flow + preserves cause
    }
  }

  private _assertLockVersion(template: Template, claimed: number): void {
    if (template.lockVersion !== claimed) {
      throw new ConflictException({
        code: 'TEMPLATE_STALE',
        currentLockVersion: template.lockVersion,
        yourLockVersion: claimed,
        latestUpdatedAt: template.updatedAt?.toISOString() ?? new Date(0).toISOString(),
        lastUpdatedByUserId: template.updatedBy,
      });
    }
  }

  // ─── patch ───────────────────────────────────────────────────────────────────

  async patch(templateId: string, dto: PatchTemplateDTO, caller: TemplateCaller): Promise<Template> {
    const template = await this._loadAndCheckEditable(templateId, caller);

    // Column-scoped delta: ONLY the fields this PATCH actually sets. Absent keys
    // (undefined, materialized by plainToInstance) are left untouched; explicit
    // null clears. Crucially this set NEVER contains nodes/edges — so unlike the
    // previous full-entity `save()` it cannot re-write the jsonb graph columns,
    // and a concurrent `update()` that committed a new graph between our load and
    // our write is not silently clobbered back (roulette templateserv-1-1). PATCH
    // has no lockVersion, so this structural narrowing — not an optimistic-lock
    // predicate — is what makes it safe against the lost-update race.
    const set: QueryDeepPartialEntity<Template> = { updatedBy: caller.userId };
    if (dto.name !== undefined) set.name = dto.name;
    if (dto.description !== undefined) set.description = dto.description; // null clears
    if (dto.icon !== undefined) set.icon = dto.icon;
    if (dto.gradient !== undefined) set.gradient = dto.gradient;
    if (dto.aiSummary !== undefined) set.aiSummary = dto.aiSummary; // null clears
    if (dto.aiUsageNotes !== undefined) set.aiUsageNotes = dto.aiUsageNotes;

    const nextCategories = dto.categoryIds !== undefined ? await this._validateAndLoadCategories(dto.categoryIds) : undefined;

    await this.dataSource.transaction(async (em) => {
      try {
        const result = await em.createQueryBuilder().update(Template).set(set).where('"templateId" = :templateId', { templateId }).execute();
        if (result.affected === 0) {
          // Row concurrently hard-deleted between our load and this write.
          throw new NotFoundException(`Template ${templateId} not found`);
        }
      } catch (err) {
        rethrowIfNameCollision(err); // 409 on uq_template_name_per_scope; rethrows everything else (incl. the 404 above)
        throw err; // unreachable (rethrowIfNameCollision returns never); kept for control-flow
      }

      // A column-scoped UPDATE does not maintain the ManyToMany join table, so
      // sync `template_categories` explicitly (delta only) inside the same
      // transaction when the caller supplied a new set. Mirrors _commitVersionedUpdate.
      if (nextCategories !== undefined) {
        const prevIds = new Set(template.categories.map((c) => c.categoryId));
        const nextIds = new Set(nextCategories.map((c) => c.categoryId));
        const toAdd = nextCategories.filter((c) => !prevIds.has(c.categoryId));
        const toRemove = template.categories.filter((c) => !nextIds.has(c.categoryId));
        if (toAdd.length > 0 || toRemove.length > 0) {
          await em.createQueryBuilder().relation(Template, 'categories').of(templateId).addAndRemove(toAdd, toRemove);
        }
      }
    });

    await this.events.sendMessage(TEMPLATE_UPDATED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: dto.name ?? template.name,
      actorUserId: caller.userId,
    });

    return this._reload(template.templateId);
  }

  // ─── archive ─────────────────────────────────────────────────────────────────

  async archive(templateId: string, caller: TemplateCaller): Promise<Template> {
    const template = await this._loadAndCheckEditable(templateId, caller);
    // Column-scoped UPDATE of only `status` — never a full-entity save() that
    // would re-write the jsonb nodes/edges and clobber a concurrent graph edit
    // (roulette templateserv-1-1).
    const result = await this.templateWrite.createQueryBuilder().update(Template).set({ status: TemplateStatusENUM.ARCHIVED }).where('"templateId" = :templateId', { templateId }).execute();
    if (result.affected === 0) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }

    await this.events.sendMessage(TEMPLATE_ARCHIVED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
      actorUserId: caller.userId,
    });

    return this._reload(template.templateId);
  }

  // ─── unarchive ───────────────────────────────────────────────────────────────

  async unarchive(templateId: string, caller: TemplateCaller): Promise<Template> {
    const template = await this._loadAndCheckEditable(templateId, caller);
    // Column-scoped UPDATE of only `status` — see archive() (roulette templateserv-1-1).
    const result = await this.templateWrite.createQueryBuilder().update(Template).set({ status: TemplateStatusENUM.ACTIVE }).where('"templateId" = :templateId', { templateId }).execute();
    if (result.affected === 0) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }

    await this.events.sendMessage(TEMPLATE_UNARCHIVED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
      actorUserId: caller.userId,
    });

    return this._reload(template.templateId);
  }

  // ─── delete (hard) ───────────────────────────────────────────────────────────

  async delete(templateId: string, caller: TemplateCaller): Promise<void> {
    const template = await this._loadAndCheckEditable(templateId, caller);

    await this.dataSource.transaction(async (em) => {
      // Friendly-path pre-check: when flows already reference this template, refuse
      // with the exact referencing flow ids so the caller sees what blocks the
      // delete. This SELECT is NOT what closes the check→delete race — a plain read
      // (even the old `FOR SHARE`) takes no gap/predicate lock in Postgres, so a
      // flow INSERTed after this read would slip through and, under the previous
      // ON DELETE SET NULL, have its lineage silently nulled instead of blocking
      // the delete (roulette templateserv-1-2). The atomic guarantee now lives in
      // the schema: flows.basedOnTemplateId is ON DELETE RESTRICT (migration
      // 1780600000000), so a racing insert makes the DELETE below fail with a
      // restrict_violation (SQLSTATE 23001), which we translate to the same 409.
      const referencingFlows = await em.find(Flow, {
        where: { basedOnTemplateId: templateId, isEphemeralTestRun: false },
        select: { flowId: true },
        comment: '@cross-org: a template of the platform is used by the flows of every organization',
      });

      if (referencingFlows.length > 0) {
        throw new ConflictException({
          message: 'Template is referenced by one or more flows and cannot be deleted',
          referencingFlowIds: referencingFlows.map((f) => f.flowId),
        });
      }

      // Nobody can open a deleted flow or that of a test run, but the foreign key counts them, too (svc-108-01).
      await em
        .createQueryBuilder()
        .comment('@cross-org: a template of the platform is used by the flows of every organization')
        .update(Flow)
        .set({ basedOnTemplateId: null })
        .where('"basedOnTemplateId" = :templateId AND ("deletedDate" IS NOT NULL OR "isEphemeralTestRun")', { templateId })
        .execute();

      try {
        await em.delete(Template, { templateId });
      } catch (err) {
        if (isForeignKeyViolation(err)) {
          // A flow referencing this template was inserted in the check→delete
          // window; ON DELETE RESTRICT blocked the delete. Surface the same 409
          // the pre-check would have (the specific flow ids are no longer in hand,
          // but the contract — "referenced templates cannot be deleted" — holds).
          throw new ConflictException({
            message: 'Template is referenced by one or more flows and cannot be deleted',
          });
        }
        throw err;
      }
    });

    await this.events.sendMessage(TEMPLATE_DELETED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
      actorUserId: caller.userId,
    });
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  private _canViewTemplate(caller: TemplateCaller, template: Template): boolean {
    if (caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN)) return true;
    if (template.scope === TemplateScopeENUM.PLATFORM) return true;
    if (template.scope === TemplateScopeENUM.ORG && template.organizationId != null) {
      return caller.membershipOrgIds.includes(template.organizationId);
    }
    return false;
  }

  /**
   * Load the template from the WRITE repo, authorize, and return. Used by every
   * mutation method. findOne auto-filters soft-deleted rows (deletedDate IS NULL,
   * @DeleteDateColumn), so a soft-deleted template 404s via `!template`.
   */
  private async _loadAndCheckEditable(templateId: string, caller: TemplateCaller): Promise<Template> {
    const template = await this.templateWrite.findOne({
      where: { templateId },
      relations: { categories: true },
    });

    if (!template) {
      throw new NotFoundException(`Template ${templateId} not found`);
    }

    if (!canEditTemplate(caller, template)) {
      throw new ForbiddenException('You do not have permission to modify this template');
    }

    return template;
  }

  /**
   * Load a PLATFORM-scope source flow and authorize the caller against its
   * owning org. (The ORG-scope equivalent lives in the shared
   * `loadOrgFlowGraph` helper — community-templates Task 6 extraction — and
   * is called directly by `create`/`updateFromSource` for that path.)
   *
   * The caller MUST be a member of the source flow's org. PLATFORM_ADMIN
   * does NOT bypass this check — the goal is to prevent a platform admin
   * from silently ingesting an org's flow data into a globally-visible
   * template row without that org having any record of an admin presence.
   *
   * Both authorization failures return 404 (not 403) to avoid leaking flow
   * existence to non-members.
   */
  private async _loadSourceFlow(sourceFlowId: string, caller: TemplateCaller): Promise<Flow> {
    // PLATFORM-scoped template: the lookup is intentionally cross-org so we
    // can read the flow's owning org and then verify the caller is a member.
    // The `@cross-org:` marker opts this query out of the MissingOrgFilter
    // guard; membership is enforced post-fetch below. Platform admins bypass
    // membership since they're entitled to ingest from any org.
    const flow = await this.flowRead.createQueryBuilder('flow').comment('@cross-org: PLATFORM template ingest verifies caller membership post-fetch').where('flow."flowId" = :flowId', { flowId: sourceFlowId }).getOne();
    if (!flow) {
      throw new NotFoundException(`Source flow ${sourceFlowId} not found`);
    }
    const isPlatformAdmin = caller.hasPlatformPermission(PermissionENUM.PLATFORM_ADMIN);
    if (!isPlatformAdmin && !caller.membershipOrgIds.includes(flow.organizationId)) {
      throw new NotFoundException(`Source flow ${sourceFlowId} not found`);
    }
    return flow;
  }

  /**
   * Templates snapshot the flow's currently-published graph. Post versioning,
   * the graph payload lives on FlowVersion, not Flow. Resolves via
   * flow.publishedVersionId; falls back to draft if no version is published
   * (newly-created flows that haven't been published yet).
   */
  private async _loadPublishedGraph(flow: Flow): Promise<{ nodes: FlowNode[]; edges: FlowEdge[] }> {
    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    if (!versionId) {
      throw new UnprocessableEntityException(`Flow ${flow.flowId} has no version to snapshot`);
    }
    const version = await this.flowVersionRead.findOne({ where: { flowVersionId: versionId } });
    if (!version) {
      throw new NotFoundException(`FlowVersion ${versionId} not found`);
    }
    return { nodes: version.data?.nodes ?? [], edges: version.data?.edges ?? [] };
  }

  /**
   * Verify each categoryId exists; throw 422 with the unknown IDs if any are missing.
   * Returns the loaded Category entities so the caller can set the relation.
   */
  private async _validateAndLoadCategories(categoryIds: string[]): Promise<Category[]> {
    if (categoryIds.length === 0) return [];

    const found = await this.categoryRead.findBy({
      categoryId: In(categoryIds),
    });
    const foundIds = new Set(found.map((c) => c.categoryId));
    const unknownCategoryIds = categoryIds.filter((id) => !foundIds.has(id));

    if (unknownCategoryIds.length > 0) {
      throw new UnprocessableEntityException({ message: 'Some category IDs do not exist', unknownCategoryIds });
    }

    return found;
  }

  /**
   * Re-load a template with categories eager-loaded, to return a fresh row after
   * a mutation.
   *
   * F3 (roulette): reads from the WRITER (`templateWrite`), NOT the read replica.
   * This is a deliberate, documented exception to the read-replica-for-queries
   * convention: the confirmation returned by a mutation must be read-your-writes
   * consistent. Reading the replica here can echo the pre-mutation row under
   * replication lag (an archive/unarchive returning the prior status, an update
   * returning the old name). List/get (non-mutation reads) stay on the replica.
   */
  private async _reload(templateId: string): Promise<Template> {
    const t = await this.templateWrite.findOne({
      where: { templateId },
      relations: { categories: true },
    });
    if (!t) throw new NotFoundException(`Template ${templateId} not found`);
    // SVC-SEC-146 serve backstop: every mutation (create/update/patch/archive/
    // unarchive) returns through here and the controller serializes it via
    // `toTemplateDetailDTO`. The write paths already blank on the way IN, so
    // this is a no-op for post-fix rows — but it re-blanks a HISTORICAL row's
    // still-secret-bearing nodes (e.g. an archive/unarchive of a pre-fix
    // template) at the serialization boundary. Same classifier as publish-time.
    t.nodes = blankSecretFieldsForServe(t.nodes ?? [], this.manifestById);
    return t;
  }

  /**
   * Convert the raw error from a template `em.save(...)` into the documented
   * outward-facing exception shapes. Both `updateInline` and `updateFromSource`
   * route through this so concurrent-edit and name-collision races produce the
   * same 409 surfaces regardless of which entry path was used.
   */
  private async _handleSaveError(err: unknown, templateId: string, claimedLockVersion: number): Promise<never> {
    if (err instanceof OptimisticLockVersionMismatchError) {
      // F3 (roulette): read the conflict body from the WRITER, not the replica,
      // so `currentLockVersion` reflects the row the failed write actually raced
      // against (a replica read here could report a stale version in the 409).
      const fresh = await this.templateWrite.findOne({ where: { templateId } });
      // F4 (roulette): a version-predicated UPDATE affecting 0 rows can mean the
      // row advanced past our version OR that it was concurrently hard-deleted
      // (or is not yet visible). If it is genuinely gone, `fresh` is null —
      // surface a clean 404 rather than dereferencing null into a 500.
      if (!fresh) {
        throw new NotFoundException(`Template ${templateId} not found`);
      }
      throw new ConflictException({
        code: 'TEMPLATE_STALE',
        currentLockVersion: fresh.lockVersion,
        yourLockVersion: claimedLockVersion,
        latestUpdatedAt: fresh.updatedAt?.toISOString() ?? new Date(0).toISOString(),
        lastUpdatedByUserId: fresh.updatedBy,
      });
    }
    rethrowIfNameCollision(err);
    throw err;
  }
}
