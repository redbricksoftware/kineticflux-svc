import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { isCursorTime } from '../../shared/cursorTime.js';
import type { GraphUpgrade } from '@kineticflux/shared-dto/upgrade';
import { InjectRepository } from '@nestjs/typeorm';
import {
  COMPONENT_NODE_TYPE,
  CreateFlowDTO,
  Flow,
  FlowVersion,
  type FlowGraph,
  type FlowGraphWarning,
  FlowRowDTO,
  FlowSecretBinding,
  SecretRef,
  Template,
  TemplateInstall,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  UpdateFlowDTO,
  type FlowInterfaceDTO,
  type FlowIoFieldDTO,
  type ValidationError,
  uuidv7,
  InputTypeENUM,
} from '@kineticflux/shared-dto';
import { secretsOf } from '../../agents/agentSecretsPolicy.js';
import type { ComponentUpgradeDTO } from '../dto/componentUpgrade.dto.js';
import { type ComponentUpgradeError, liveGraph, MANIFEST_BY_ID, openUpgrades } from '../liveGraph.js';
import { knownSteps, refuseNewer, refuseNoVersion, unknownSteps, withVersions } from '../stepVersions.js';
import { keepHiddenSecrets, marksWithoutValue } from '../../assist/tools/mutation/config-secrets.js';
import { SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { normalizeFlowIoType } from '@kineticflux/shared-dto/utils/flowIoToZod';
import { DataSource, EntityManager, MoreThan, Repository, In } from 'typeorm';
import { getFlowSizeLimits } from '../dto/sizeLimits.js';
import { namesOfMembers } from '../../shared/db/namesOfMembers.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { flushPendingEmits, type PendingEmit } from '../../shared/events/pendingEmit.js';
import { isSecretId, notForFlows } from '../../secretRefs/secretRefNames.js';
import { type NewSecrets, SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { graphForTriggers, type TriggerReconcile, TriggerSyncService } from '../../triggers/services/triggerSync.service.js';
import { TEMPLATE_INSTALLED } from '../../templates/events/template.events.js';
import { FlowGraphValidator } from './flowGraph.validator.js';
import { FlowVersionService } from './flowVersion.service.js';
import { computeDuplicateName } from './flowNaming.js';
import { assertWebhookAddress, assertWebhookSecret } from './flowWebhook.js';
import { type FlowWithTriggerSecretsDTO, withTriggerSecrets } from '../dto/flowWithTriggerSecrets.dto.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { StaticNeedValidationService, type TierValidationError } from '../../tiers/services/static-need-validation.service.js';
import { memoryOnAgent } from '../../runs/services/memoryOnAgent.js';
import { cancelWaitingRunsOfDeletedFlows } from '../../runs/services/runsOfDeletedFlows.js';
import { personOrNull } from '../../shared/events/personOrNull.js';

/** What keeps a graph from running or from being published. */
export type ReadinessError = ValidationError | ComponentUpgradeError | TierValidationError;

/** A trigger that publishing leaves off, because a person switched it off or no reason is known. */
export interface TriggerSwitchedOffWarning {
  code: 'TRIGGER_SWITCHED_OFF';
  nodeId: string;
}

export type PublishWarning = FlowGraphWarning | TriggerSwitchedOffWarning;

export interface PublishResult {
  flowId: string;
  publishedVersionId: string;
  publishedVersionNumber: number;
  publishedAt: Date;
  /** Mistakes in the published graph that did not stop it from being published. */
  warnings: PublishWarning[];
  /** Of triggers that did not exist before, for a graph that was stored without them. */
  triggerSecrets: TriggerSecretReveal[];
}

export interface RevertResult {
  flowId: string;
  publishedVersionId: string;
  publishedVersionNumber: number;
  publishedAt: Date;
  triggerSecrets: TriggerSecretReveal[];
}

export type TriggerSecretReveal = { vertexId: string; signingSecret?: string; pollingSecret?: string };

/** What `updateData` saved. */
export interface SavedDraft {
  flowVersionId: string;
  triggerSecrets: TriggerSecretReveal[];
}

export interface UpdateFlowResult {
  flow: Flow;
  triggerSecrets: TriggerSecretReveal[];
}

/**
 * Reader-side projection of a stamped interface's field types (FLOWIO-TYPES).
 *
 * Rows stamped BEFORE the stamp-time normalizer landed still carry lowercase /
 * alias types (`'string'`, `'json'`), which web's run-input form renders with the
 * wrong editor — the presentation half of the double-wrapped-value bug. Map them
 * to the canonical FlowIoTypeENUM on the way out so every reader sees one
 * vocabulary, without a migration or a republish.
 *
 * Deliberately NON-throwing, unlike the write/enqueue/toolset paths: a type this
 * can't map passes through verbatim rather than 500ing a read. Loud-fail belongs
 * where bad data is being ACCEPTED, not where it is being displayed.
 *
 * Projection only — nothing is mutated or persisted, and the interface `hash`
 * (computed over the stored values) is deliberately left untouched.
 */
function projectFieldTypes(fields: FlowIoFieldDTO[] | undefined): FlowIoFieldDTO[] | undefined {
  if (!Array.isArray(fields)) return fields;
  return fields.map((f) => {
    try {
      const normalized = normalizeFlowIoType(f?.type, f?.name);
      return normalized === f.type ? f : { ...f, type: normalized };
    } catch {
      return f;
    }
  });
}

type NamedVersion = FlowVersion & { createdByName: string | null };

/** A flow as the editor reads it: with the names of who locked it and who saved the versions. */
export type FlowForEditor = Flow & { lockedByName: string | null; draftVersion?: NamedVersion | null; publishedVersion?: NamedVersion | null };

/** Versions of a flow that are looked through for what a person saved while the assistant worked. */
const MAX_SAVED_MEANWHILE = 50;
const SECRETS_NOT_FOUND = 'One or more secret references are not found in this organization';

@Injectable()
export class FlowService {
  private readonly logger = new Logger(FlowService.name);

  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly versionRead: Repository<FlowVersion>,
    private readonly dataSource: DataSource,
    private readonly validator: FlowGraphValidator,
    private readonly events: KFEventEmitterV2,
    private readonly flowVersionService: FlowVersionService,
    private readonly artifactValidation: ArtifactValidationService,
    private readonly triggerSync: TriggerSyncService,
    private readonly staticNeedValidation: StaticNeedValidationService,
    private readonly secretRefs: SecretRefService,
  ) {}

  /**
   * The new flow is live at once only if its creator may publish and `publish()` would accept the graph
   * and its schedules. Otherwise it is a draft: this route asks for FLOW_EDIT alone (svc-057-02, svc-058-04, D116).
   */
  async create(organizationId: string, dto: CreateFlowDTO, actorUserId: string, mayPublish = false): Promise<FlowWithTriggerSecretsDTO> {
    // Asks DNS, so before the transaction.
    if (dto.webhookUrl) await assertWebhookAddress(dto.webhookUrl);
    // The secrets of its triggers are named after it, before the transaction that creates it.
    const flowId = uuidv7();
    const {
      created: flow,
      triggerSecrets,
      events,
    } = await this.secretRefs.transactionWithNewSecrets(organizationId, {}, actorUserId, async (em, secrets) => {
      if (dto.basedOnTemplateId) await this.assertTemplateVisible(em, organizationId, dto.basedOnTemplateId);
      const graphData: FlowGraph = dto.data && dto.basedOnTemplateId ? this.validator.sanitizeForTemplate(dto.data) : this.withSecretIds(this.withHiddenValues(dto.data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, null));

      return this.insertFlowWithV1(
        em,
        secrets,
        {
          flowId,
          organizationId,
          name: dto.name,
          description: dto.description ?? null,
          icon: dto.icon ?? null,
          gradient: dto.gradient ?? null,
          isActive: true,
          basedOnTemplateId: dto.basedOnTemplateId ?? null,
          flowFailureContact: dto.flowFailureContact ?? null,
          webhookUrl: dto.webhookUrl ?? null,
          webhookSecretRefId: dto.webhookSecretRefId ?? null,
          publish: mayPublish,
          // User-supplied graph — must be structurally validated.
          validate: true,
        },
        graphData,
        actorUserId,
      );
    });

    // F2 (roulette): emit ONLY after the transaction commits — the binding diffs
    // collected inside the txn plus the domain event, so no cross-connection
    // @OnEvent consumer can observe an event for a mutation that then rolled back.
    await this.flushEvents([
      ...events,
      {
        via: 'send',
        name: 'flow.created',
        payload: {
          flowId: flow.flowId,
          organizationId,
          basedOnTemplateId: flow.basedOnTemplateId,
          createdBy: actorUserId,
        },
      },
    ]);

    if (dto.basedOnTemplateId) {
      await this.recordCommunityInstall(dto.basedOnTemplateId, organizationId);
    }

    return withTriggerSecrets(flow, triggerSecrets);
  }

  /** The flow keeps a template from being deleted, so it may name only one that its organization can see. */
  private async assertTemplateVisible(em: EntityManager, organizationId: string, templateId: string): Promise<void> {
    const visible = await em.getRepository(Template).findOne({
      where: [
        { templateId, scope: TemplateScopeENUM.PLATFORM },
        { templateId, scope: TemplateScopeENUM.COMMUNITY, reviewStatus: TemplateReviewStatusENUM.LIVE },
        { templateId, organizationId },
      ],
      select: { templateId: true },
    });
    if (!visible) throw new NotFoundException(`Template ${templateId} not found`);
  }

  /**
   * Best-effort community-template install counter (community-templates
   * Task 7, plan decision 8; per-org dedupe added spec-2 §12 hardening): a
   * counter/event failure must NEVER fail flow creation, so every error is
   * caught and logged, never re-thrown.
   *
   * `installCount` counts DISTINCT installing orgs, not raw instantiate events.
   * A client can supply any `basedOnTemplateId`, so without dedupe a single
   * `FLOW_CREATE` caller could replay it to inflate the public counter and spam
   * `template.installed` (security review §12 finding). The `template_installs`
   * row (unique `(templateId, organizationId)`) makes the increment idempotent
   * per org: only the org's FIRST install of a LIVE community template counts.
   *
   * Ordering: a LIVE-community lookup gates the work so the common regular
   * (PLATFORM/ORG) install path no-ops with no claim row and no warning; then
   * an `orIgnore` insert claims the per-org slot — a conflict means this org
   * already counted, so we neither re-increment nor re-emit. The
   * `template.installed` event fires only AFTER the transaction commits.
   */
  private async recordCommunityInstall(templateId: string, installingOrgId: string): Promise<void> {
    try {
      const counted = await this.dataSource.transaction(async (em) => {
        // Only LIVE community templates have install-count semantics. A
        // basedOnTemplateId pointing at a PLATFORM/ORG template, a non-LIVE
        // community template, or a missing id is the regular-install common
        // case → no-op with no claim row.
        const live = await em.getRepository(Template).findOne({
          where: { templateId, scope: TemplateScopeENUM.COMMUNITY, reviewStatus: TemplateReviewStatusENUM.LIVE },
          select: { templateId: true },
        });
        if (!live) return false;

        // Claim this org's install slot. orIgnore → a conflict (this org
        // already installed) returns no identifiers, so we count nothing again.
        const claim = await em.createQueryBuilder().insert().into(TemplateInstall).values({ templateId, organizationId: installingOrgId }).orIgnore().execute();
        const firstInstallForOrg = (claim.identifiers?.[0]?.installId ?? null) !== null;
        if (!firstInstallForOrg) return false;

        await em
          .createQueryBuilder()
          .comment('@cross-org: community-template install counter (LIVE community rows only)')
          .update(Template)
          .set({ installCount: () => '"installCount" + 1' })
          .where(`"templateId" = :templateId AND "scope" = 'COMMUNITY' AND "reviewStatus" = 'LIVE'`, { templateId })
          .execute();
        return true;
      });
      if (counted) {
        await this.events.sendMessage(TEMPLATE_INSTALLED, { templateId, organizationId: installingOrgId });
      }
    } catch (err) {
      this.logger.warn(`community install counter failed for template ${templateId}: ${String(err)}`);
    }
  }

  /**
   * Server-side flow copy. Reads the source flow's current graph (draft, falling
   * back to published) and presentation metadata, computes an incremented name,
   * and creates a NEW draft-only flow: `isActive = true` but `publishedVersionId
   * = null` so any copied schedule/webhook trigger vertices cannot fire until the
   * copy is explicitly published. Org-scoped — a cross-org / missing source 404s.
   * Outbound webhook config is intentionally NOT copied.
   */
  async duplicate(organizationId: string, sourceFlowId: string, actorUserId: string): Promise<FlowWithTriggerSecretsDTO> {
    const source = await this.findOne(organizationId, sourceFlowId);
    const graphData: FlowGraph = (source as Flow & { data?: FlowGraph }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

    const existing = await this.flowReadRepo.find({ where: { organizationId }, select: { name: true } });
    const existingNames = new Set(existing.map((f) => f.name));
    const newName = computeDuplicateName(source.name, existingNames);

    // The secrets of its triggers are named after it, before the transaction that creates it.
    const flowId = uuidv7();
    const {
      created: flow,
      triggerSecrets,
      events,
    } = await this.secretRefs.transactionWithNewSecrets(organizationId, {}, actorUserId, async (em, secrets) => {
      return this.insertFlowWithV1(
        em,
        secrets,
        {
          flowId,
          organizationId,
          name: newName,
          description: source.description ?? null,
          icon: source.icon ?? null,
          gradient: source.gradient ?? null,
          isActive: true,
          basedOnTemplateId: source.basedOnTemplateId ?? null,
          flowFailureContact: source.flowFailureContact ?? null,
          executionTargetAgentId: source.executionTargetAgentId ?? null,
          publish: false,
          // The source graph is already-persisted, previously-validated version
          // data. Like revert(), copy it verbatim and only rebuild bindings —
          // do NOT re-run structure validation. This trusts stored data and
          // lets a user duplicate a drifted flow to fix it in the copy (which is
          // an unpublished draft; the publish gate still enforces completeness).
          validate: false,
        },
        graphData,
        actorUserId,
      );
    });

    // F2 (roulette): emit after commit (binding diffs + domain event).
    await this.flushEvents([
      ...events,
      {
        via: 'send',
        name: 'flow.created',
        payload: {
          flowId: flow.flowId,
          organizationId,
          basedOnTemplateId: flow.basedOnTemplateId,
          createdBy: actorUserId,
          duplicatedFromFlowId: sourceFlowId,
        },
      },
    ]);

    return withTriggerSecrets(flow, triggerSecrets);
  }

  /**
   * Shared transactional body for create() and duplicate(): saves the Flow row,
   * bootstraps v1, wires pointers, and rebuilds secret bindings and triggers. `publish` asks
   * for publishedVersionId to be set to v1, which is done if the graph is complete and its schedules can run.
   * MUST run inside a transaction (`em`).
   */
  private async insertFlowWithV1(
    em: EntityManager,
    secrets: NewSecrets,
    fields: {
      flowId: string;
      organizationId: string;
      name: string;
      description: string | null;
      icon: string | null;
      gradient: string | null;
      isActive: boolean;
      basedOnTemplateId: string | null;
      flowFailureContact: string | null;
      webhookUrl?: string | null;
      webhookSecretRefId?: string | null;
      executionTargetAgentId?: string | null;
      publish: boolean;
      validate: boolean;
    },
    sent: FlowGraph,
    actorUserId: string,
  ): Promise<{ created: Flow; triggerSecrets: TriggerSecretReveal[]; events: PendingEmit[] }> {
    // Every step of a new flow is new, also when it comes from a template. A copy holds what its original holds.
    const graphData = fields.validate ? await this.withStepVersions(em, sent, fields.organizationId, fields.flowId, null) : sent;
    const { graph: live, steps: liveSteps } = liveGraph(graphData);
    if (fields.validate) {
      this.refuseNewerSteps(liveSteps, 'saved');
      await this.validateGraphStructure(live, fields.organizationId, em);
    }
    // Decided before anything is saved, so that a flow which goes live never lacks one of its triggers.
    const publish = fields.publish && openUpgrades(liveSteps).length === 0 && (await this.whyNotPublishable(live, fields.organizationId, em)) === null && (await this.triggerSync.findInvalidSchedules(em, fields.organizationId, live)).length === 0;
    if (fields.webhookSecretRefId) await assertWebhookSecret(em, fields.organizationId, fields.webhookSecretRefId);
    // Like publish(): a flow that goes live needs its connections (D19, svc-929-01).
    if (publish) await this.flowVersionService.lockConnectorInstances(em, fields.organizationId, live);

    const created: Flow = await em.save(Flow, {
      flowId: fields.flowId,
      organizationId: fields.organizationId,
      name: fields.name,
      description: fields.description,
      icon: fields.icon,
      gradient: fields.gradient,
      isActive: fields.isActive,
      basedOnTemplateId: fields.basedOnTemplateId,
      isLocked: false,
      lockedByUserId: null,
      lockedAt: null,
      publishedVersionId: null,
      draftVersionId: null,
      flowFailureContact: fields.flowFailureContact,
      webhookUrl: fields.webhookUrl ?? null,
      webhookSecretRefId: fields.webhookSecretRefId ?? null,
      ...(fields.executionTargetAgentId !== undefined ? { executionTargetAgentId: fields.executionTargetAgentId } : {}),
    });

    const v1 = await this.flowVersionService.createNewVersion(em, {
      organizationId: fields.organizationId,
      flowId: created.flowId,
      createdByUserId: actorUserId,
      data: graphData,
      overrideVersionNumber: 1,
    });

    const publishedVersionId = publish ? v1.flowVersionId : null;
    await em.update(Flow, { flowId: created.flowId, organizationId: fields.organizationId }, { publishedVersionId, draftVersionId: v1.flowVersionId });

    if (publish) await em.update(FlowVersion, { flowVersionId: v1.flowVersionId, organizationId: fields.organizationId }, { publishedAt: new Date() });

    created.publishedVersionId = publishedVersionId;
    created.draftVersionId = v1.flowVersionId;

    // v1 is BOTH pointers (create) or the draft alone (duplicate) — either way
    // it is the only live version, so there is nothing else to retain.
    //
    // F1 (roulette): a validate=false caller (duplicate) is copying an
    // already-persisted, trusted graph, exactly like revert(). Route it through
    // the LENIENT binding path so a secret soft-deleted (isActive=false) while
    // still wired into the source graph is dropped+logged rather than 422ing the
    // copy — the strict active-membership throw is for newly-authored graphs
    // (create/update), where a dangling ref is a real user error to reject.
    const bindingEvents = by(actorUserId, await this.rebuildBindings(em, fields.organizationId, created.flowId, graphData, v1.flowVersionId, [], !fields.validate));
    const triggers = await this.triggerSync.rebuildForFlow(em, secrets, fields.organizationId, created.flowId, live, actorUserId);

    return { created, triggerSecrets: triggers.secrets, events: [...bindingEvents, ...triggers.events] };
  }

  async findOne(organizationId: string, flowId: string, options: { fromWriter?: boolean } = {}): Promise<Flow> {
    const repo = options.fromWriter ? this.dataSource.getRepository(Flow) : this.flowReadRepo;
    const flow = await repo.findOne({
      where: { flowId, organizationId },
      relations: {
        draftVersion: true,
        publishedVersion: true,
      },
    });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
    // Surface the draft graph (or published, fallback) on the entity itself so
    // GET /flows/:flowId responses include `data` at the top level. The Flow
    // table has no `data` column post-versioning; the API contract still
    // exposes it for the editor and downstream consumers.
    const draftData = flow.draftVersion?.data;
    const publishedData = flow.publishedVersion?.data;
    (flow as Flow & { data?: FlowGraph }).data = draftData ?? publishedData ?? undefined;
    return flow;
  }

  async findForEditor(organizationId: string, flowId: string): Promise<FlowForEditor> {
    const flow = await this.findOne(organizationId, flowId);
    const nameOf = await namesOfMembers(this.flowReadRepo.manager, organizationId, [flow.lockedByUserId, flow.draftVersion?.createdByUserId, flow.publishedVersion?.createdByUserId]);
    for (const version of [flow.draftVersion, flow.publishedVersion]) {
      if (version) Object.assign(version, { createdByName: nameOf(version.createdByUserId) });
    }
    return Object.assign(flow, { lockedByName: nameOf(flow.lockedByUserId) }) as FlowForEditor;
  }

  /**
   * Thin wrapper used by feature areas (e.g. AssistService) that consume
   * FlowService through a string-token injection contract. Returns a
   * minimal projection — `id` (== flowId), `data` (from draftVersion), its `flowVersionId`, and the
   * `basedOnTemplateId` linkage — without surfacing the full Flow row.
   * `fromWriter` is for a caller that writes the graph back.
   */
  async getById(organizationId: string, flowId: string, options?: { fromWriter?: boolean }): Promise<{ id: string; data: unknown; flowVersionId: string | null; basedOnTemplateId: string | null }> {
    const flow = await this.findOne(organizationId, flowId, options);
    const draftData = flow.draftVersion?.data;
    const publishedData = flow.publishedVersion?.data;
    return {
      id: flow.flowId,
      data: draftData ?? publishedData ?? null,
      flowVersionId: flow.draftVersionId ?? flow.publishedVersionId ?? null,
      basedOnTemplateId: flow.basedOnTemplateId ?? null,
    };
  }

  /**
   * AssistService-only entry point for replacing graph data in-place. Routes
   * through the validated `update` path so size limits + secret bindings stay
   * consistent. Returns the reveal-once triggerSecrets envelope so the Assist
   * turn can push a `trigger-secret` SSE event to the human (the plaintext is
   * never put into the LLM context). `guard` runs in the transaction of the save,
   * with the flow locked, and refuses it by throwing. `expectedVersionId` is the version
   * that the graph started from, null when the flow had none: see `update`.
   */
  async updateData(organizationId: string, flowId: string, data: FlowGraph, actorUserId?: string, guard?: (em: EntityManager) => Promise<void>, expectedVersionId?: string | null): Promise<SavedDraft> {
    const { flow, triggerSecrets } = await this.update(organizationId, flowId, { data, expectedVersionId: expectedVersionId as string | undefined }, actorUserId ?? 'system', guard);
    return { flowVersionId: flow.draftVersionId!, triggerSecrets };
  }

  /** The draft, or the published version if there is none, or the published version alone. From the writer: it is compared with what is started next. */
  async currentVersion(organizationId: string, flowId: string, which: 'draft' | 'published'): Promise<{ flowVersionId: string; graph: FlowGraph } | null> {
    const flow = await this.findOne(organizationId, flowId, { fromWriter: true });
    const version = (which === 'draft' ? flow.draftVersion : null) ?? flow.publishedVersion;
    return version ? { flowVersionId: version.flowVersionId, graph: version.data } : null;
  }

  /** The graph of one version, null if it is gone. */
  async graphOfVersion(organizationId: string, flowId: string, flowVersionId: string): Promise<FlowGraph | null> {
    const version = await this.dataSource.getRepository(FlowVersion).findOne({ where: { flowVersionId, flowId, organizationId } });
    return version?.data ?? null;
  }

  /** The 409 for a caller that has seen another version. Only this case costs the extra queries. */
  private async staleVersion(em: EntityManager, organizationId: string, currentVersionId: string): Promise<ConflictException> {
    const version = await em.findOne(FlowVersion, { where: { flowVersionId: currentVersionId, organizationId } });
    return new ConflictException({
      // NOT 'FLOW_VERSION_CONFLICT' — FlowVersionService.createNewVersion() already
      // throws that for a (flowId, versionNumber) unique-violation, which is an
      // unrelated retryable condition. Reusing it would make the editor surface a
      // concurrent-editor dialog for a version-number collision.
      code: 'FLOW_VERSION_STALE',
      currentVersionId,
      currentVersionNumber: version?.versionNumber ?? null,
      updatedByUserId: version?.createdByUserId ?? null,
      updatedByName: (await namesOfMembers(em, organizationId, [version?.createdByUserId]))(version?.createdByUserId),
      updatedAt: version?.standardFields?.createdDate ?? null,
    });
  }

  /** What was saved after the version `sinceVersionId`, or at all if it is null, the oldest first. From the writer: it is asked for right after a save. */
  async graphsSavedSince(organizationId: string, flowId: string, sinceVersionId: string | null): Promise<FlowGraph[]> {
    const versions = this.dataSource.getRepository(FlowVersion);
    const since = sinceVersionId && (await versions.findOne({ where: { flowVersionId: sinceVersionId, flowId, organizationId }, select: { flowVersionId: true, versionNumber: true } }));
    const later = await versions.find({ where: { flowId, organizationId, versionNumber: MoreThan(since ? since.versionNumber : 0) }, order: { versionNumber: 'DESC' }, take: MAX_SAVED_MEANWHILE });
    return later.reverse().map((v) => v.data);
  }

  /**
   * Lists flows for an org with keyset (seek) pagination (XC-dos-limits-F2;
   * roulette-F4 converted this from a mutable offset to a stable keyset).
   *
   * `limit` is capped at MAX_LIST_FLOWS (200) server-side so a large org cannot
   * force svc to hydrate unbounded rows in one shot. The graphs stay in the
   * database, which returns only the component ids of each draft (svc-058-06).
   *
   * Ordering is `(updatedDate DESC, flowId DESC)` — `flowId` is the unique
   * tiebreaker that makes the order total (rows with equal `updatedDate` no
   * longer sort non-deterministically). The `cursor` encodes the LAST row's
   * `(updatedDate, flowId)` tuple; the next page is `WHERE (updatedDate, flowId)
   * < (cursor.updatedDate, cursor.flowId)`, so a concurrent edit that bumps a
   * row's `updatedDate` (an @UpdateDateColumn) between pages can no longer make a
   * row duplicate onto the next page or skip past it — the bug the old
   * `skip`-offset had under this same mutable sort key. The cursor is opaque
   * base64 (no caller parses it — FlowController + the Assist list-flows tool
   * pass it straight through), so this internal format change is caller-safe.
   * Returns `{ items, nextCursor }` — the same envelope as the runs list.
   */
  async listForOrg(organizationId: string, limit?: number, cursor?: string): Promise<{ items: FlowRowDTO[]; nextCursor: string | null }> {
    const MAX_LIST_FLOWS = 200;
    const take = Math.min(typeof limit === 'number' && limit > 0 ? limit : MAX_LIST_FLOWS, MAX_LIST_FLOWS);
    const decodedCursor = decodeFlowCursor(cursor);

    // QueryBuilder (not find()) so the keyset predicate can be a Postgres
    // row-value comparison. The repo's createQueryBuilder still applies the
    // @DeleteDateColumn soft-delete filter automatically (no .withDeleted()), so
    // soft-deleted flows stay excluded — N3, same guarantee as the old find().
    const qb = this.flowReadRepo
      .createQueryBuilder('f')
      .select(['f.flowId', 'f.organizationId', 'f.name', 'f.description', 'f.icon', 'f.gradient', 'f.isActive', 'f.basedOnTemplateId', 'f.flowFailureContact', 'f.draftVersionId', 'f.standardFields.createdDate', 'f.standardFields.updatedDate'])
      // As text, because a Date has only milliseconds, and the rows between two would be skipped. (svc-058-05)
      .addSelect(`to_char(f."updatedDate" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`, 'updatedText')
      .addSelect(DRAFT_COMPONENT_IDS_SQL, 'componentIds')
      .where('f.organizationId = :organizationId', { organizationId })
      .orderBy('f."updatedDate"', 'DESC')
      .addOrderBy('f."flowId"', 'DESC')
      .take(take + 1); // fetch one extra to detect whether a next page exists
    if (decodedCursor) {
      qb.andWhere('(f."updatedDate", f."flowId") < (:cursorUpdated::timestamptz, :cursorId::uuid)', {
        cursorUpdated: decodedCursor.updatedDate,
        cursorId: decodedCursor.flowId,
      });
    }
    const { entities: rows, raw } = await qb.getRawAndEntities<{ updatedText: string; componentIds: string[] | null }>();

    const hasMore = rows.length > take;
    const pageRows = hasMore ? rows.slice(0, take) : rows;
    const nextCursor = hasMore ? encodeFlowCursor(raw[take - 1].updatedText, rows[take - 1].flowId) : null;

    const items = pageRows.map((f, i) => {
      return {
        flowId: f.flowId,
        organizationId: f.organizationId,
        name: f.name,
        description: f.description,
        icon: f.icon,
        gradient: f.gradient,
        isActive: f.isActive,
        basedOnTemplateId: f.basedOnTemplateId,
        createdAt: f.standardFields?.createdDate ?? null,
        updatedAt: f.standardFields?.updatedDate ?? null,
        componentIds: raw[i].componentIds ?? [],
        flowFailureContact: f.flowFailureContact,
      };
    });

    return { items, nextCursor };
  }

  /**
   * @param actorUserId - The userId performing the update. Pass 'system' for
   * programmatic updates (e.g. AssistService). The lock check is skipped for
   * 'system' caller.
   *
   * Returns an envelope: `{ flow, triggerSecrets }`. `triggerSecrets` is the
   * list of plaintext signing secrets that were generated for newly-introduced
   * webhook trigger vertices during this update. The list is empty when the
   * patch did not introduce new webhook vertices (including all scalar-only
   * patches). Callers MUST treat the plaintext as reveal-once.
   */
  async update(organizationId: string, flowId: string, patch: UpdateFlowDTO, actorUserId?: string, guard?: (em: EntityManager) => Promise<void>): Promise<UpdateFlowResult> {
    if (patch.webhookUrl) await assertWebhookAddress(patch.webhookUrl);
    const { result, events } = await this.secretRefs.transactionWithNewSecrets(organizationId, {}, actorUserId ?? 'system', async (em, secrets) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      await guard?.(em);

      // Apply scalar (header) field updates. `scalarChanged` drives F3: a patch
      // that mutates ANY header field must produce a `flow.updated` audit row —
      // even when it ALSO carries `data` (below), where the graph branch would
      // otherwise emit only `flow.draft.updated` and the header rename would go
      // unaudited by mutation-audit.consumer (which records header updates from
      // `flow.updated` alone).
      let scalarChanged = false;
      if (patch.name !== undefined) {
        flow.name = patch.name;
        scalarChanged = true;
      }
      if (patch.isActive !== undefined) {
        flow.isActive = patch.isActive;
        scalarChanged = true;
      }
      if (patch.description !== undefined) {
        flow.description = patch.description;
        scalarChanged = true;
      }
      if (patch.icon !== undefined) {
        flow.icon = patch.icon;
        scalarChanged = true;
      }
      if (patch.gradient !== undefined) {
        flow.gradient = patch.gradient;
        scalarChanged = true;
      }
      if (patch.flowFailureContact !== undefined) {
        flow.flowFailureContact = patch.flowFailureContact;
        scalarChanged = true;
      }
      if (patch.webhookUrl !== undefined) {
        flow.webhookUrl = patch.webhookUrl;
        scalarChanged = true;
      }
      if (patch.webhookSecretRefId !== undefined) {
        if (patch.webhookSecretRefId) await assertWebhookSecret(em, organizationId, patch.webhookSecretRefId);
        flow.webhookSecretRefId = patch.webhookSecretRefId;
        scalarChanged = true;
      }
      if (patch.autoDiagnoseEnabled !== undefined) {
        flow.autoDiagnoseEnabled = patch.autoDiagnoseEnabled;
        scalarChanged = true;
      }
      if (patch.autoDiagnoseCooldownHours !== undefined) {
        flow.autoDiagnoseCooldownHours = patch.autoDiagnoseCooldownHours;
        scalarChanged = true;
      }

      // F2 (roulette): collect every event to emit and flush AFTER commit, so a
      // rollback (e.g. the response reload below throwing) cannot leave a
      // cross-connection @OnEvent consumer having already observed the mutation.
      const pending: PendingEmit[] = [];
      let triggerSecrets: { vertexId: string; signingSecret?: string; pollingSecret?: string }[] = [];

      if (patch.data !== undefined) {
        // Lock check: reject if locked by someone else.
        await this.refuseIfLocked(em, flow, actorUserId);

        // W9.4 / WEB-BUG-004 — optimistic concurrency. The token is the version the
        // client last observed: draftVersionId, falling back to publishedVersionId,
        // the same precedence the editor uses to decide which graph to render. This
        // is safe to compare here because we hold a pessimistic_write lock on the flow
        // row, so a concurrent PATCH is serialized behind us and reads the pointer we
        // are about to move.
        //
        // Gated on `patch.data !== undefined` (we are inside that branch): only a graph
        // save is the read-modify-write that can silently clobber another editor. Scalar
        // patches take the `else` branch below, never create a version, and so must never
        // be rejected for a stale graph token.
        //
        // An ABSENT token skips the check: assist-undo compares the graph in its guard.
        // A turn of the assistant sends the version it started from (svc-013-07, svc-947-01).
        const currentVersionId = flow.draftVersionId ?? flow.publishedVersionId;
        if (patch.expectedVersionId !== undefined && currentVersionId !== null && patch.expectedVersionId !== currentVersionId) {
          throw await this.staleVersion(em, organizationId, currentVersionId);
        }

        // SECURITY (audit 2026-05-21 svc-Vuln-2): scope FlowVersion lookup by organizationId.
        // FlowVersion is not in TENANT_SCOPED_TABLES, so installMissingOrgFilterGuard does not
        // catch a missing predicate here. Same anti-pattern the org-filter-guard memo flags.
        const current = currentVersionId ? await em.findOne(FlowVersion, { where: { flowVersionId: currentVersionId, organizationId } }) : null;
        // Whoever loaded the flow without the right to edit has marks in place of its secrets.
        const revealed = this.withSecretIds(this.withHiddenValues(patch.data, current?.data ?? null));
        const graph = await this.withStepVersions(em, revealed, organizationId, flowId, current);
        const { graph: live, steps } = liveGraph(graph);
        this.refuseNewerSteps(steps, 'saved');
        await this.validateGraphStructure(live, organizationId, em);
        this.refuseMemoryOnAgent(flow, live, 'saved');

        // Resolve the createdByUserId for the new FlowVersion. flow_versions.createdByUserId
        // is a UUID FK to users with no ON DELETE behavior, so 'system' (a string sentinel)
        // would fail. Order: actor → lock holder → existing version's author.
        const resolvedCreatedBy = actorUserId && actorUserId !== 'system' ? actorUserId : (flow.lockedByUserId ?? current?.createdByUserId ?? actorUserId ?? 'system');
        const newVersion = await this.flowVersionService.createNewVersion(em, {
          organizationId,
          flowId: flow.flowId,
          createdByUserId: resolvedCreatedBy,
          data: graph,
        });

        flow.draftVersionId = newVersion.flowVersionId;
        await em.save(Flow, flow);

        // SVC-BUG-289 (schema root): rebuild ONLY the new draft version's bindings
        // and RETAIN the published version's. A draft edit that removes a secret
        // input must not tear down the binding the still-runnable published
        // version depends on — that row is the secret's delete-protection.
        // Strict binding: this is a user-authored graph, so a dangling/inactive
        // secretRef is a real error to 422 (F1 leniency is for trusted callers).
        const bindingEvents = by(actorUserId, await this.rebuildBindings(em, organizationId, flow.flowId, graph, newVersion.flowVersionId, [flow.publishedVersionId]));
        // rebuildForFlow emits nothing itself — its trigger.created/disabled
        // events join `pending` and flush with ours after this transaction
        // commits.
        const published = flow.publishedVersionId ? await em.findOne(FlowVersion, { where: { flowVersionId: flow.publishedVersionId, organizationId } }) : null;
        const triggerReconcile = await this.triggerSync.rebuildForFlow(em, secrets, organizationId, flow.flowId, graphForTriggers(published && liveGraph(published.data).graph, live), resolvedCreatedBy);
        triggerSecrets = triggerReconcile.secrets;

        pending.push(...bindingEvents, ...triggerReconcile.events);
        // Three-segment event vocabulary (<feature>.<subject>.<action>) —
        // KFEventEmitterV2.sendMessage() is strict 2-segment, so use emit().
        // hasPublishedVersion: the dependency-graph sync service uses this field
        // to decide whether re-extraction on draft updates is worthwhile — if a
        // published version is authoritative, the sync layer can skip re-extract.
        pending.push({
          via: 'emit',
          name: 'flow.draft.updated',
          payload: {
            flowId: flow.flowId,
            organizationId,
            flowVersionId: newVersion.flowVersionId,
            versionNumber: newVersion.versionNumber,
            actorUserId: actorUserId ?? null,
            hasPublishedVersion: Boolean(flow.publishedVersionId),
          },
        });

        // F3 (roulette): a combined header+graph patch also fires flow.updated so
        // the header change is audited — flow.draft.updated does not carry it.
        if (scalarChanged) {
          pending.push({
            via: 'send',
            name: 'flow.updated',
            payload: {
              flowId: flow.flowId,
              organizationId,
              actorUserId: actorUserId ?? null,
            },
          });
        }
      } else {
        await em.save(Flow, flow);

        pending.push({
          via: 'send',
          name: 'flow.updated',
          payload: {
            flowId: flow.flowId,
            organizationId,
            actorUserId: actorUserId ?? null,
          },
        });
      }

      // Reload with relations so PATCH response matches GET shape — clients
      // cache by flowId and expect nested draftVersion/publishedVersion. This
      // can throw (F2 regression target): if it does, the txn rolls back and the
      // collected events are never flushed.
      const reloaded = await em.findOne(Flow, {
        where: { flowId, organizationId },
        relations: {
          draftVersion: true,
          publishedVersion: true,
        },
      });
      return { result: { flow: reloaded ?? flow, triggerSecrets }, events: pending };
    });

    await this.flushEvents(events);
    return result;
  }

  /** Who has the lock works on the draft: nobody else saves one, takes it live or replaces it (svc-056-03). */
  private async refuseIfLocked(em: EntityManager, flow: Flow, actorUserId?: string): Promise<void> {
    if (!actorUserId || actorUserId === 'system' || !flow.isLocked || flow.lockedByUserId === actorUserId) return;
    throw new ConflictException({
      code: 'FLOW_LOCKED',
      lockedByUserId: flow.lockedByUserId,
      lockedByName: (await namesOfMembers(em, flow.organizationId, [flow.lockedByUserId]))(flow.lockedByUserId),
      lockedAt: flow.lockedAt,
    });
  }

  /** `expectedVersionId`: publish this version or none, for the draft may be another one by now (svc-955-04). */
  async publish(organizationId: string, flowId: string, actorUserId: string, expectedVersionId?: string | null): Promise<PublishResult> {
    const { result, events } = await this.secretRefs.transactionWithNewSecrets(organizationId, {}, actorUserId, async (em, secrets) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      await this.refuseIfLocked(em, flow, actorUserId);

      if (!flow.draftVersionId) {
        throw new BadRequestException({ code: 'NO_DRAFT_TO_PUBLISH' });
      }
      // The row is locked, so no save can come in between.
      if (expectedVersionId !== undefined && expectedVersionId !== flow.draftVersionId) throw await this.staleVersion(em, organizationId, flow.draftVersionId);

      // Idempotent: draft is already published.
      if (flow.publishedVersionId === flow.draftVersionId) {
        // SECURITY (audit 2026-05-21 svc-Vuln-2): org-scope FlowVersion lookup.
        const version = await em.findOne(FlowVersion, {
          where: { flowVersionId: flow.publishedVersionId, organizationId },
        });
        const live = version && this.liveGraphFor(version.data, 'published');
        if (live) this.refuseMemoryOnAgent(flow, live, 'published');
        // A flow published before triggers followed the published version may lack their rows (svc-924-06).
        const triggers = live ? await this.publishTriggers(em, secrets, organizationId, flowId, live, actorUserId) : undefined;
        return {
          result: {
            flowId: flow.flowId,
            publishedVersionId: flow.publishedVersionId,
            publishedVersionNumber: version?.versionNumber ?? 0,
            publishedAt: version?.publishedAt ?? new Date(),
            warnings: triggers?.warnings ?? [],
            triggerSecrets: triggers?.secrets ?? [],
          },
          events: triggers?.events ?? [],
        };
      }

      // Load the draft's graph and enforce completeness — drafts may be partial
      // (FlowService.update only runs validateGraphStructure), so the publish
      // gate is the first place every error code is checked.
      const draftVersion = await em.findOne(FlowVersion, {
        where: { flowVersionId: flow.draftVersionId, organizationId },
      });
      if (!draftVersion) {
        throw new NotFoundException(`Draft FlowVersion ${flow.draftVersionId} not found`);
      }
      const live = this.liveGraphFor(draftVersion.data, 'published');
      await this.validateGraphFull(live, organizationId, em);
      this.refuseMemoryOnAgent(flow, live, 'published');
      // A forced delete may take a connection away from a draft, but not from a live flow (D19).
      await this.flowVersionService.lockConnectorInstances(em, organizationId, live);

      await em.update(Flow, { flowId, organizationId }, { publishedVersionId: flow.draftVersionId });
      const now = new Date();
      await em.update(FlowVersion, { flowVersionId: flow.draftVersionId }, { publishedAt: now });

      // The version just superseded is now neither published nor draft, so its
      // binding rows must go — otherwise they would keep protecting (RESTRICT-ing
      // the delete of) secrets that NEITHER live version references any more.
      // No rebuild is needed: the newly-published version already owns the rows
      // the save that created it wrote (DTO-ARCH-002 — bindings are version-scoped).
      const pruneEvents = by(actorUserId, await this.pruneBindingsToVersions(em, organizationId, flowId, [flow.draftVersionId]));

      // Only now do the triggers of the version before give way: saving the draft left them alone.
      const triggers = await this.publishTriggers(em, secrets, organizationId, flowId, live, actorUserId, { isFirstPublish: flow.publishedVersionId === null });

      // SECURITY (audit 2026-05-21 svc-Vuln-2): org-scope FlowVersion lookup.
      const version = await em.findOne(FlowVersion, {
        where: { flowVersionId: flow.draftVersionId, organizationId },
      });

      // F2 (roulette): collect binding-prune diffs + the domain event, emit after
      // commit so no consumer sees an event for a publish that then rolled back.
      const pending: PendingEmit[] = [
        ...pruneEvents,
        ...triggers.events,
        {
          via: 'send',
          name: 'flow.published',
          payload: {
            flowId: flow.flowId,
            organizationId,
            flowVersionId: flow.draftVersionId,
            versionNumber: version?.versionNumber,
            actorUserId,
          },
        },
      ];

      return {
        result: {
          flowId: flow.flowId,
          publishedVersionId: flow.draftVersionId,
          publishedVersionNumber: version?.versionNumber ?? 0,
          publishedAt: now,
          warnings: triggers.warnings,
          triggerSecrets: triggers.secrets,
        },
        events: pending,
      };
    });

    await this.flushEvents(events);
    return result;
  }

  /**
   * Applies the graph that goes live, by publish or revert, to the triggers. A schedule that cannot run is
   * refused: its trigger would stay on the schedule before, unnoticed (svc-924-05).
   */
  private async publishTriggers(
    em: EntityManager,
    secrets: NewSecrets,
    organizationId: string,
    flowId: string,
    graph: FlowGraph,
    actorUserId: string,
    options: { isFirstPublish?: boolean } = {},
  ): Promise<Pick<TriggerReconcile, 'secrets' | 'events'> & { warnings: PublishWarning[] }> {
    const { secrets: triggerSecrets, events, invalidSchedules, switchedOff } = await this.triggerSync.rebuildForFlow(em, secrets, organizationId, flowId, graph, actorUserId, options);
    this.refuseInvalidSchedules(invalidSchedules);
    return { secrets: triggerSecrets, events, warnings: [...this.validator.findWarnings(graph), ...switchedOff.map((nodeId) => ({ code: 'TRIGGER_SWITCHED_OFF' as const, nodeId }))] };
  }

  /** Such a flow would go live and never run. A draft from before this rule was not refused when it was saved (runner-003-08). */
  private refuseMemoryOnAgent(flow: Flow, graph: FlowGraph, was: 'saved' | 'published' | 'reverted'): void {
    const memory = memoryOnAgent(flow.executionTargetAgentId, graph);
    if (memory) throw new UnprocessableEntityException({ message: `The flow was not ${was}. ${memory.message}`, errors: [memory] });
  }

  private refuseInvalidSchedules(invalidSchedules: TriggerReconcile['invalidSchedules']): void {
    if (invalidSchedules.length === 0) return;
    throw new UnprocessableEntityException({
      message: 'Flow graph invalid',
      errors: invalidSchedules.map(({ vertexId, ...reason }) => ({ code: 'INVALID_SCHEDULE', nodeId: vertexId, ...reason })),
    });
  }

  async revert(organizationId: string, flowId: string, flowVersionId: string, actorUserId: string): Promise<RevertResult> {
    const { result, events } = await this.secretRefs.transactionWithNewSecrets(organizationId, {}, actorUserId, async (em, secrets) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      await this.refuseIfLocked(em, flow, actorUserId);

      const version = await em.findOne(FlowVersion, {
        where: { flowVersionId, flowId, organizationId },
      });
      if (!version) throw new NotFoundException(`FlowVersion ${flowVersionId} not found`);
      // The list has every save. One that was never live was never checked for that (svc-056-02).
      const live = this.liveGraphFor(version.data, 'reverted');
      if (!version.publishedAt && flow.publishedVersionId !== flowVersionId) await this.validateGraphFull(live, organizationId, em);

      this.refuseMemoryOnAgent(flow, live, 'reverted');

      const fromVersionId = flow.publishedVersionId;

      // Like publish(): a revert goes live at once, so it needs its connections (D19).
      await this.flowVersionService.lockConnectorInstances(em, organizationId, live);

      // Repoint BOTH pointers at the reverted version IN THE SAME TRANSACTION.
      // Repointing draftVersionId is the actual bug fix: without it (a) the
      // draft-version GET keeps returning the OLD draft graph, so the editor
      // never shows the reverted graph, and (b) a later publish() sets
      // publishedVersionId = (old) draftVersionId, silently resurrecting the
      // pre-revert graph. Pointing draft at the reverted version makes the
      // reverted version both published AND draft — the same invariant create()
      // and publish() leave behind — so publish() then hits its idempotent path.
      await em.update(Flow, { flowId, organizationId }, { publishedVersionId: flowVersionId, draftVersionId: flowVersionId });
      const now = new Date();
      await em.update(FlowVersion, { flowVersionId }, { publishedAt: now });

      // Rebuild secret bindings from the now-active (reverted) graph so the
      // dependency-graph sync layer and FlowSecretBinding rows reflect the graph
      // that is actually live, not the pre-revert draft. revert() repoints BOTH
      // pointers at this version, so it is the only version to retain — every
      // other version's rows (incl. the pre-revert draft's) are GC'd.
      //
      // F1 (roulette): LENIENT binding — this is a trusted, already-persisted
      // stored graph (like duplicate()). A secret that was soft-deleted
      // (isActive=false) while still wired into this version must NOT 422 the
      // restore; drop+log the inactive ref instead (deriveBackfillRows semantics).
      const bindingEvents = by(actorUserId, await this.rebuildBindings(em, organizationId, flowId, version.data, flowVersionId, [], true));

      // SVC-BUG-003: Trigger rows are keyed by (org, flow, vertexId) and are
      // NOT version-scoped, so they reflect the version that was live until now.
      // Mirror publish()'s call so a trigger vertex the revert REMOVES gets disabled
      // and any vertex the revert reintroduces is switched on again or gets its row.
      const triggers = await this.publishTriggers(em, secrets, organizationId, flowId, live, actorUserId, { isFirstPublish: fromVersionId === null });

      // F2 (roulette): binding diffs + trigger reconcile events + the domain
      // event, all emitted after commit.
      const pending: PendingEmit[] = [
        ...bindingEvents,
        ...triggers.events,
        {
          via: 'send',
          name: 'flow.reverted',
          payload: {
            flowId: flow.flowId,
            organizationId,
            fromVersionId,
            toVersionId: flowVersionId,
            versionNumber: version.versionNumber,
            actorUserId,
          },
        },
      ];

      return {
        result: {
          flowId: flow.flowId,
          publishedVersionId: flowVersionId,
          publishedVersionNumber: version.versionNumber,
          publishedAt: now,
          triggerSecrets: triggers.secrets,
        },
        events: pending,
      };
    });

    await this.flushEvents(events);
    return result;
  }

  async disable(organizationId: string, flowId: string, actorUserId: string): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, { where: { flowId, organizationId } });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      if (!flow.isActive) return flow; // idempotent: already disabled, no event
      flow.isActive = false;
      const saved = await em.save(Flow, flow);
      await this.events.sendMessage('flow.disabled', {
        flowId: saved.flowId,
        organizationId,
        actorUserId,
      });
      return saved;
    });
  }

  async enable(organizationId: string, flowId: string, actorUserId: string): Promise<Flow> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, { where: { flowId, organizationId } });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
      if (flow.isActive) return flow; // idempotent: already enabled, no event
      flow.isActive = true;
      const saved = await em.save(Flow, flow);
      await this.events.sendMessage('flow.enabled', {
        flowId: saved.flowId,
        organizationId,
        actorUserId,
      });
      return saved;
    });
  }

  async deleteFlow(organizationId: string, flowId: string, actorUserId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const result = await em
        .createQueryBuilder()
        .update(Flow)
        .set({ standardFields: { deletedDate: () => 'NOW()' }, deletedByUserId: actorUserId })
        .where('flowId = :flowId AND organizationId = :orgId AND "deletedDate" IS NULL', { flowId, orgId: organizationId })
        .execute();

      if (result.affected === 0) {
        throw new NotFoundException(`Flow ${flowId} not found`);
      }
      // Their run.cancelled is sent by FlowDeletedTriggerConsumer, or by a sweep.
      await cancelWaitingRunsOfDeletedFlows(em, { organizationId, flowId });
    });

    await this.events.sendMessage('flow.deleted', {
      flowId,
      organizationId,
      deletedByUserId: actorUserId,
      deletedAt: new Date(),
    });
  }

  /**
   * Returns the organizationId that owns the given flow, or null if not found.
   * Used by McpToolDispatcher to verify that a flowId argument belongs to the
   * organization the caller passed in their request context.
   */
  async getOwningOrgId(flowId: string): Promise<string | null> {
    // Genuinely cross-org by design: this is the ONE place that reads across orgs
    // to FIND the owning org from a flowId (McpToolDispatcher uses it to verify a
    // caller-supplied flowId belongs to their org). The `@cross-org:` marker opts
    // this query out of the MissingOrgFilter guard (which would otherwise throw on
    // a tenant-scoped query with no organizationId predicate).
    const flow = await this.flowReadRepo.createQueryBuilder('f').comment('@cross-org: resolving org from flowId').select('f.organizationId', 'organizationId').where('f.flowId = :flowId', { flowId }).getRawOne<{ organizationId: string }>();
    return flow?.organizationId ?? null;
  }

  /**
   * Returns the typed I/O contract for the flow's active version.
   * Prefers the published version; falls back to the draft when no published
   * version exists. Throws 404 if the flow or version is not found in the org.
   * Throws 422 (FLOW_NOT_CALLABLE) if the version has no typed interface or
   * `callable` is false (e.g. it has no FlowInputTrigger).
   */
  async getVersionInterface(organizationId: string, flowId: string): Promise<FlowInterfaceDTO> {
    const flow = await this.flowReadRepo.findOne({ where: { flowId, organizationId } });
    const versionId = flow?.publishedVersionId ?? flow?.draftVersionId ?? null;
    if (!flow || !versionId) throw new NotFoundException(`Flow ${flowId} not found`);
    const version = await this.versionRead.findOne({ where: { flowVersionId: versionId, organizationId } });
    if (!version) throw new NotFoundException(`Flow ${flowId} version not found`);
    const iface = version.flowInterface;
    if (!iface || !iface.callable) {
      throw new UnprocessableEntityException({ code: 'FLOW_NOT_CALLABLE', message: 'Flow has no typed interface' });
    }
    // Legacy rows may carry lowercase/alias field types; canonicalize on read only.
    return { ...iface, inputs: projectFieldTypes(iface.inputs) as FlowIoFieldDTO[], outputs: projectFieldTypes(iface.outputs) as FlowIoFieldDTO[] };
  }

  /**
   * Read-only readiness pass for the Assist pre-run check (B3). Returns the full
   * structural + completeness + template + secret-binding error set WITHOUT throwing
   * (unlike the private save/publish validators). Required-but-unset SECRETS are
   * intentionally NOT reported here — the validator treats them as run-time-only; the
   * Assist tool layers those in via buildSetupChecklist. Uses the read replica.
   */
  async collectReadiness(organizationId: string, graph: FlowGraph): Promise<ReadinessError[]> {
    const { graph: live, steps } = liveGraph(graph);
    const { manager } = this.flowReadRepo;
    return [...openUpgrades(steps), ...(await this.validator.validate(live, organizationId, manager)), ...(await this.staticNeedValidation.validateForPublish(live, organizationId, manager))];
  }

  /** What the update of the steps of this graph would do. The graph is the one on the canvas, and nothing is saved (D122). */
  async upgradeComponents(organizationId: string, flowId: string, { graph, nodeIds, decisions, unstamped }: ComponentUpgradeDTO): Promise<GraphUpgrade<FlowGraph>> {
    if (!(await this.flowReadRepo.existsBy({ flowId, organizationId }))) throw new NotFoundException(`Flow ${flowId} not found`);
    this.enforceSizeLimits(graph);
    const isObject = (item: unknown): boolean => item !== null && typeof item === 'object';
    if (![...graph.nodes, ...graph.edges].every(isObject)) throw new UnprocessableEntityException({ code: 'FLOW_GRAPH_MALFORMED', message: 'Every node and edge must be an object' });
    refuseNoVersion(graph.nodes);
    const result = liveGraph(graph, { ...(nodeIds ? { only: new Set(nodeIds) } : {}), decisions, unstamped });
    for (const { status, componentId, from, failedAt } of result.steps) {
      if (status === 'failed') this.logger.error(`A step of ${componentId} version ${from} could not be updated: the migrator of version ${failedAt} failed`);
    }
    return result;
  }

  /** The graph that goes live. Refuses one whose runs would stop before their first step. */
  private liveGraphFor(stored: FlowGraph, was: 'published' | 'reverted'): FlowGraph {
    const { graph, steps } = liveGraph(stored);
    this.refuseNewerSteps(steps, was);
    const errors = openUpgrades(steps);
    if (errors.length > 0) throw new UnprocessableEntityException({ message: 'Flow graph invalid', errors });
    return graph;
  }

  /** While a release rolls out, a server can be older than the page that made the step. */
  private refuseNewerSteps(steps: GraphUpgrade<FlowGraph>['steps'], was: 'saved' | 'published' | 'reverted'): void {
    refuseNewer(openUpgrades(steps), `The flow was not ${was}.`);
  }

  /**
   * A graph that somebody sends, with the version of each step that came without one: see `withVersions`.
   * `current` is what the flow holds, null for a new flow. A step that is not in it can still be an old one:
   * who takes back the removal of a step, in the editor or with the undo of the assistant, sends it again.
   */
  private async withStepVersions(em: EntityManager, sent: FlowGraph, organizationId: string, flowId: string, current: FlowVersion | null): Promise<FlowGraph> {
    if (!Array.isArray(sent.nodes)) return sent; // refused by enforceSizeLimits()
    refuseNoVersion(sent.nodes);
    const known = knownSteps(current?.data?.nodes);
    const ids = current ? unknownSteps(sent.nodes, known).map(({ id }) => id) : [];
    if (ids.length > 0) known.unshift(...(await this.flowVersionService.lastStoredSteps(em, organizationId, flowId, ids)));
    const nodes = withVersions(sent.nodes, known);
    return nodes === sent.nodes ? sent : { ...sent, nodes };
  }

  private async validateGraphStructure(data: FlowGraph, _organizationId: string, _em: EntityManager): Promise<void> {
    this.enforceSizeLimits(data);
    const errors = this.validator.validateStructure(data);
    if (errors.length) {
      throw new UnprocessableEntityException({
        message: 'Flow graph invalid',
        errors,
      });
    }

    // Artifact destination validation (§13.1): check for LOCAL_FS destinations
    // against runner capabilities. Phase 1: no-op since IsDestination rejects
    // LOCAL_FS at the DTO layer. Errors → 422; warnings → log and continue.
    const artifactResult = await this.artifactValidation.validateForSave(data);
    if (artifactResult.errors.length > 0) {
      throw new UnprocessableEntityException({
        message: 'Flow graph contains invalid artifact destinations',
        errors: artifactResult.errors,
      });
    }
    if (artifactResult.warnings.length > 0) {
      for (const warn of artifactResult.warnings) {
        void warn; // Phase 3 unrunnable-flag carrier
      }
    }
  }

  /** The graph with the stored values in place of the marks for them. Refuses a mark that would be stored in place of a value (svc-941-03). */
  private withHiddenValues(sent: FlowGraph, stored: FlowGraph | null): FlowGraph {
    if (!JSON.stringify(sent).includes(SECRET_REDACTION_SENTINEL)) return sent;
    const graph = keepHiddenSecrets(sent, stored ?? { nodes: [] }, this.validator.manifests);
    const message = `${SECRET_REDACTION_SENTINEL} stands for a value that was hidden from you. Load the flow again, or enter the value.`;
    const errors = marksWithoutValue(graph, stored, this.validator.manifests).map((mark) => ({ code: 'HIDDEN_VALUE', ...mark, message }));
    if (errors.length > 0) throw new UnprocessableEntityException({ code: 'HIDDEN_VALUE', message: `The flow was not saved. ${message}`, errors });
    return graph;
  }

  /**
   * The graph with the ids of its secrets in small letters, as the run looks for them. Refuses a list, an object
   * or a number in their place: it may hold a password, and `secretsOf` sees texts only (svc-1036-01).
   */
  private withSecretIds(graph: FlowGraph): FlowGraph {
    if (!Array.isArray(graph.nodes)) return graph; // refused by enforceSizeLimits()
    const nodes = graph.nodes.map((node) => {
      const data = node?.data as Record<string, unknown> | null | undefined;
      const manifest = typeof data?.componentId === 'string' ? MANIFEST_BY_ID.get(data.componentId) : undefined;
      const ids: Record<string, string> = {};
      for (const { name, type } of manifest?.inputs ?? []) {
        if (type !== InputTypeENUM.SECRET && type !== InputTypeENUM.SECRET_FILE) continue;
        const value = data?.[name] ?? '';
        if (typeof value !== 'string') throw new UnprocessableEntityException({ message: SECRETS_NOT_FOUND, invalidSecretRefIds: [] });
        if (isSecretId(value)) ids[name] = value.toLowerCase();
      }
      return Object.keys(ids).length > 0 ? { ...node, data: { ...node.data, ...ids } } : node;
    });
    return { ...graph, nodes };
  }

  private async validateGraphFull(data: FlowGraph, organizationId: string, em: EntityManager): Promise<void> {
    await this.validateGraphStructure(data, organizationId, em);
    const problem = await this.whyNotPublishable(data, organizationId, em);
    if (problem) throw new UnprocessableEntityException(problem);
  }

  /** What a graph of a valid structure lacks to go live, or null. */
  private async whyNotPublishable(data: FlowGraph, organizationId: string, em: EntityManager): Promise<{ message: string; errors: unknown[] } | null> {
    const completenessErrors = await this.validator.validateCompleteness(data, organizationId, em);
    if (completenessErrors.length) return { message: 'Flow graph invalid', errors: completenessErrors };

    // Not when a draft is saved: it may name a tier that is not published yet.
    const tierErrors = await this.staticNeedValidation.validateForPublish(data, organizationId, em);
    return tierErrors.length ? { message: 'Flow graph has unmet KF-tier capability requirements', errors: tierErrors } : null;
  }

  private enforceSizeLimits(data: FlowGraph): void {
    // Defense in depth (roulette F1): IsBoundedFlowGraph already rejects a graph
    // whose `nodes`/`edges` are not present arrays with a 422 at the DTO boundary,
    // but internal callers can hand us a FlowGraph that never passed through the
    // DTO validator. Without this guard the unconditional `.length` reads below
    // would dereference undefined and TypeError into an HTTP 500. Surface the same
    // 422-class graph-validation error svc uses instead.
    const graph = data as { nodes?: unknown; edges?: unknown } | null | undefined;
    if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
      throw new UnprocessableEntityException({
        code: 'FLOW_GRAPH_MALFORMED',
        message: 'Flow graph must be an object with `nodes` and `edges` arrays',
      });
    }
    const limits = getFlowSizeLimits();
    if (data.nodes.length > limits.maxNodes) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_NODES (${limits.maxNodes})`);
    }
    if (data.edges.length > limits.maxEdges) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_EDGES (${limits.maxEdges})`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
    if (bytes > limits.maxDataBytes) {
      throw new PayloadTooLargeException(`Flow exceeds FLOW_MAX_DATA_BYTES (${limits.maxDataBytes})`);
    }
  }

  /**
   * Derive the FlowSecretBinding rows a single FlowVersion's graph implies.
   * Pure: no DB access, no validation — callers own both.
   */
  private deriveBindingRows(graph: FlowGraph, organizationId: string, flowId: string, flowVersionId: string): BindingRow[] {
    return secretsOf(graph).map(({ nodeId, inputName, secretRefId }) => ({ organizationId, flowId, flowVersionId, nodeId, secretRefId, fieldPath: `data.${inputName}` }));
  }

  /**
   * DTO-ARCH-002 / SVC-BUG-289 (schema root) — rebuild the bindings for ONE
   * FlowVersion while LEAVING the other retained version's rows intact.
   *
   * Before version-scoping, this method deleted every row of the flow and
   * re-inserted from whichever graph it was handed. On the `update()` path that
   * graph is the DRAFT, so a draft-only edit that dropped a secret input also
   * dropped the binding the still-PUBLISHED version relied on — and since the
   * binding row IS the delete-protection (secretRefId FK is ON DELETE RESTRICT
   * and SecretRefService.softDelete hard-deletes only when bindingCount === 0),
   * that silently un-protected a secret a running published flow still used.
   *
   * @param flowVersionId  the version whose rows are being (re)computed from `graph`
   * @param retainVersionIds  other versions whose rows MUST survive — in practice
   *   the flow's publishedVersionId. Rows for any version outside
   *   {flowVersionId} ∪ retainVersionIds are garbage-collected (superseded
   *   drafts, the previously-published version after a publish, and rows the
   *   1780520000000 migration stamped with a version the flow has since moved off).
   *
   * Events keep their pre-existing FLOW-level (version-blind) semantics: a
   * `.created`/`.deleted` fires only when the (nodeId, secretRefId, fieldPath)
   * triple enters or leaves the flow's whole live binding set. Without that, every
   * save would emit a full delete+create storm, because `update()` mints a NEW
   * draft version each time and the identical content would look like N deletions
   * plus N creations to the audit trail and the dependency-graph sync layer.
   *
   * @param lenient  F1 (roulette): STRICT (default) — a graph-supplied secretRefId
   *   that is not an ACTIVE ref in this org 422s the whole operation; this is for
   *   NEWLY-AUTHORED graphs (create/update) where a dangling ref is a user error.
   *   LENIENT — an inactive/unknown ref is DROPPED+LOGGED (like deriveBackfillRows)
   *   instead of throwing; this is for TRUSTED, already-persisted graphs
   *   (duplicate/revert) that must copy/restore verbatim and cannot be held hostage
   *   by a secret that was soft-deleted after the graph was authored.
   *
   * @returns the FLOW-level binding-diff events to emit AFTER the surrounding
   *   transaction commits (F2 — never emitted in-place, so a rollback cannot leak
   *   an event for a mutation that did not persist).
   */
  private async rebuildBindings(em: EntityManager, organizationId: string, flowId: string, graph: FlowGraph, flowVersionId: string, retainVersionIds: (string | null | undefined)[] = [], lenient = false): Promise<PendingEmit[]> {
    const keep = new Set<string>([flowVersionId, ...retainVersionIds.filter((v): v is string => typeof v === 'string' && v.length > 0)]);

    // Capture existing bindings for ALL versions of this flow BEFORE any write:
    // they feed the flow-level event diff, the stale-version GC, and the
    // zero-extra-query probe for the published-version backfill below.
    const existing = await em.find(FlowSecretBinding, { where: { organizationId, flowId } });

    // Desired set for the target version (no DB writes yet, so we can short-circuit).
    const derivedRows = this.deriveBindingRows(graph, organizationId, flowId, flowVersionId);

    // svc-flows-runs-3: validate every graph-supplied secretRefId belongs to an
    // ACTIVE SecretRef in THIS org before persisting the binding. A FLOW_EDIT user
    // could otherwise bind a node to another org's (or a deleted) secretRefId; the
    // resolve paths already refuse cross-org decryption, but storing a dangling /
    // foreign FK is an invariant violation the dependency-graph sync layer and
    // listVariableNamesForFlow reason over. Fail closed (422) on any unknown ref.
    // Runs inside the save transaction (`em`) so it sees a same-transaction secret
    // create. Mirrors the active-only scoping of the resolve path.
    //
    // F1 (roulette): `rows` is the SET WE WILL PERSIST — identical to `derivedRows`
    // in the strict path (or after the check passes), but with inactive refs
    // dropped in the lenient path (duplicate/revert of a trusted stored graph).
    let rows = derivedRows;
    if (derivedRows.length > 0) {
      const secretRefIds = [...new Set(derivedRows.map((r) => r.secretRefId))];
      const validIds = await this.filterActiveSecretRefIds(em, organizationId, secretRefIds);
      const invalid = secretRefIds.filter((id) => !validIds.has(id));
      if (invalid.length > 0) {
        // Without a typed text, here and in the answer: it may be a password. (svc-1033-01)
        const invalidIds = invalid.filter(isSecretId);
        if (lenient) {
          // Trusted stored graph: drop+log the inactive/unknown refs rather than
          // 422ing the copy/restore (mirrors deriveBackfillRows on the retained
          // published version). The publish gate still owns completeness.
          rows = derivedRows.filter((r) => validIds.has(r.secretRefId));
          this.logger.warn(`Rebinding flow ${flowId} version ${flowVersionId}: dropped ${derivedRows.length - rows.length} reference(s) to a missing/inactive secret (trusted-graph path)`);
        } else {
          const reserved = (await notForFlows(em, organizationId, invalidIds)).size > 0;
          throw new UnprocessableEntityException({
            message: reserved ? 'One or more secrets belong to a connection, Assist or billing: a flow cannot use them' : SECRETS_NOT_FOUND,
            invalidSecretRefIds: invalidIds,
          });
        }
      }
    }

    // Self-heal (see the 1780520000000 migration): a retained version with ZERO
    // rows is either a flow that predates version-scoped bindings (the migration
    // could only stamp ONE version per row — SQL cannot re-derive the others
    // without runner's component manifests) or a flow whose published graph
    // genuinely has no secrets. Re-derive from its stored graph so the published
    // version's delete-protection exists again. Costs one findOne per save only
    // while a retained version has no rows.
    const versionsWithRows = new Set(existing.map((e) => e.flowVersionId));
    const backfillVersionIds = [...keep].filter((v) => v !== flowVersionId && !versionsWithRows.has(v));
    const backfillRows: BindingRow[] = [];
    for (const versionId of backfillVersionIds) {
      backfillRows.push(...(await this.deriveBackfillRows(em, organizationId, flowId, versionId)));
    }

    const staleRows = existing.filter((e) => !keep.has(e.flowVersionId));
    const existingForVersion = existing.filter((e) => e.flowVersionId === flowVersionId);

    const bindingKey = (r: { nodeId: string; secretRefId: string; fieldPath: string }) => `${r.nodeId}::${r.secretRefId}::${r.fieldPath}`;
    const existingKeySet = new Set(existingForVersion.map(bindingKey));
    const targetUnchanged = existingForVersion.length === rows.length && rows.every((r) => existingKeySet.has(bindingKey(r)));

    // No-op short-circuit: the target version's rows are already exactly right,
    // nothing to GC and nothing to backfill. (On the `update()` path this rarely
    // fires — a new draft version has no rows yet — but it keeps re-saves of the
    // SAME version, e.g. revert(), free of churn.)
    if (targetUnchanged && staleRows.length === 0 && backfillRows.length === 0) {
      return [];
    }

    // Flow-level content sets, for events (see the doc-block).
    const beforeContent = new Set(existing.map(bindingKey));
    const survivingRows = existing.filter((e) => keep.has(e.flowVersionId) && e.flowVersionId !== flowVersionId);
    const afterContent = new Set([...survivingRows, ...rows, ...backfillRows].map(bindingKey));

    const idsToDelete = [...existingForVersion, ...staleRows].map((e) => e.flowSecretBindingId);
    if (idsToDelete.length > 0) {
      // org-scoped so the MissingOrgFilter guard sees its tenant predicate.
      await em.delete(FlowSecretBinding, { organizationId, flowSecretBindingId: In(idsToDelete) });
    }
    const inserts = [...rows, ...backfillRows];
    if (inserts.length > 0) {
      await em.insert(FlowSecretBinding, inserts);
    }

    // Per-row created/deleted events for the dependency-graph sync layer and the
    // mutation-audit trail. RETURNED (not emitted here) so the caller can flush
    // them AFTER commit (F2). They use emit() (permissive 2-or-3-segment form)
    // because the event name has underscores in the first segment, which
    // sendMessage() rejects.
    return this.computeBindingDiffEvents(organizationId, flowId, beforeContent, afterContent, [...rows, ...backfillRows], existing, bindingKey);
  }

  /**
   * Drop binding rows for every version outside `keepVersionIds`. Used by
   * `publish()`, which moves publishedVersionId without touching any graph: the
   * version it supersedes is no longer published NOR draft, so its rows must not
   * keep protecting secrets that neither live version references any more.
   */
  private async pruneBindingsToVersions(em: EntityManager, organizationId: string, flowId: string, keepVersionIds: (string | null | undefined)[]): Promise<PendingEmit[]> {
    const keep = new Set<string>(keepVersionIds.filter((v): v is string => typeof v === 'string' && v.length > 0));
    const existing = await em.find(FlowSecretBinding, { where: { organizationId, flowId } });
    const staleRows = existing.filter((e) => !keep.has(e.flowVersionId));
    if (staleRows.length === 0) return [];

    const bindingKey = (r: { nodeId: string; secretRefId: string; fieldPath: string }) => `${r.nodeId}::${r.secretRefId}::${r.fieldPath}`;
    const beforeContent = new Set(existing.map(bindingKey));
    const survivingRows = existing.filter((e) => keep.has(e.flowVersionId));
    const afterContent = new Set(survivingRows.map(bindingKey));

    await em.delete(FlowSecretBinding, { organizationId, flowSecretBindingId: In(staleRows.map((e) => e.flowSecretBindingId)) });
    // Pruning only ever removes rows — no created candidates. Events RETURNED for
    // the caller to flush after commit (F2).
    return this.computeBindingDiffEvents(organizationId, flowId, beforeContent, afterContent, [], existing, bindingKey);
  }

  /** Which of `secretRefIds` are ACTIVE SecretRefs in this org that a flow may have (svc-944-05). */
  private async filterActiveSecretRefIds(em: EntityManager, organizationId: string, given: string[]): Promise<Set<string>> {
    const secretRefIds = given.filter(isSecretId); // Postgres fails at any other text, and the error repeats it
    if (secretRefIds.length === 0) return new Set();
    const validRefs = await em.find(SecretRef, {
      where: { secretRefId: In(secretRefIds), organizationId, isActive: true },
      select: { secretRefId: true },
    });
    const reserved = await notForFlows(em, organizationId, secretRefIds);
    return new Set(validRefs.map((r) => r.secretRefId).filter((id) => !reserved.has(id)));
  }

  /**
   * Derive the rows for a retained version that currently has none, from its
   * STORED graph. Unlike the caller-supplied graph these rows are NOT run through
   * the 422 validation: a published graph referencing a since-deactivated secret
   * is already-broken state that its own publish gate owns, and failing every
   * subsequent save on it would be a worse outcome than binding what still
   * resolves. Unknown/inactive refs are dropped (and logged) instead.
   */
  private async deriveBackfillRows(em: EntityManager, organizationId: string, flowId: string, flowVersionId: string): Promise<BindingRow[]> {
    // SECURITY (audit 2026-05-21 svc-Vuln-2): org-scope every FlowVersion lookup.
    const version = await em.findOne(FlowVersion, { where: { flowVersionId, organizationId, flowId } });
    const graph = version?.data;
    if (!graph?.nodes) return [];

    const rows = this.deriveBindingRows(graph, organizationId, flowId, flowVersionId);
    if (rows.length === 0) return [];

    const validIds = await this.filterActiveSecretRefIds(em, organizationId, [...new Set(rows.map((r) => r.secretRefId))]);
    const kept = rows.filter((r) => validIds.has(r.secretRefId));
    if (kept.length !== rows.length) {
      this.logger.warn(`Backfilling bindings for flow ${flowId} version ${flowVersionId}: skipped ${rows.length - kept.length} reference(s) to a missing/inactive secret`);
    }
    return kept;
  }

  /**
   * Compute the flow-level (version-blind) binding-diff events. `createdCandidates`
   * / `deletedCandidates` supply the row that carries each content key, so the
   * event payload can name the version the change landed on.
   *
   * F2 (roulette): RETURNS the events (does not emit) so the caller flushes them
   * after the transaction commits — a rollback must not leak a binding event.
   */
  private computeBindingDiffEvents(
    organizationId: string,
    flowId: string,
    beforeContent: Set<string>,
    afterContent: Set<string>,
    createdCandidates: Array<{ flowVersionId: string; nodeId: string; secretRefId: string; fieldPath: string }>,
    deletedCandidates: Array<{ flowVersionId: string; nodeId: string; secretRefId: string; fieldPath: string }>,
    bindingKey: (r: { nodeId: string; secretRefId: string; fieldPath: string }) => string,
  ): PendingEmit[] {
    const events: PendingEmit[] = [];
    const emitted = new Set<string>();
    for (const row of createdCandidates) {
      const key = bindingKey(row);
      if (beforeContent.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      events.push({
        via: 'emit',
        name: 'flow_secret_binding.created',
        payload: {
          organizationId,
          flowId,
          flowVersionId: row.flowVersionId,
          nodeId: row.nodeId,
          secretRefId: row.secretRefId,
          fieldPath: row.fieldPath,
        },
      });
    }

    emitted.clear();
    for (const row of deletedCandidates) {
      const key = bindingKey(row);
      if (afterContent.has(key) || emitted.has(key)) continue;
      emitted.add(key);
      events.push({
        via: 'emit',
        name: 'flow_secret_binding.deleted',
        payload: {
          organizationId,
          flowId,
          flowVersionId: row.flowVersionId,
          nodeId: row.nodeId,
          secretRefId: row.secretRefId,
          fieldPath: row.fieldPath,
        },
      });
    }
    return events;
  }

  /**
   * Emit a batch of collected events (F2 — always called AFTER the surrounding
   * `dataSource.transaction(...)` resolves). Preserves each event's original
   * dispatch method: 2-segment domain events via `sendMessage`, 3-segment /
   * underscore-first events via the permissive `emit`. In-order.
   */
  private async flushEvents(pending: PendingEmit[]): Promise<void> {
    return flushPendingEmits(this.events, pending);
  }
}

