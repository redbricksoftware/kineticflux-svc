import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Alert, AlertRowDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { AlertsQueryService } from './alertsQuery.service';

/**
 * Ack + clear (DELETE) for alerts.
 *
 * - `ack` is idempotent: re-acking returns the existing row without re-emitting
 *   `alert.acked` (spec §6.3).
 * - `clear` is a hard delete (spec §6.4) — emits `alert.deleted`.
 * - Cross-org returns NotFoundException to avoid leaking existence.
 */
@Injectable()
export class AlertsAckService {
  constructor(
    @InjectRepository(Alert) private readonly alertsRepo: Repository<Alert>,
    private readonly events: KFEventEmitterV2,
    private readonly query: AlertsQueryService,
  ) {}

  async ack(organizationId: string, alertId: string, actorUserId: string): Promise<AlertRowDTO> {
    const row = await this.alertsRepo.findOne({ where: { alertId, organizationId } });
    if (!row) throw new NotFoundException(`Alert not found: ${alertId}`);

    if (row.ackAt) {
      // Idempotent — already acked.
      return this.query.toDTO(row);
    }

    row.ackAt = new Date();
    row.ackBy = actorUserId;
    const saved = await this.alertsRepo.save(row);

    await this.events.sendMessage('alert.acked', {
      alertId: saved.alertId,
      organizationId: saved.organizationId,
      ackBy: actorUserId,
    });

    return this.query.toDTO(saved);
  }

  async clear(organizationId: string, alertId: string, actorUserId: string): Promise<void> {
    const row = await this.alertsRepo.findOne({ where: { alertId, organizationId } });
    if (!row) throw new NotFoundException(`Alert not found: ${alertId}`);

    await this.alertsRepo.remove(row);

    await this.events.sendMessage('alert.deleted', {
      alertId,
      organizationId,
      actorUserId,
    });
  }
}
