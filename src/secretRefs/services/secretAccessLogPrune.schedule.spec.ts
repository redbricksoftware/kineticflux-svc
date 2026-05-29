import { SecretAccessLogPruneSchedule } from './secretAccessLogPrune.schedule.js';

describe('SecretAccessLogPruneSchedule', () => {
  it('calls service.pruneOlderThan with the configured retention days', async () => {
    const svc = { pruneOlderThan: jest.fn().mockResolvedValue(7) };
    const schedule = new SecretAccessLogPruneSchedule(svc as any, 365);
    await schedule.prune();
    expect(svc.pruneOlderThan).toHaveBeenCalledWith(365);
  });

  it('honors a different retention env value', async () => {
    const svc = { pruneOlderThan: jest.fn().mockResolvedValue(0) };
    const schedule = new SecretAccessLogPruneSchedule(svc as any, 30);
    await schedule.prune();
    expect(svc.pruneOlderThan).toHaveBeenCalledWith(30);
  });
});
