// svc/src/platform/health/services/healthTransitionWriter.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import { KFEventEmitterV2 } from '../../../shared/events/ibEventEmitterV2.service';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service';
import type { ComputedTransition } from './healthState.service';

@Injectable()
export class HealthTransitionWriterService {
  private readonly log = new Logger('HealthTransitionWriter');

  constructor(
    @InjectRepository(PlatformHealthTransition) private readonly repo: Repository<PlatformHealthTransition>,
    private readonly events: KFEventEmitterV2,
    private readonly sse: HealthSseBroadcasterService,
  ) {}

  async write(t: ComputedTransition): Promise<void> {
    const row = await this.repo.save({
      entityId: t.entityId,
      fromStatus: t.fromStatus,
      toStatus: t.toStatus,
      atTs: t.atTs,
      errorSummary: t.errorSummary,
    } as Partial<PlatformHealthTransition>);

    const payload = {
      id: row.id,
      entityId: t.entityId,
      fromStatus: t.fromStatus,
      toStatus: t.toStatus,
      atTs: t.atTs.toISOString(),
      errorSummary: t.errorSummary,
    };
    this.events.emit('platform.health.transition', payload);
    this.sse.push(payload);
    this.log.log({ transition: payload }, 'health transition');
  }
}
