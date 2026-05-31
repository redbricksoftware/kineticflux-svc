// svc/src/platform/health/services/healthRetentionPrune.cron.spec.ts
import type { Repository } from 'typeorm';
import type { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { HealthRetentionPruneCron } from './healthRetentionPrune.cron.js';

describe('HealthRetentionPruneCron', () => {
  it('deletes transitions older than 48h', async () => {
    const exec = jest.fn().mockResolvedValue({ affected: 7 });
    const repo = { createQueryBuilder: () => ({ delete: () => ({ where: () => ({ execute: exec }) }) }) } as unknown as Repository<PlatformHealthTransition>;
    const cron = new HealthRetentionPruneCron(repo);
    await cron.run();
    expect(exec).toHaveBeenCalled();
  });
});