/** Says in the events of a change who made it. */
const by = (actorUserId: string | undefined, events: PendingEmit[]): PendingEmit[] => events.map((e) => ({ ...e, payload: { ...(e.payload as object), actorUserId: personOrNull(actorUserId) } }));

/** A row as inserted into `flow_secret_bindings` (see FlowSecretBinding). */
interface BindingRow {
  organizationId: string;
  flowId: string;
  flowVersionId: string;
  nodeId: string;
  secretRefId: string;
  fieldPath: string;
}

/** Decoded keyset cursor for listForOrg — the last row's (updatedDate, flowId). */
interface FlowListCursor {
  updatedDate: string;
  flowId: string;
}

/**
 * F4 (roulette): encode the keyset cursor as opaque base64 of the last row's
 * `(updatedDate, flowId)`. `updatedDate` is an ISO string with
 * microseconds, the full precision of the column. No caller parses this — the format is
 * an internal detail.
 */
function encodeFlowCursor(updatedDate: string, flowId: string): string {
  return Buffer.from(JSON.stringify({ u: updatedDate, id: flowId }), 'utf8').toString('base64');
}

/**
 * Decode a listForOrg keyset cursor; null when there is none. One that we have not made is a 400: it used
 * to be a 500 from the database, or the first page, which a client would read again and again. (svc-058-05)
 */
