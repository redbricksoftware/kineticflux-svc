import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import {
  Category,
  CommunityTemplateDetailDTO,
  CommunityTemplateListResponseDTO,
  type ComponentManifestDTO,
  Flow,
  FlowVersion,
  MyCommunityTemplateRowDTO,
  Organization,
  type PendingTemplateMetadata,
  PublishCommunityTemplateDTO,
  Template,
  TemplateRating,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  TemplateStatusENUM,
} from '@kineticflux/shared-dto';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { blankSecretFieldsForServe } from '../../shared/templates/templateFieldClassifier.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_ARCHIVED, TEMPLATE_COMMUNITY_PUBLISHED, type CommunityTemplatePublishedPayload } from '../events/template.events.js';
import { toCommunityTemplateDetailDTO, toCommunityTemplateRowDTO } from '../mappers/communityTemplate.mapper.js';
import { applyTemplateMetadata } from './pendingTemplateMetadata.js';
import { type SavedTemplate, stepsForTemplate } from './templateFromFlow.js';
import { assertStepsHavePosition, loadOrgFlowGraph } from './templateGraphSource.js';
import { rethrowIfNameCollision } from './templateNameCollision.js';
import type { TemplateCaller } from './template.service.js';

/** Raw row shape shared by the listCommunity/getDetail QueryBuilder's addSelect() aliases. */
interface CommunityRawRow {
  orgName: string | null;
  thumbsUpCount: string | number | null;
  viewerThumb: string | number | null;
  // Microsecond-precision createdAt for the keyset cursor (listCommunity only —
  // see F3 below). getDetail does not paginate, so it never reads this.
  createdAtRaw: string | null;
}

/**
 * Opaque keyset cursor for the cross-org community catalog feed
 * (2026-08-13-communitytem-1-2). Encodes the last row's stable
 * (createdAt, templateId) tuple — the exact tuple the feed is ordered by — so a
 * page boundary is defined by a value, not a base64 OFFSET. The old offset
 * cursor shifted whenever a template flipped LIVE or was archived between two
 * page fetches, duplicating or skipping the boundary row; a keyset boundary is
 * immune to that churn. Same base64url-JSON shape platformEventLogQuery uses.
 *
 * NOTE (breaking, accepted pre-launch): this changes the on-the-wire cursor
 * format from a base64 integer offset to base64url JSON. A cursor minted by the
 * old build decodes to null here and degrades to the first page — safe, and
 * there are no long-lived cursors to strand.
 */
