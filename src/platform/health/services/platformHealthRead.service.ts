import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import type { HealthEntitySnapshotDTO } from '@kineticflux/shared-dto/dist/platform/healthEntitySnapshot.dto';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/dist/platform/healthTransition.dto';
import type { PlatformHealthSnapshotDTO } from '@kineticflux/shared-dto/dist/platform/platformHealth.dto';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry';
import { HealthStateService } from './healthState.service';

@Injectable()
export class PlatformHealthReadService {
  constructor(
    private readonly registry: HealthProbeRegistry,
    private readonly state: HealthStateService,
    @InjectRepository(PlatformHealthTransition, 'read') private readonly txRepo: Repository<PlatformHealthTransition>,
  ) {}

  async snapshot(): Promise<PlatformHealthSnapshotDTO> {
    const allStates = await this.state.readAllStates();
    const entities: HealthEntitySnapshotDTO[] = this.registry
      .all()
      .map((p) => {
        const s = allStates[p.id];
        return {
          id: p.id,
          kind: p.kind,
          displayName: p.displayName,
          status: s?.status ?? 'unknown',
          lastCheckAt: s?.lastCheckAt ?? null,
          lastTransitionAt: s?.lastTransitionAt ?? null,
          errorSummary: s?.status === 'down' ? (s.lastErrorSummary ?? null) : null,
          detail: {},
        };
      })
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.displayName.localeCompare(b.displayName));

    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await this.txRepo
      .createQueryBuilder('t')
      .where('t.atTs > :cutoff', { cutoff })
      .orderBy('t.atTs', 'DESC')
      .limit(200)
      .getMany();

    const recentTransitions: HealthTransitionDTO[] = rows.map((r) => ({
      id: r.id,
      entityId: r.entityId,
      fromStatus: r.fromStatus,
      toStatus: r.toStatus,
      atTs: r.atTs.toISOString(),
      errorSummary: r.errorSummary,
    }));

    return { entities, recentTransitions };
  }
}
