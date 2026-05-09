import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Response } from 'express';
import type Redis from 'ioredis';
import { FlowRun } from '@kineticflux/shared-dto';
import type { RunEvent } from '@kineticflux/shared-dto';

export const IB_REDIS_CLIENT = 'IB_REDIS_CLIENT';

@Injectable()
export class RunEventsService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runs: Repository<FlowRun>,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async assertOwnership(orgId: string, flowRunId: string): Promise<void> {
    // Scope by org in the WHERE clause itself — both because that's the right
    // shape (no point fetching cross-org rows just to reject them) and because
    // the MissingOrgFilter guard requires an organizationId predicate on every
    // query against tenant-scoped tables. A miss collapses both "wrong org" and
    // "no such run" into the same 403, which is what the prior code returned.
    const run = await this.runs.findOne({
      where: { flowRunId, organizationId: orgId },
      select: { flowRunId: true },
    });
    if (!run) {
      throw new ForbiddenException('flow run not found in org');
    }
  }

  async pipeStream(flowRunId: string, lastEventId: string | undefined, res: Response): Promise<void> {
    // Per spec §4 (Option A migration step 2): all runs share one stream
    // key. SSE filters per-connection by `parsed.runId === flowRunId`.
    // Tradeoff: more entries scanned per connection vs simpler consumer
    // model + no pattern subscribe. Worst-case scan is bounded by the
    // shared stream's MAXLEN (default 100k entries).
    const streamKey = SHARED_RUN_EVENTS_STREAM_KEY;
    // Default cursor is '0' — start from the beginning of the shared stream
    // and let the runId filter drop other runs' entries. The MAXLEN bound on
    // the shared stream caps the worst-case scan; in steady state the
    // filter is cheap. With a Last-Event-ID, we resume from that cursor.
    let cursor = lastEventId ?? '0';
    const startedAt = Date.now();
    const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

    while (!res.writableEnded && Date.now() - startedAt < IDLE_TIMEOUT_MS) {
      // XREAD BLOCK <ms> COUNT <n> STREAMS <stream> <cursor>
      // ioredis's typed overloads don't model the BLOCK+COUNT variadic call.
      const xread = this.redis.xread.bind(this.redis) as (...args: (string | number)[]) => Promise<null | Array<[string, Array<[string, string[]]>]>>;
      const result = await xread('BLOCK', '30000', 'COUNT', '50', 'STREAMS', streamKey, cursor);

      if (!result) continue;

      const entries = result[0][1];
      for (const [id, fields] of entries) {
        cursor = id;
        const eventIdx = fields.indexOf('event');
        if (eventIdx === -1) continue;
        const payload = fields[eventIdx + 1];
        let parsed: RunEvent;
        try {
          parsed = JSON.parse(payload) as RunEvent;
        } catch {
          continue;
        }
        // Shared-stream filter: drop events for other runs.
        if (parsed.runId !== flowRunId) continue;
        res.write(`id: ${id}\nevent: ${parsed.type}\ndata: ${payload}\n\n`);
        if (parsed.type === 'run-finished') {
          res.end();
          return;
        }
      }
    }

    res.end();
  }
}

/**
 * Single shared Redis Stream key for run events. Mirrors the runner's
 * `RUN_EVENTS_STREAM_KEY` (Option A migration, spec §4). Exported so the
 * persistence consumer + e2e tests can reference the same constant.
 */
export const SHARED_RUN_EVENTS_STREAM_KEY = 'kf:run-events';
