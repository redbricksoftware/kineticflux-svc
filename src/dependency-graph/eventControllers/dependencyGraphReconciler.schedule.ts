import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';

@Injectable()
export class DependencyGraphReconcilerSchedule {
  private readonly log = new Logger(DependencyGraphReconcilerSchedule.name);

  constructor(
    private readonly graph: DependencyGraphService,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
  ) {}

  @Cron(process.env['DEPGRAPH_RECONCILE_CRON'] ?? CronExpression.EVERY_DAY_AT_3AM)
  async nightlyReconcile(): Promise<void> {
    const allOrgs = await this.orgs.find({ select: { organizationId: true } });
    for (const o of allOrgs) {
      try {
        const out = await this.graph.reconcileOrg(o.organizationId);
        this.log.log(
          `depgraph.reconcile.org_done org=${o.organizationId} flowsScanned=${out.flowsScanned} edgesAdded=${out.edgesAdded} edgesRemoved=${out.edgesRemoved} driftDetected=${out.driftDetected}`,
        );
      } catch (err) {
        this.log.error(
          `depgraph.reconcile.org_failed org=${o.organizationId} error=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}
