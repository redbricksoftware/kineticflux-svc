import { Injectable } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { QueueHealthEventDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

@Injectable()
export class QueueHealthSseBroadcasterService {
  readonly subject$ = new Subject<QueueHealthEventDTO>();

  push(event: QueueHealthEventDTO): void {
    this.subject$.next(event);
  }
}
