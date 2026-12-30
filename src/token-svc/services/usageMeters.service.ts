import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MeterAggregationENUM, type CreateMeterDTO, type MeterDTO, type MeterEventResponseDTO, type PostAdminMeterEventDTO } from '@redbricksoftware/token-svc-sdk/types';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { isConflict, tokenSvcStatus } from '../tokenSvcErrorClass.js';
import type { ConnectorCallRecord } from '../usage/connectorCall.js';
import { TokenSvcClientService } from './token-svc-client.service.js';

export const FLOW_COMPUTE_METER = 'flow-compute';
export const CONNECTOR_CALLS_METER = 'connector-calls';

/** What svc counts at token-svc apart from LLM calls. */
const METERS: readonly CreateMeterDTO[] = [
  { slug: FLOW_COMPUTE_METER, displayName: 'Flow runtime', unit: 'block', aggregation: MeterAggregationENUM.SUM, description: 'Started blocks of runtime of flow runs, rounded up by svc.' },
  { slug: CONNECTOR_CALLS_METER, displayName: 'Connector calls', unit: 'call', aggregation: MeterAggregationENUM.COUNT, description: 'Calls of connectors to their vendors. Not billable.' },
];

const DEFAULT_BLOCK_MS = 300_000;

export interface FlowComputeRecord {
  orgId: string;
  flowRunId: string;
  durationMs: number;
  occurredAt: string;
  dimensions: Record<string, unknown>;
}

/**
 * Counts runtime and connector calls on meters of token-svc. An event is known by its key, so
 * counting it again adds nothing.
 */
@Injectable()
export class UsageMetersService {
  private readonly log = new Logger(UsageMetersService.name);
  private readonly blockMs: number;
  private ensuring: Promise<void> | undefined;

  constructor(
    private readonly tokenSvc: TokenSvcClientService,
    config: ConfigService,
  ) {
    // Read at the start: a block of a wrong length would charge every run wrongly.
    this.blockMs = requirePosIntEnv('FLOW_COMPUTE_BLOCK_MS', config.get<string>('FLOW_COMPUTE_BLOCK_MS'), DEFAULT_BLOCK_MS, 1_000);
  }

  /** Every started block counts, and a run has at least one. */
  blocksOf(durationMs: number): number {
    return Math.max(1, Math.ceil(Math.max(0, durationMs) / this.blockMs));
  }

  async recordFlowCompute({ orgId, flowRunId, durationMs, occurredAt, dimensions }: FlowComputeRecord): Promise<{ blocks: number; event: MeterEventResponseDTO }> {
    const blocks = this.blocksOf(durationMs);
    const event = await this.record({ orgId, meterSlug: FLOW_COMPUTE_METER, quantity: String(blocks), occurredAt, billable: true, idempotencyKey: flowRunId, dimensions: { ...dimensions, flowRunId, durationMs } });
    return { blocks, event };
  }

  recordConnectorCall({ orgId, occurredAt, idempotencyKey, ...dimensions }: ConnectorCallRecord): Promise<MeterEventResponseDTO> {
    return this.record({ orgId, meterSlug: CONNECTOR_CALLS_METER, quantity: '1', occurredAt, billable: false, waivedReason: 'NOT_CHARGED', idempotencyKey, dimensions: { ...dimensions } });
  }

  /**
   * token-svc answers 404 for an unknown meter as well as for an unknown organization. So the
   * meters are made sure of and the event is sent once more: a second 404 is the organization.
   */
  private async record(event: PostAdminMeterEventDTO): Promise<MeterEventResponseDTO> {
    try {
      return await this.tokenSvc.recordMeterEventAdmin(event);
    } catch (err) {
      if (tokenSvcStatus(err) !== 404) throw err;
    }
    try {
      await this.ensure();
    } catch (err) {
      // Not the error itself: its status would be taken for the answer to the event.
      throw new ServiceUnavailableException(`the meters of token-svc cannot be set up: ${(err as Error).message}`);
    }
    return this.tokenSvc.recordMeterEventAdmin(event);
  }

  /** Creates the meters that are missing. One that is there stays as staff has set it. */
  ensure(): Promise<void> {
    this.ensuring ??= this.createMissing().finally(() => (this.ensuring = undefined));
    return this.ensuring;
  }

  private async createMissing(): Promise<void> {
    const { items } = await this.tokenSvc.adminGet<{ items: MeterDTO[] }>('/v1/admin/meters');
    for (const meter of METERS) {
      const found = items.find(({ slug }) => slug === meter.slug);
      if (!found) {
        // 409: another server was faster.
        await this.tokenSvc.adminPost('/v1/admin/meters', meter).catch((err: unknown) => {
          if (!isConflict(err)) throw err;
        });
      } else if (!found.isActive) {
        this.log.warn(`the meter ${meter.slug} of token-svc is switched off: what svc sends for it is refused`);
      } else if (found.aggregation !== meter.aggregation) {
        this.log.error(`the meter ${meter.slug} of token-svc adds up by ${found.aggregation}, svc needs ${meter.aggregation}`);
      }
    }
  }
}
