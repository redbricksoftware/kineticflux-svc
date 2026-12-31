import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Flow, type FlowNode, FlowRun, FlowVersion, RunPriorityTierENUM, RunTriggerENUM, Template, TemplateScopeENUM, type TestRunResponseDTO } from '@kineticflux/shared-dto';
import { refuseNoVersion, withVersions } from '../../flows/stepVersions.js';
import { RunsEnqueueService, type KickoffTransactionInput } from '../../runs/services/runsEnqueue.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_TEST_RUN_STARTED, type TemplateTestRunStartedPayload } from '../events/template.events.js';

export interface TemplateTestRunCaller {
  userId: string;
}

/** Minimal payload shape emitted by worker for terminal run events. */
interface RunTerminalPayload {
  flowId: string;
  organizationId?: string;
  flowRunId?: string;
}

/** How long the run of a test can be looked at after its end. */
export const TEST_RUN_KEPT_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class TemplateTestRunService {
  private readonly log = new Logger(TemplateTestRunService.name);

  /**
   * svc-34-F6: the ephemeral flows of this replica whose run has not ended. Lets
   * onRunTerminal do nothing for the overwhelmingly common other runs. What
   * another replica started, or this one before a restart, the hourly sweep hides.
   */
  private readonly ephemeralFlowIds = new Set<string>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(Template, 'read') private readonly templateRead: Repository<Template>,
    private readonly runsEnqueue: RunsEnqueueService,
    private readonly events: KFEventEmitterV2,
    private readonly budgetGate: BudgetGate,
  ) {}

  /**
   * Creates an ephemeral Flow + FlowVersion + FlowRun inside a single
   * transaction, then enqueues the run post-commit and emits
   * TEMPLATE_TEST_RUN_STARTED.
   *
   * The ephemeral flow is flagged with `isEphemeralTestRun = true` so the
   * terminal-event listener can hide it and the hourly sweep delete it.
   */
  async kickoff(orgId: string, templateId: string, graph: { nodes: unknown[]; edges: unknown[] }, caller: TemplateTestRunCaller): Promise<TestRunResponseDTO> {
    // svc-34-F3: validate that the templateId belongs to this org (ORG scope)
    // or is a PLATFORM-scoped template (visible to all orgs).  Without this
    // check the documented 404 response is unreachable and ephemeral runs can be
    // tagged with a foreign / non-existent templateId.
    const template = await this.templateRead.findOne({
      where: [
        { templateId, organizationId: orgId },
        { templateId, scope: TemplateScopeENUM.PLATFORM },
      ],
    });
    if (!template) {
      throw new NotFoundException(`Template not found: ${templateId}`);
    }

    refuseNoVersion(graph.nodes as FlowNode[]);
    // As in a flow that is made from the template: every step without a version is new.
    const nodes = withVersions(graph.nodes as FlowNode[]);

    // SVC-SEC-173: the template test-run is a real, billable run — it creates a
    // FlowRun and the worker executes the graph — but it reaches
    // `kickoffWithinTransaction` DIRECTLY, and that chokepoint carries only the
    // KF-tier/on-prem backstop. Every other run-creation path (enqueue,
    // enqueuePartial, the schedule poller) runs the credit gate first, so
    // without this call a SUSPENDED or credit-exhausted org could execute
    // cost-incurring components here with no enforcement at all: the runner's
    // mid-run budget check is fail-open and covers a different dimension, and
    // `assertCreditsAvailable` — the SUSPENDED-billing + credit-exhaustion
    // gate — has no runtime counterpart.
    //
    // Unconditional, matching `enqueue()` since flow-compute billing (bryced
    // ruling 2026-08-01 #3): gating on the graph containing a cost-incurring
    // component would let a zero-balance org run pure-integration flows free.
    // Called BEFORE the transaction opens so the token-svc round-trip never
    // happens while holding DB locks, and so a rejected test run writes no rows.
    //
    // ADMISSION → 'deny' (SVC-SEC-054 ruling #18). The ephemeral Flow, the
    // FlowRun and the queue push all happen below this line, so nothing is in
    // flight. The finding this call site was created for (SVC-SEC-173) was
    // precisely that a run could start here with no enforcement — leaving it
    // fail-open would re-open that hole for the whole duration of any token-svc
    // outage.
    await this.budgetGate.assertCreditsAvailable(orgId, 'deny');

    const { runId, ephemeralFlowId, queueDescriptor } = await this.dataSource.transaction(async (em) => {
      // 1. Create the ephemeral Flow row.
      const flowData = em.create(Flow, {
        organizationId: orgId,
        name: `__test_run_${templateId}_${randomUUID().slice(0, 8)}`,
        isActive: true,
        basedOnTemplateId: templateId,
        isEphemeralTestRun: true,
        isLocked: false,
        lockedByUserId: null,
        lockedAt: null,
        publishedVersionId: null,
        draftVersionId: null,
      } as Partial<Flow>);

      const flow = await em.save(Flow, flowData);

      // 2. Compute versionNumber = MAX+1 within this transaction.
      const result = await em.query<Array<{ next: number }>>(`SELECT COALESCE(MAX("versionNumber"), 0) + 1 AS next FROM "flow_versions" WHERE "flowId" = $1`, [flow.flowId]);
      const versionNumber = Number(result[0]?.next ?? 1);

      // 3. Create the FlowVersion row.
      const versionData = em.create(FlowVersion, {
        organizationId: orgId,
        flowId: flow.flowId,
        versionNumber,
        data: { nodes, edges: graph.edges, viewport: { x: 0, y: 0, zoom: 1 } },
        publishedAt: new Date(), // published immediately for test-run purposes
        createdByUserId: caller.userId,
      } as Partial<FlowVersion>);

      const version = await em.save(FlowVersion, versionData);

      // 4. Update flow to point both pointers at the new version.
      await em.save(Flow, {
        ...flow,
        publishedVersionId: version.flowVersionId,
        draftVersionId: version.flowVersionId,
      } as Flow);

      // 5. Build the flow snapshot to pass to the runner.
      const flowSnapshot = {
        nodes,
        edges: graph.edges,
        viewport: { x: 0, y: 0, zoom: 1 },
      };

      // 6. Kick off the run within the same transaction.
      const kickoffInput: KickoffTransactionInput = {
        organizationId: orgId,
        flowId: flow.flowId,
        triggeredBy: RunTriggerENUM.TEMPLATE_TEST,
        actorUserId: caller.userId,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        maxRetries: 0,
        timeoutSeconds: null,
        flowSnapshot,
      };

      const { run, queueDescriptor } = await this.runsEnqueue.kickoffWithinTransaction(em, kickoffInput);

      return {
        runId: run.flowRunId,
        ephemeralFlowId: flow.flowId,
        queueDescriptor,
      };
    });

    // 7. Post-commit: tell the workers of the run (they would not see it before the commit).
    await this.runsEnqueue.enqueueRun(queueDescriptor);

    // svc-34-F6: register the ephemeral flowId so onRunTerminal can skip the
    // DB read for the common non-ephemeral case.
    this.ephemeralFlowIds.add(ephemeralFlowId);

    // 8. Emit the audit event.
    const payload: TemplateTestRunStartedPayload = {
      templateId,
      runId,
      ephemeralFlowId,
      organizationId: orgId,
      actorUserId: caller.userId,
    };
    await this.events.sendMessage(TEMPLATE_TEST_RUN_STARTED, payload);

    return { runId, ephemeralFlowId };
  }

  // ─── Terminal-event listener ───────────────────────────────────────────────

  /**
   * Listens for run.completed / run.failed / run.cancelled / run.timed_out events.
   * The ephemeral flow leaves the lists, but its run stays for a day: "View logs"
   * is offered when the run has ended. (svc-109-01)
   */
  @OnEvent('run.completed')
  @OnEvent('run.failed')
  @OnEvent('run.cancelled')
  @OnEvent('run.timed_out')
  async onRunTerminal(payload: RunTerminalPayload): Promise<void> {
    if (!payload?.flowId) return;

    if (!this.ephemeralFlowIds.has(payload.flowId)) return;

    await this.hideEnded(payload.flowId);
    this.ephemeralFlowIds.delete(payload.flowId);
  }

  /** Marks ephemeral flows as deleted whose run has ended: the given one, or all. */
  private async hideEnded(flowId?: string): Promise<void> {
    // The event may be faster than the end of the run in the row. A run that is still QUEUED there
    // is left to the sweep: the waiting runs of a deleted flow are cancelled.
    const goesOn = flowId ? `r."status" = 'QUEUED'` : 'r."finishedAt" IS NULL';
    const update = this.dataSource
      .getRepository(Flow)
      .createQueryBuilder()
      .update()
      .comment('@cross-org: the flows of ended test runs of all orgs')
      .set({ standardFields: { deletedDate: () => 'NOW()' } })
      .where('"isEphemeralTestRun" AND "deletedDate" IS NULL')
      .andWhere(`NOT EXISTS (SELECT 1 FROM "flow_runs" r WHERE r."flowId" = "flows"."flowId" AND ${goesOn})`);
    if (flowId) update.andWhere('"flowId" = :flowId', { flowId });
    await update.execute();
  }

  /**
   * Looks up a Flow by flowId. Throws NotFoundException if it doesn't exist.
   * Used by the ephemeral DELETE route to verify existence before checking
   * the isEphemeralTestRun flag.
   */
  async findFlowOrThrow(flowId: string): Promise<Flow> {
    const flow = await this.flowRead.createQueryBuilder('flow').comment('@cross-org: ephemeral DELETE route; controller post-verifies flow.organizationId').withDeleted().where('flow."flowId" = :flowId', { flowId }).getOne();
    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found`);
    }
    return flow;
  }

  /**
   * Deletes an ephemeral flow's Run, FlowVersion, and Flow rows in a
   * transaction. Idempotent — re-checks isEphemeralTestRun inside the
   * transaction before deleting.
   */
  async deleteEphemeralFlow(flowId: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const flow = await em.createQueryBuilder(Flow, 'flow').comment('@cross-org: ephemeral flow PK lookup; ephemeral flag re-checked before delete').withDeleted().where('flow."flowId" = :flowId', { flowId }).getOne();
      if (!flow || !flow.isEphemeralTestRun) return;

      // Delete child rows first (FK constraints), then the flow itself.
      await em.createQueryBuilder().comment('@cross-org: ephemeral flow cleanup; tenancy verified upstream').delete().from(FlowRun).where('"flowId" = :flowId', { flowId }).execute();
      await em.delete(FlowVersion, { flowId });
      await em.createQueryBuilder().comment('@cross-org: ephemeral flow cleanup; tenancy verified upstream').delete().from(Flow).where('"flowId" = :flowId', { flowId }).execute();
    });
    // svc-34-F6: cleanup complete — remove from the in-memory tracking set.
    this.ephemeralFlowIds.delete(flowId);
    this.log.log(`Deleted ephemeral flow ${flowId}`);
  }

  // ─── Hourly sweeper ────────────────────────────────────────────────────────

  /**
   * Deletes ephemeral flows a day after the end of their run, and hides those whose
   * end was told to another replica. One whose run is still going stays.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'template-test-run-orphan-sweep' })
  async sweepOrphans(): Promise<void> {
    await this.hideEnded();
    const cutoff = new Date(Date.now() - TEST_RUN_KEPT_MS);
    const orphans = await this.dataSource
      .getRepository(Flow)
      .createQueryBuilder('flow')
      .comment('@cross-org: hourly orphan sweeper for ephemeral test-run flows across all orgs')
      .withDeleted()
      .where('flow."isEphemeralTestRun" = :flag', { flag: true })
      .andWhere('flow."createdDate" < :cutoff', { cutoff })
      .andWhere('NOT EXISTS (SELECT 1 FROM "flow_runs" r WHERE r."flowId" = flow."flowId" AND (r."finishedAt" IS NULL OR r."finishedAt" >= :cutoff))')
      .getMany();

    if (orphans.length > 0) {
      this.log.log(`sweepOrphans: found ${orphans.length} test run(s) that ended more than a day ago; deleting`);
    }

    for (const orphan of orphans) {
      try {
        await this.deleteEphemeralFlow(orphan.flowId);
      } catch (err) {
        this.log.error(`sweepOrphans: failed to delete ${orphan.flowId}`, err);
      }
    }
  }
}