interface CommunityKeysetCursor {
  // Microsecond-precision ISO-8601 string, captured verbatim from the boundary
  // row's `createdAt` via a `to_char(... 'US')` addSelect (see listCommunity).
  // The DB `createdAt` is timestamptz (µs); a JS Date only carries ms, so
  // encoding `Date.toISOString()` here would truncate the boundary and could
  // skip an unseen row that shares the boundary's millisecond but has a smaller
  // microsecond (F3 roulette). Kept as the raw µs string and compared as
  // `createdAt < :cursor::timestamptz`, which is lossless at the column's own
  // resolution.
  createdAt: string;
  templateId: string;
}
function encodeCommunityCursor(createdAtRaw: string, templateId: string): string {
  return Buffer.from(JSON.stringify({ c: createdAtRaw, t: templateId })).toString('base64url');
}
function decodeCommunityCursor(cursor: string | null | undefined): CommunityKeysetCursor | null {
  if (!cursor) return null;
  try {
    const obj: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof obj !== 'object' || obj === null) return null;
    const { c, t } = obj as Record<string, unknown>;
    if (typeof c !== 'string' || typeof t !== 'string') return null;
    // Sanity-gate the encoded instant (a µs string still parses to a valid,
    // ms-truncated Date); the full-precision string itself is what drives the
    // WHERE, so we return `c` verbatim rather than the lossy Date.
    if (Number.isNaN(new Date(c).getTime())) return null;
    return { createdAt: c, templateId: t };
  } catch {
    // Malformed / truncated / wrong-format cursor → treat as no cursor (first page).
    return null;
  }
}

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
    @InjectRepository(TemplateRating, 'read')
    private readonly ratingRead: Repository<TemplateRating>,
    // Default connection — for the version-predicated publishUpdate commit (T1).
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

  // ─── publish ─────────────────────────────────────────────────────────────

  /**
   * First publish of a flow as a community template. Inserts a SCANNING row
   * and emits `template.community_published` (mode INITIAL) so the Task 5
   * scan pipeline picks it up.
   *
   * Blanking is fail-closed (spec §4.1): applyBlanking runs BEFORE any row is
   * written — a throw here aborts the whole publish with no save, no event.
   */
  async publish(orgId: string, userId: string, dto: PublishCommunityTemplateDTO, mayEditFlow: boolean): Promise<SavedTemplate> {
    const { nodes, edges } = await loadOrgFlowGraph(this.flowRead, this.flowVersionRead, dto.sourceFlowId, orgId);
    assertStepsHavePosition(nodes);
    const { nodes: blanked, blankedFields } = stepsForTemplate(nodes, dto.blankedFields ?? [], this.manifestById, mayEditFlow);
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
      actorUserId: userId,
      templateId: saved.templateId,
      organizationId: orgId,
      mode: 'INITIAL',
    } satisfies CommunityTemplatePublishedPayload);

    return Object.assign(saved, { blankedFields });
  }

  // ─── publishUpdate ───────────────────────────────────────────────────────

  /**
   * Publisher-initiated update to an existing community template.
   *
   * - LIVE row: stages the new (blanked) graph on `pendingNodes`/`pendingEdges`
   *   AND the new metadata on `pendingMetadata`, then sets
   *   `pendingReviewStatus=SCANNING` — the old graph AND the old catalog text
   *   stay LIVE until the new ones clear scan/review (spec §4, "publisher
   *   update path").
   *
   *   SVC-SEC-242: metadata used to apply immediately on this path, on the
   *   reasoning that it "does not need re-scanning". It does. `name` and
   *   `description` are free prose shown CROSS-ORG in the community catalog and
   *   are screened by the LLM on initial publish — but on the update path they
   *   went live ahead of the async scan, and a later FLAG or moderator REJECT
   *   cleared only the pending GRAPH columns, so unreviewed text survived a
   *   "rejected" update and could only be removed by suspending the template
   *   outright. They are now staged and promoted with the graph, as one unit.
   *
   *   `categories` still applies immediately, deliberately: it is a controlled
   *   vocabulary of existing Category rows chosen from a fixed list, not
   *   publisher-authored prose, so there is nothing for the screen to catch.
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
  async publishUpdate(orgId: string, userId: string, templateId: string, dto: PublishCommunityTemplateDTO, mayEditFlow: boolean): Promise<SavedTemplate> {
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
    assertStepsHavePosition(nodes);
    const { nodes: blanked, blankedFields } = stepsForTemplate(nodes, dto.blankedFields ?? [], this.manifestById, mayEditFlow);
    // categoryIds is @IsOptional() — an omitted list means "leave categories alone",
    // not "clear them". Only replace when the publisher explicitly sent a list
    // (mirrors TemplateService.updateFromSource's identical guard).
    const categoriesChanged = dto.categoryIds !== undefined;
    const prevCategories = template.categories;
    const nextCategories = categoriesChanged ? await this.loadCategories(dto.categoryIds!) : prevCategories;

    // Controlled vocabulary, not prose — applies on both paths (see the doc comment).
    template.categories = nextCategories;
    template.updatedBy = userId;

    const proposedMetadata: PendingTemplateMetadata = {
      name: dto.name,
      description: dto.description ?? null,
      icon: dto.icon ?? null,
      gradient: dto.gradient ?? null,
      attribution: dto.attribution,
    };

    // The scalar columns to write under the version predicate, built to mirror the
    // in-memory mutations below so the returned entity matches what the DB holds.
    let scalarSet: QueryDeepPartialEntity<Template>;
    const mode: CommunityTemplatePublishedPayload['mode'] = isRejected ? 'INITIAL' : 'UPDATE';
    if (isRejected) {
      // Full republish in place: nothing of this template is live (reviewStatus
      // is REJECTED), so there is no live graph OR live catalog text to protect
      // — the metadata is applied directly and the whole row re-enters SCANNING,
      // which screens it exactly like an initial publish.
      applyTemplateMetadata(template, proposedMetadata);
      template.nodes = blanked;
      template.edges = edges;
      template.sourceFlowId = dto.sourceFlowId;
      template.reviewStatus = TemplateReviewStatusENUM.SCANNING;
      template.reviewNote = null;
      template.scanVerdict = null;
      scalarSet = {
        name: proposedMetadata.name,
        description: proposedMetadata.description,
        icon: proposedMetadata.icon,
        gradient: proposedMetadata.gradient,
        attribution: proposedMetadata.attribution,
        nodes: blanked as unknown as QueryDeepPartialEntity<Template>['nodes'],
        edges: edges as unknown as QueryDeepPartialEntity<Template>['edges'],
        sourceFlowId: dto.sourceFlowId,
        reviewStatus: TemplateReviewStatusENUM.SCANNING,
        reviewNote: null,
        scanVerdict: null,
        updatedBy: userId,
      };
    } else {
      // The name is taken at the promotion only, where nobody could tell the publisher (svc-107-04).
      const namesake = await this.templateWrite.createQueryBuilder('t').where('t."organizationId" = :orgId AND lower(t."name") = lower(:name) AND t."templateId" <> :templateId', { orgId, name: dto.name, templateId }).withDeleted().getExists();
      if (namesake) throw new ConflictException('Template name already exists in this scope');
      // LIVE: stage the update; the old graph AND the old metadata stay live
      // until the new ones clear scan/review (SVC-SEC-242).
      template.pendingNodes = blanked;
      template.pendingEdges = edges;
      template.pendingMetadata = proposedMetadata;
      template.pendingReviewStatus = TemplateReviewStatusENUM.SCANNING;
      template.pendingScanVerdict = null;
      scalarSet = {
        pendingNodes: blanked as unknown as QueryDeepPartialEntity<Template>['pendingNodes'],
        pendingEdges: edges as unknown as QueryDeepPartialEntity<Template>['pendingEdges'],
        pendingMetadata: proposedMetadata,
        pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
        pendingScanVerdict: null,
        updatedBy: userId,
      };
    }

    const committed = await this.commitVersionedPublishUpdate(template.templateId, template.lockVersion, scalarSet, prevCategories, nextCategories, categoriesChanged);
    // Reflect the DB-authoritative audit columns the versioned UPDATE wrote
    // (updatedAt=CURRENT_TIMESTAMP, lockVersion+1) on the returned entity, so the
    // caller reads read-your-writes-consistent values instead of the pre-update
    // in-memory snapshot (F4 roulette — the returned updatedAt used to be stale).
    template.updatedAt = committed.updatedAt;
    template.lockVersion = committed.lockVersion;

    await this.events.sendMessage(TEMPLATE_COMMUNITY_PUBLISHED, {
      actorUserId: userId,
      templateId: template.templateId,
      organizationId: orgId,
      mode,
    } satisfies CommunityTemplatePublishedPayload);

    return Object.assign(template, { blankedFields });
  }

  /**
   * Commit a publishUpdate under a DB-enforced optimistic lock
   * (2026-08-13-communitytem-1-1).
   *
   * The pre-check above ("reviewStatus is LIVE/REJECTED, no pending update in
   * flight") is a read-then-check-then-write TOCTOU: `Repository.save()` on
   * TypeORM 1.1.0 bumps the @VersionColumn in the SET clause but never adds it
   * to the WHERE, so two concurrent publishUpdate calls that BOTH pass the
   * pre-check would both last-write-win on the pending columns AND both emit
   * `template.community_published{mode:UPDATE}`, double-firing the scan pipeline
   * — the exact invariant ("only one update in flight") the method claims to
   * enforce. This mirrors the sibling `TemplateService._commitVersionedUpdate`
   * (F2 roulette): a version-predicated conditional UPDATE that the DB rejects
   * (`affected === 0`) when the row's version has moved since we read it, so the
   * loser of the race takes the 409 rather than a silent second event.
   *
   * lockVersion is read + CAS'd server-side (from the row we just loaded), NOT
   * carried on the DTO: unlike a user-facing edit, "one update in flight" is a
   * server invariant, not an optimistic-concurrency token the client supplies —
   * `PublishCommunityTemplateDTO` deliberately has no lockVersion field.
   */
  private async commitVersionedPublishUpdate(
    templateId: string,
    claimedLockVersion: number,
    scalarSet: QueryDeepPartialEntity<Template>,
    prevCategories: Category[],
    nextCategories: Category[],
    categoriesChanged: boolean,
  ): Promise<{ updatedAt: Date; lockVersion: number }> {
    try {
      return await this.dataSource.transaction(async (em) => {
        const result = await em
          .createQueryBuilder()
          .update(Template)
          .set(scalarSet)
          .where('"templateId" = :templateId AND "lockVersion" = :claimed', { templateId, claimed: claimedLockVersion })
          // RETURNING the audit columns the UpdateQueryBuilder writes in THIS
          // statement (updatedAt=CURRENT_TIMESTAMP, lockVersion+1) is the only way
          // to observe them without a second read — publishUpdate threads them
          // onto the returned entity for read-your-writes consistency (F4).
          .returning(['updatedAt', 'lockVersion'])
          .execute();

        if (result.affected === 0) {
          // The row's version advanced between our read and this write — a
          // concurrent publishUpdate (or scan/review promote) won the race and
          // is now the one update in flight. Surface the same 409 the pre-check
          // gives, so exactly one of two racing updates proceeds.
          throw new ConflictException('An update is already in progress for this community template');
        }

        // A version-predicated UPDATE does not maintain the ManyToMany join
        // table, so sync `template_categories` explicitly (delta only) in the
        // same transaction. Categories apply immediately on both paths.
        if (categoriesChanged) {
          const prevIds = new Set(prevCategories.map((c) => c.categoryId));
          const nextIds = new Set(nextCategories.map((c) => c.categoryId));
          const toAdd = nextCategories.filter((c) => !prevIds.has(c.categoryId));
          const toRemove = prevCategories.filter((c) => !nextIds.has(c.categoryId));
          if (toAdd.length > 0 || toRemove.length > 0) {
            await em.createQueryBuilder().relation(Template, 'categories').of(templateId).addAndRemove(toAdd, toRemove);
          }
        }

        // Postgres UPDATE ... RETURNING → result.raw is the row array; the pg
        // driver parses timestamptz→Date and int4→number, so these are the
        // persisted values (not the in-memory snapshot).
        const returned = (result.raw as Array<{ updatedAt: Date; lockVersion: number }>)[0];
        return { updatedAt: returned.updatedAt, lockVersion: returned.lockVersion };
      });
    } catch (err) {
      if (err instanceof ConflictException) throw err;
      // REJECTED-path republish can rename the primary row into a
      // uq_template_name_per_scope collision → documented 409.
      rethrowIfNameCollision(err);
      throw err; // unreachable (rethrowIfNameCollision always throws), kept for control-flow
    }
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

    // Idempotent (the controller advertises the route as such,
    // 2026-08-13-communitytem-1-3): a repeat archive of an already-ARCHIVED row
    // is a no-op — no redundant save, and no second `template.archived` event
    // (every emit writes a mutation-audit row and may fan out to downstream
    // side-effecting consumers).
    if (template.status === TemplateStatusENUM.ARCHIVED) {
      return;
    }

    // Column-scoped UPDATE of only `status` — never a full-entity save() of the
    // findOne snapshot, which (TypeORM 1.1.0 predicates save on PK only, no
    // version WHERE — see optimistic-lock/noClobber int-specs) would re-write
    // EVERY column and silently clobber a concurrent scan/review promote
    // (pendingNodes/reviewStatus/scanVerdict) or a publishUpdate commit that
    // landed between our load and this write, with no 409 (F1 roulette; mirrors
    // TemplateService.archive, templateserv-1-1).
    const result = await this.templateWrite
      .createQueryBuilder()
      .update(Template)
      .set({ status: TemplateStatusENUM.ARCHIVED })
      .where('"templateId" = :templateId AND "organizationId" = :orgId AND "scope" = :scope', { templateId, orgId, scope: TemplateScopeENUM.COMMUNITY })
      .execute();
    if (result.affected === 0) {
      // Row hard-deleted between the findOne above and this write — surface a
      // clean 404 rather than emitting an archive event for a row that is gone.
      throw new NotFoundException(`Community template ${templateId} not found`);
    }

    // Emit from the pre-loaded row's IMMUTABLE identity fields (templateId /
    // scope / organizationId / name) — safe even though we no longer hold a
    // freshly-saved entity, and none of these are touched by the status UPDATE.
    await this.events.sendMessage(TEMPLATE_ARCHIVED, {
      templateId: template.templateId,
      scope: template.scope,
      organizationId: template.organizationId,
      name: template.name,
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
    const thumbsUpByTemplateId = await this.loadThumbsUpCounts(rows.map((t) => t.templateId));
    return rows.map((t) => this.toMyRowDTO(t, thumbsUpByTemplateId.get(t.templateId) ?? 0));
  }

  // ─── listCommunity ───────────────────────────────────────────────────────

  /**
   * Cross-org catalog feed — LIVE + ACTIVE community rows only, paginated with
   * a KEYSET cursor on the stable (createdAt, templateId) tuple
   * (2026-08-13-communitytem-1-2). Reachable by any org member (spec §5);
   * `assertMembership` is the gate since these routes carry
   * `@NoPermissionCheck()` (no single-permission model fits "any org member may
   * browse").
   *
   * Keyset, not OFFSET: the LIVE+ACTIVE membership of this feed mutates under
   * the reader (a template flips LIVE, another is archived), so a base64-OFFSET
   * cursor fed to `.skip(n)` shifts every offset and duplicates or skips the
   * page-boundary row. A `WHERE (createdAt, templateId) < (cursor)` boundary is
   * defined by the last row's own values, so intervening inserts/removes cannot
   * move it.
   *
   * DELIBERATE DEVIATION from a naive `leftJoinAndSelect('t.categories', ...)`
   * on this paginated query: `categories` is a many-to-many (to-many) relation,
   * and combining a to-many `leftJoinAndSelect` with SQL-level `.skip()/.take()`
   * is a known TypeORM footgun — LIMIT/OFFSET applies to the joined (row-per-
   * category) result set, not to distinct templates, silently corrupting both
   * the page contents and `nextCursor` once any template in range has more
   * than one category. Categories are instead loaded in a second, unpaginated
   * bulk fetch keyed by the page's templateIds (same pattern FlowService.listForOrg
   * uses for draftVersion) and merged in before mapping.
   */
  async listCommunity(orgId: string, caller: TemplateCaller, limit?: number, cursor?: string): Promise<CommunityTemplateListResponseDTO> {
    this.assertMembership(orgId, caller);

    const take = Math.min(Math.max(limit ?? 30, 1), 100);
    const decodedCursor = decodeCommunityCursor(cursor);

    const qb = this.templateRead
      .createQueryBuilder('t')
      .comment('@cross-org: community catalog is global-by-design (spec §5)')
      .leftJoin(Organization, 'org', 'org."organizationId" = t."organizationId"')
      .addSelect('org.name', 'orgName')
      // Full microsecond-precision createdAt for the keyset cursor. The hydrated
      // entity's `createdAt` is a JS Date (ms only); encoding that would truncate
      // the boundary and could skip a row sharing its millisecond (F3 roulette).
      // Normalize to UTC before formatting so the literal "Z" is honest and the
      // string round-trips through `::timestamptz` losslessly.
      .addSelect(`to_char(t."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, 'createdAtRaw')
      .addSelect((sub) => sub.select('COUNT(*)').from(TemplateRating, 'r').where('r."templateId" = t."templateId"'), 'thumbsUpCount')
      .addSelect((sub) => sub.select('COUNT(*)').from(TemplateRating, 'r2').where('r2."templateId" = t."templateId" AND r2."userId" = :viewerId'), 'viewerThumb')
      .setParameter('viewerId', caller.userId)
      .where(`t."scope" = 'COMMUNITY' AND t."status" = 'ACTIVE' AND t."reviewStatus" = 'LIVE' AND t."deletedDate" IS NULL`);

    if (decodedCursor) {
      // Row-value (tuple) comparison: matches the (createdAt DESC, templateId DESC)
      // ordering below — "strictly older than the last row I saw". The cursor
      // createdAt is a µs-precision string cast to timestamptz, so the boundary is
      // compared at the column's full resolution (no ms-truncation skip, F3).
      qb.andWhere('(t."createdAt", t."templateId") < (:cursorCreatedAt::timestamptz, :cursorTemplateId)', {
        cursorCreatedAt: decodedCursor.createdAt,
        cursorTemplateId: decodedCursor.templateId,
      });
    }

    qb.orderBy('t.createdAt', 'DESC')
      .addOrderBy('t.templateId', 'DESC')
      .take(take + 1);

    const { entities, raw } = await qb.getRawAndEntities<CommunityRawRow>();

    const hasMore = entities.length > take;
    const pageEntities = hasMore ? entities.slice(0, take) : entities;
    const pageRaw = hasMore ? raw.slice(0, take) : raw;
    const lastRow = pageEntities[pageEntities.length - 1];
    const lastRaw = pageRaw[pageEntities.length - 1];
    // Encode the boundary's FULL-precision createdAt (the raw to_char column), not
    // the ms-truncated entity Date, so page N+1's `< cursor` can't skip a row
    // sharing the boundary's millisecond (F3 roulette).
    const nextCursor = hasMore && lastRow && lastRaw?.createdAtRaw ? encodeCommunityCursor(lastRaw.createdAtRaw, lastRow.templateId) : null;

    const categoriesByTemplateId = await this.loadCategoriesByTemplateId(pageEntities.map((t) => t.templateId));

    const items = pageEntities.map((t, i) => {
      const r = pageRaw[i];
      return toCommunityTemplateRowDTO(
        { ...t, categories: categoriesByTemplateId.get(t.templateId) ?? [] },
        {
          thumbsUpCount: Number(r.thumbsUpCount ?? 0),
          viewerHasThumbsUp: Number(r.viewerThumb ?? 0) > 0,
          orgName: r.orgName ?? null,
        },
      );
    });

    return { items, nextCursor };
  }

  // ─── getDetail ───────────────────────────────────────────────────────────

  /**
   * Single LIVE community template, with its (already-blanked) graph. Filters
   * by reviewStatus=LIVE unconditionally — a pending/rejected/suspended row
   * 404s for every caller, including the publisher's own org (the publisher
   * reads their in-flight state via `listMine`, not this route).
   *
   * No pagination here, so (unlike listCommunity) it's safe to
   * `leftJoinAndSelect('t.categories', ...)` directly — a single WHERE
   * templateId=:id can only ever hydrate one entity, so TypeORM's raw→entity
   * grouping correctly merges every category-joined raw row into that one
   * entity with no risk of the skip/take corruption listCommunity avoids.
   */
  async getDetail(orgId: string, caller: TemplateCaller, templateId: string): Promise<CommunityTemplateDetailDTO> {
    this.assertMembership(orgId, caller);

    const qb = this.templateRead
      .createQueryBuilder('t')
      .comment('@cross-org: community catalog detail is global-by-design (spec §5)')
      .leftJoinAndSelect('t.categories', 'cat')
      .leftJoin(Organization, 'org', 'org."organizationId" = t."organizationId"')
      .addSelect('org.name', 'orgName')
      .addSelect((sub) => sub.select('COUNT(*)').from(TemplateRating, 'r').where('r."templateId" = t."templateId"'), 'thumbsUpCount')
      .addSelect((sub) => sub.select('COUNT(*)').from(TemplateRating, 'r2').where('r2."templateId" = t."templateId" AND r2."userId" = :viewerId'), 'viewerThumb')
      .setParameter('viewerId', caller.userId)
      .where(`t."templateId" = :templateId AND t."scope" = 'COMMUNITY' AND t."status" = 'ACTIVE' AND t."reviewStatus" = 'LIVE' AND t."deletedDate" IS NULL`, { templateId });

    const { entities, raw } = await qb.getRawAndEntities<CommunityRawRow>();
    const t = entities[0];
    if (!t) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
    const r = raw[0];

    // SVC-SEC-146 serve backstop: the mapper serves `t.nodes` verbatim, and its
    // "already-blanked" premise only holds for rows published AFTER the publish
    // blanker was fixed. A COMMUNITY row published while the blanker was a no-op
    // still carries secrets at rest, so re-blank the server-authoritative fields
    // (SECRET/SECRET_FILE/CONNECTOR_INSTANCE + content heuristic) here, at the
    // cross-org serialization boundary, before mapping. Idempotent for post-fix
    // rows; the only line of defense for historical ones (no DB migration).
    t.nodes = blankSecretFieldsForServe(t.nodes ?? [], this.manifestById);

    return toCommunityTemplateDetailDTO(t, {
      thumbsUpCount: Number(r.thumbsUpCount ?? 0),
      viewerHasThumbsUp: Number(r.viewerThumb ?? 0) > 0,
      orgName: r.orgName ?? null,
    });
  }

  // ─── Private helpers ─────────────────────────────────────────────────────

  /**
   * Gate for the cross-org catalog/detail routes (`@NoPermissionCheck()` —
   * see class doc / controller). Any org member may browse; a caller with no
   * membership in `orgId` is refused. No PLATFORM_ADMIN bypass (plan decision 7
   * is unconditional on membership).
   */
  private assertMembership(orgId: string, caller: TemplateCaller): void {
    if (!caller.membershipOrgIds.includes(orgId)) {
      throw new ForbiddenException('Caller is not a member of this organization');
    }
  }

  /**
   * Bulk categories fetch for a page of templateIds — see listCommunity's doc
   * for why this is separate from the main paginated query.
   *
   * `templates` reads cross-org here (a page can span any org's published
   * templates), same as the QueryBuilder reads above. `find()` accepts a
   * `comment` option (TypeORM's `FindOneOptions.comment`, inherited by
   * `FindManyOptions`) that is threaded into the generated SQL exactly like
   * `QueryBuilder.comment()` — confirmed via
   * `typeorm/find-options/FindOptionsUtils.js` — so the `@cross-org` marker
   * works here without dropping to a QueryBuilder.
   */
  private async loadCategoriesByTemplateId(templateIds: string[]): Promise<Map<string, Category[]>> {
    const map = new Map<string, Category[]>();
    if (templateIds.length === 0) return map;

    const rows = await this.templateRead.find({
      where: { templateId: In(templateIds) },
      relations: { categories: true },
      // Restrict the ROOT selection to just the PK (the categories join key) so
      // this hydration does NOT re-fetch the page's heavy jsonb columns
      // (nodes/edges/pendingNodes/pendingEdges/pendingMetadata) that we already
      // have on the main-query entities and only need `categories` from here (F2
      // roulette). The `categories` relation stays fully hydrated — `select`
      // prunes the root entity's own columns, not the joined relation's.
      select: { templateId: true },
      comment: '@cross-org: community catalog category hydration',
    });
    for (const row of rows) {
      map.set(row.templateId, row.categories ?? []);
    }
    return map;
  }

  /**
   * Bulk thumbs-up counts for a set of templateIds (community-templates Task
   * 8 backfill — `listMine` previously returned a `0` placeholder here).
   * `template_ratings` has no `organizationId` column (cross-org by design —
   * see the `TemplateRating` entity doc), so no `@cross-org` marker applies;
   * it is not in `MissingOrgFilterGuard`'s `TENANT_SCOPED_TABLES` list.
   */
  private async loadThumbsUpCounts(templateIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (templateIds.length === 0) return map;

    const rows = await this.ratingRead
      .createQueryBuilder('r')
      .select('r."templateId"', 'templateId')
      .addSelect('COUNT(*)', 'count')
      .where('r."templateId" IN (:...templateIds)', { templateIds })
      .groupBy('r."templateId"')
      .getRawMany<{ templateId: string; count: string }>();

    for (const row of rows) {
      map.set(row.templateId, Number(row.count));
    }
    return map;
  }

  private toMyRowDTO(t: Template, thumbsUpCount: number): MyCommunityTemplateRowDTO {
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
      thumbsUpCount,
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
