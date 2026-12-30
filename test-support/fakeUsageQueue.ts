import type { UsageRetryJobData } from '../src/runEvents/processors/usage-retry.processor.js';
import type { ConnectorCallRecord } from '../src/token-svc/usage/connectorCall.js';
import type { UsageRecord } from '../src/token-svc/usage/usageRecord.js';

/** The `usage-retry` queue for specs of the run-events consumer. `llm` and `connector` get the body of each job. */
export function fakeUsageQueue() {
  const llm = jest.fn<void, [UsageRecord]>();
  const connector = jest.fn<void, [ConnectorCallRecord]>();
  const addBulk = jest.fn((jobs: Array<{ name: string; data: UsageRetryJobData; opts: unknown }>) => {
    for (const { data } of jobs) {
      if (data.type === 'llm') llm(data.body);
      else connector(data.body);
    }
    return Promise.resolve([]);
  });
  return { addBulk, llm, connector };
}
