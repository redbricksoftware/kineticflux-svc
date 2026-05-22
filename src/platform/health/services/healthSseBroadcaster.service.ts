import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/dist/platform/healthTransition.dto';

@Injectable()
export class HealthSseBroadcasterService {
  readonly subject$ = new Subject<HealthTransitionDTO>();
  push(t: HealthTransitionDTO): void {
    this.subject$.next(t);
  }
}
