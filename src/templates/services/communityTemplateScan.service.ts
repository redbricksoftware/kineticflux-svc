import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Template } from '@kineticflux/shared-dto/templates/template.entity';
import { TemplateReviewStatusENUM } from '@kineticflux/shared-dto/enums/templateReviewStatus.enum';
import type { TemplateScanVerdict } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_SCAN_COMPLETED } from '../events/template.events.js';
import { isNameCollision } from './templateNameCollision.js';
import { promoteTemplateMetadataSet } from './pendingTemplateMetadata.js';
import { runDeterministicScan, SCANNER_VERSION } from './communityTemplateScan.rules.js';
import { boundFindings } from './templateScanFindings.js';
import { redactError } from './templateScanRedaction.js';
import { CommunityTemplateLlmScreen } from './communityTemplateLlmScreen.service.js';

/** Rows stuck in SCANNING longer than this are orphans (pod died mid-scan) → fail-closed to human review. */
const STALE_SCANNING_MS = 15 * 60 * 1000;

@Injectable()
export class CommunityTemplateScanService implements OnApplicationBootstrap {
  private readonly logger = new Logger(CommunityTemplateScanService.name);

  constructor(
    @InjectRepository(Template) private readonly templateWrite: Repository<Template>,
    private readonly llmScreen: CommunityTemplateLlmScreen,
    private readonly events: KFEventEmitterV2,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.reconcileStaleScanning();
  }

  @Interval(300_000)
  async reconcileStaleScanning(): Promise<number> {
    const cutoff = new Date(Date.now() - STALE_SCANNING_MS);
    const res = await this.templateWrite
      .createQueryBuilder()
      .comment('@cross-org: community-template stale-SCANNING reconciler (fail-closed)')
      .update(Template)
      .set({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW })
      .where(`"scope" = 'COMMUNITY' AND "reviewStatus" = :scanning AND "updatedAt" < :cutoff`, {
        scanning: TemplateReviewStatusENUM.SCANNING,
        cutoff,
      })
      .execute();
    const pendingRes = await this.templateWrite
      .createQueryBuilder()
      .comment('@cross-org: community-template stale pending-SCANNING reconciler (fail-closed)')
      .update(Template)
      .set({ pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW })
      .where(`"scope" = 'COMMUNITY' AND "pendingReviewStatus" = :scanning AND "updatedAt" < :cutoff`, {
        scanning: TemplateReviewStatusENUM.SCANNING,
        cutoff,
      })
      .execute();
    const total = (res.affected ?? 0) + (pendingRes.affected ?? 0);
    if (total > 0) this.logger.warn(`Reconciled ${total} stale SCANNING community template(s) to PENDING_REVIEW`);
    return total;
  }

