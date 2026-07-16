import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { Template } from '@kineticflux/shared-dto/templates/template.entity';
import { TemplateReviewStatusENUM } from '@kineticflux/shared-dto/enums/templateReviewStatus.enum';
import type { TemplateScanVerdict } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_SCAN_COMPLETED } from '../events/template.events.js';
import { runDeterministicScan, SCANNER_VERSION } from './communityTemplateScan.rules.js';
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

      const findings = await runDeterministicScan(nodes, edges);
      const llm = await this.llmScreen.screen({ nodes, edges }, { name: row.name, description: row.description }, row.organizationId!);
      findings.push(...llm.findings);

      const verdict: TemplateScanVerdict = {
        scannerVersion: SCANNER_VERSION,
        scannedAt: new Date().toISOString(),
        findings,
        llm: llm.outcome,
      };
      const clean = findings.length === 0 && llm.outcome === 'CLEAN';

      const set = pendingMode
        ? clean
          ? { nodes, edges, scanVerdict: verdict, approvedAt: new Date(), pendingNodes: null, pendingEdges: null, pendingScanVerdict: null, pendingReviewStatus: null }
          : { pendingScanVerdict: verdict, pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW }
        : clean
          ? { reviewStatus: TemplateReviewStatusENUM.LIVE, scanVerdict: verdict, approvedAt: new Date() }
          : { reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW, scanVerdict: verdict };

      const writeResult = await this.templateWrite
        .createQueryBuilder()
        .comment('@cross-org: community-template scan verdict write')
        .update(Template)
        // Cast via `as unknown as QueryDeepPartialEntity<Template>` — the jsonb
        // nodes/edges/scanVerdict columns are typed as FlowNode[]/FlowEdge[]/
        // TemplateScanVerdict (nested Record<string, unknown> shapes) in the
        // entity, which otherwise conflicts with the recursive
        // _QueryDeepPartialEntity constraint (same pattern as
        // conversation.service.ts / rbacSeed.service.ts).
        .set(set as unknown as QueryDeepPartialEntity<Template>)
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

      // Gate the event on the guarded write actually landing — a 0-affected
      // straggler means this scan's verdict was NOT applied, so emitting
      // scan_completed (with a `clean` value describing a write that never
      // happened) would misrepresent the row's true current state.
      if ((writeResult.affected ?? 0) > 0) {
        await this.events.sendMessage(TEMPLATE_SCAN_COMPLETED, { templateId, organizationId: row.organizationId, clean, mode: pendingMode ? 'UPDATE' : 'INITIAL' });
      } else {
        this.logger.warn(`scan(${templateId}) verdict write matched 0 rows (row already left SCANNING) — skipping scan_completed event`);
      }
    } catch (err) {
      this.logger.error(`scan(${templateId}) failed — failing closed to PENDING_REVIEW`, err instanceof Error ? err.stack : String(err));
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
