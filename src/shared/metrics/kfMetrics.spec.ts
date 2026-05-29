import { KFMetrics } from './kfMetrics.js';

describe('KFMetrics', () => {
  it('exports all svc-side metric instruments', () => {
    expect(KFMetrics.runEnqueued).toBeDefined();
    expect(KFMetrics.runTerminal).toBeDefined();
    expect(KFMetrics.queueDepth).toBeDefined();
    expect(KFMetrics.webhookDelivery).toBeDefined();
    expect(KFMetrics.sseConnections).toBeDefined();
  });
});
