import { AssistUsageRecorder } from '../../src/assist/usage/assistUsageRecorder.service.js';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { UnsentUsage } from '../../src/token-svc/entities/unsent-usage.entity.js';
import type { TokenSvcClientService } from '../../src/token-svc/services/token-svc-client.service.js';
import type { TokenUseService } from '../../src/token-use/services/tokenUse.service.js';
import { UsageOutboxService } from '../../src/token-svc/services/usageOutbox.service.js';

/** For unit specs of the callers: the real outbox over a table of its own. `down` is a database that is away. */
export function outboxOver(tokenSvc: { recordUsageAdmin: unknown }, opts: { down?: boolean } = {}): { outbox: UsageOutboxService; kept: Array<Record<string, unknown>> } {
  const kept: Array<Record<string, unknown>> = [];
  const rows = {
    query: (sql: string, params: unknown[]) => {
      if (opts.down) return Promise.reject(new Error('no database'));
      if (sql.startsWith('INSERT')) kept.push(JSON.parse(params[4] as string) as Record<string, unknown>);
      return Promise.resolve([]);
    },
    delete: () => Promise.resolve(),
  };
  const redis = { set: () => Promise.resolve('OK') };
  return { outbox: new UsageOutboxService(rows as unknown as Repository<UnsentUsage>, tokenSvc as unknown as TokenSvcClientService, redis as unknown as Redis, { countOwnCall: () => Promise.resolve() } as unknown as TokenUseService), kept };
}

/** The real recorder over a token-svc that does not answer before `refuse` is called, and refuses then. */
export function recorderWithSlowTokenSvc(): { recorder: AssistUsageRecorder; kept: Array<Record<string, unknown>>; refuse: () => void } {
  let refuse!: () => void;
  const answer = new Promise((_, reject) => (refuse = () => reject(new Error('Unknown model'))));
  const { outbox, kept } = outboxOver({ recordUsageAdmin: () => answer });
  return { recorder: new AssistUsageRecorder(outbox), kept, refuse };
}
