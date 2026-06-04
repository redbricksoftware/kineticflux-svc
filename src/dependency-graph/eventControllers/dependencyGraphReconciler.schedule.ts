import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';

// ASMISC-4: page the org list cursor-style rather than loading every org row
// into memory up front. Keeps the nightly job's working set bounded as the org
// count grows. Read at call time (not module-load) so ops can tune it without a
// restart. Default 200.
function orgPageSize(): number {
  return Number(process.env['DEPGRAPH_RECONCILE_ORG_PAGE_SIZE'] ?? '200') || 200;
}

@Injectable()
export class DependencyGraphReconcilerSchedule {
  private readonly log = new Logger(DependencyGraphReconcilerSchedule.name);

  constructor(
    private readonly graph: DependencyGraphService,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
  ) {}

  @Cron(process.env['DEPGRAPH_RECONCILE_CRON'] ?? CronExpression.EVERY_DAY_AT_3AM)
  async nightlyReconcile(): Promise<void> {
    // Cursor pagination over organizationId (ASMISC-4): fetch a bounded page,
    // process it, then page past the last id. A slow org no longer forces the
    // whole org list to stay resident in memory.
    const pageSize = orgPageSize();
    let cursor: string | null = null;
    for (;;) {
      const page: Organization[] = await this.orgs.find({
        select: { organizationId: true },
        where: cursor ? { organizationId: MoreThan(cursor) } : {},
        order: { organizationId: 'ASC' },
        take: pageSize,
      });
      if (page.length === 0) break;
      for (const o of page) {
        try {
          const out = await this.graph.reconcileOrg(o.organizationId);
          this.log.log(`depgraph.reconcile.org_done org=${o.organizationId} flowsScanned=${out.flowsScanned} edgesAdded=${out.edgesAdded} edgesRemoved=${out.edgesRemoved} driftDetected=${out.driftDetected}`);
        } catch (err) {
          this.log.error(`depgraph.reconcile.org_failed org=${o.organizationId} error=${err instanceof Error ? err.message : String(err)}`);
        }
      }
      cursor = page[page.length - 1].organizationId;
      if (page.length < pageSize) break;
    }
  }
}