  /** Never throws — any failure fails CLOSED to PENDING_REVIEW (spec §4.2). */
  async scan(templateId: string): Promise<void> {
    try {
      const row = await this.templateWrite.createQueryBuilder('t').comment('@cross-org: community-template scan load (platform pipeline)').where('t."templateId" = :templateId AND t."scope" = \'COMMUNITY\'', { templateId }).getOne();
      if (!row) return;

      const pendingMode = row.pendingReviewStatus === TemplateReviewStatusENUM.SCANNING;
      if (!pendingMode && row.reviewStatus !== TemplateReviewStatusENUM.SCANNING) return; // nothing to do

      const nodes = pendingMode ? (row.pendingNodes ?? []) : row.nodes;
      const edges = pendingMode ? (row.pendingEdges ?? []) : row.edges;

      // SVC-SEC-242: screen the metadata that is actually UNDER REVIEW. On the
      // pending-update path the live `row.name`/`row.description` are now the
      // OLD, already-approved ones — the publisher's proposed text sits in
      // `pendingMetadata`. Screening the live pair here would hand every update
      // a guaranteed-clean verdict on text nobody looked at, which is the
      // finding this change exists to close. Falls back to the live pair when
      // nothing is staged (a row staged before this column existed).
      const screened = pendingMode && row.pendingMetadata ? { name: row.pendingMetadata.name, description: row.pendingMetadata.description } : { name: row.name, description: row.description };

      const scanned = await runDeterministicScan(nodes, edges, screened);
      const llm = await this.llmScreen.screen({ nodes, edges }, screened, row.organizationId!);
      const findings = [...scanned, ...boundFindings(llm.findings)];

      const verdict: TemplateScanVerdict = {
        scannerVersion: SCANNER_VERSION,
        scannedAt: new Date().toISOString(),
        findings,
        llm: llm.outcome,
      };
      const clean = findings.length === 0 && llm.outcome === 'CLEAN';

      const set = pendingMode
        ? clean
          ? // SVC-SEC-242: the staged metadata is promoted in the SAME guarded
            // UPDATE as the staged graph — a scan-clean update goes live as one
            // unit, and the pendingMetadata slot is released with the rest.
            { nodes, edges, scanVerdict: verdict, approvedAt: new Date(), pendingNodes: null, pendingEdges: null, pendingScanVerdict: null, pendingReviewStatus: null, ...promoteTemplateMetadataSet(row.pendingMetadata) }
          : // FLAGGED: the staged metadata STAYS staged (not promoted, not
            // discarded) — the moderator needs it to make the call, and it must
            // not reach the catalog in the meantime.
            { pendingScanVerdict: verdict, pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW }
        : clean
          ? { reviewStatus: TemplateReviewStatusENUM.LIVE, scanVerdict: verdict, approvedAt: new Date() }
          : { reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, scanVerdict: verdict };

      const write = (columns: object) =>
        this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: community-template scan verdict write')
          .update(Template)
          // Cast via `as unknown as QueryDeepPartialEntity<Template>` — the jsonb
          // nodes/edges/scanVerdict columns are typed as FlowNode[]/FlowEdge[]/
          // TemplateScanVerdict (nested Record<string, unknown> shapes) in the
          // entity, which otherwise conflicts with the recursive
          // _QueryDeepPartialEntity constraint (same pattern as
          // conversation.service.ts / rbacSeed.service.ts).
          .set(columns)
          .where('"templateId" = :templateId', { templateId })
          // Durability guard (fix wave 1, Important 1): only complete the
          // transition out of SCANNING if the row is STILL SCANNING on the
          // column this scan owns. Without this, a straggler/duplicate scan()
          // (an LLM call that outlives the 15-min reconciler window, or a
          // duplicate `template.community_published` delivery) could complete
          // CLEAN and clobber a reconciler-set PENDING_REVIEW, or a later admin
          // REJECTED/SUSPENDED, with LIVE. affected===0 means the row already
          // moved on under us — that is the correct no-op; never retry/force.
          .andWhere(pendingMode ? `"pendingReviewStatus" = 'SCANNING'` : `"reviewStatus" = 'SCANNING'`)
          .execute();
      let promoted = clean;
      const writeResult = await write(set).catch((err: unknown) => {
        if (!pendingMode || !isNameCollision(err)) throw err;
        // Another template of the publisher took the name meanwhile: a moderator sees why it waits (svc-107-04).
        promoted = false;
        const nameTaken = { code: 'name_taken', field: 'name', detail: 'The publisher has another template with this name by now, so the update cannot go live under it.' };
        return write({ pendingScanVerdict: { ...verdict, findings: [...findings, nameTaken] }, pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW });
      });

      // Gate the event on the guarded write actually landing — a 0-affected
      // straggler means this scan's verdict was NOT applied, so emitting
      // scan_completed (with a `clean` value describing a write that never
      // happened) would misrepresent the row's true current state.
      if ((writeResult.affected ?? 0) > 0) {
        await this.events.sendMessage(TEMPLATE_SCAN_COMPLETED, { templateId, organizationId: row.organizationId, clean: promoted, mode: pendingMode ? 'UPDATE' : 'INITIAL' });
      } else {
        this.logger.warn(`scan(${templateId}) verdict write matched 0 rows (row already left SCANNING) — skipping scan_completed event`);
      }
    } catch (err) {
      this.logger.error(`scan(${templateId}) failed — failing closed to PENDING_REVIEW`, redactError(err));
      try {
        await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: community-template scan failure fail-closed write')
          .update(Template)
          .set({ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW })
          .where(`"templateId" = :templateId AND "reviewStatus" = 'SCANNING'`, { templateId })
          .execute();
        await this.templateWrite
          .createQueryBuilder()
          .comment('@cross-org: community-template scan failure fail-closed pending write')
          .update(Template)
          .set({ pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW })
          .where(`"templateId" = :templateId AND "pendingReviewStatus" = 'SCANNING'`, { templateId })
          .execute();
      } catch {
        // Row stays SCANNING — the reconciler sweep is the last-resort backstop.
      }
    }
  }
}
