import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformEventLog, PlatformEventLogDTO } from '@kineticflux/shared-dto';
import { redactEvent, applySizeCap } from './platformEventLogRedaction';
import { PlatformEventLogStream } from './platformEventLogStream';

export interface RecordInput {
  eventName: string;
  organizationId: string | null;
  actorUserId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

@Injectable()
export class PlatformEventLogService {
  private readonly logger = new Logger(PlatformEventLogService.name);

  constructor(
    @InjectRepository(PlatformEventLog) private readonly writer: Repository<PlatformEventLog>,
    @InjectRepository(PlatformEventLog, 'read') private readonly reader: Repository<PlatformEventLog>,
    private readonly stream: PlatformEventLogStream,
  ) {}

  async record(input: RecordInput): Promise<void> {
    try {
      const { payload: redacted, status } = redactEvent(input.eventName, input.payload);
      const capped = applySizeCap(redacted);

      const row = this.writer.create({
        eventName: input.eventName,
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        payload: capped,
        redactionStatus: status,
        occurredAt: input.occurredAt,
      });
      const saved = await this.writer.save(row);

      // Push to SSE stream after persist (best-effort).
      try {
        this.stream.push(this.toDTO(saved));
      } catch (err) {
        this.logger.warn('platform_event_log stream push failed', err);
      }
    } catch (err) {
      this.logger.error('platform_event_log persist failed', err);
      // INTENTIONAL: swallow. Event log is observability, not auditability.
    }
  }

  toDTO(row: PlatformEventLog): PlatformEventLogDTO {
    return {
      id: row.id,
      occurredAt: row.occurredAt.toISOString(),
      eventName: row.eventName,
      organizationId: row.organizationId,
      organization: null,       // joined-in by the read endpoint (Task 14), not here
      actorUserId: row.actorUserId,
      actor: null,              // joined-in by the read endpoint (Task 14), not here
      redactionStatus: row.redactionStatus,
      payload: row.payload,
    };
  }
}
