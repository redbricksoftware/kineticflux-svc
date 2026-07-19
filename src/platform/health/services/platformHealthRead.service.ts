import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import type { HealthEntitySnapshotDTO } from '@kineticflux/shared-dto/platform/healthEntitySnapshot.dto';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/platform/healthTransition.dto';
import type { PlatformHealthSnapshotDTO } from '@kineticflux/shared-dto/platform/platformHealth.dto';
import { withTimeout } from '../../../shared/withTimeout.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import { HealthStateService, type EntityState } from './healthState.service.js';

// Bound the HEALTH_REDIS hgetall on the HTTP read path so a health-Redis outage
// degrades the dashboard to all-'unknown' instead of hanging the admin request
// (SVC-BUG-211: the poller had withTimeout but this read path had none). The
// commandTimeout on HEALTH_REDIS also bounds hgetall, but this code-owned race
// guarantees the degraded shape within a bound the read path controls (R6).
const READ_STATES_TIMEOUT_MS = 3_000;

@Injectable()
export class PlatformHealthReadService {
  constructor(
    private readonly registry: HealthProbeRegistry,
    private readonly state: HealthStateService,
    @InjectRepository(PlatformHealthTransition, 'read') private readonly txRepo: Repository<PlatformHealthTransition>,
  ) {}

  async snapshot(): Promise<PlatformHealthSnapshotDTO> {
    // Pre-aborted-signal note: withTimeout is setTimeout-based (no AbortSignal),
    // so no synchronous abort check is required before this race. A typed empty
    // fallback keeps T = Record<string, EntityState> (avoids `.catch` widening
    // to `{}` and the resulting no-unsafe-member-access errors on allStates[id]).
    const emptyStates: Record<string, EntityState> = {};
    const allStates = await withTimeout(this.state.readAllStates(), READ_STATES_TIMEOUT_MS, () => emptyStates).catch(() => emptyStates);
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
    const rows = await this.txRepo.createQueryBuilder('t').where('t.atTs > :cutoff', { cutoff }).orderBy('t.atTs', 'DESC').limit(200).getMany();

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
