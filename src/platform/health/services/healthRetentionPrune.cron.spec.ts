// svc/src/platform/health/services/healthRetentionPrune.cron.spec.ts
import { HealthRetentionPruneCron } from './healthRetentionPrune.cron.js';

describe('HealthRetentionPruneCron', () => {
  it('deletes transitions older than 48h', async () => {
    const exec = jest.fn().mockResolvedValue({ affected: 7 });
    const repo = { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as any;
    const cron = new HealthRetentionPruneCron(repo);
    await cron.run();
    expect(exec).toHaveBeenCalled();
  });
});