function decodeFlowCursor(cursor: string | undefined): FlowListCursor | null {
  if (!cursor) return null;
  let parsed: { u?: unknown; id?: unknown } | null;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as typeof parsed;
  } catch {
    parsed = null;
  }
  if (typeof parsed?.u !== 'string' || !isCursorTime(parsed.u) || !isUUID(parsed.id)) throw new BadRequestException('Invalid cursor.');
  return { updatedDate: parsed.u, flowId: parsed.id as string };
}

/** The component ids in the draft of flow `f`, each once, in the order of the nodes. NULL without any. */
const DRAFT_COMPONENT_IDS_SQL = `(
  SELECT array_agg(c."id" ORDER BY c."at")
    FROM (SELECT n.value->'data'->>'componentId' AS "id", MIN(n.ordinality) AS "at"
            FROM "flow_versions" v
           CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(v."data"->'nodes') WHEN 'array' THEN v."data"->'nodes' ELSE '[]'::jsonb END) WITH ORDINALITY n
           WHERE v."flowVersionId" = f."draftVersionId"
             AND v."organizationId" = f."organizationId"
             AND n.value->>'type' = '${COMPONENT_NODE_TYPE}'
             AND n.value->'data'->>'componentId' <> ''
           GROUP BY 1) c)`;
