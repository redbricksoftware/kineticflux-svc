import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import { BudgetGate } from '../budget/services/budgetGate.service.js';
import type { CreditLimitStateService } from './services/creditLimitState.service.js';
import type { TokenUseService } from '../token-use/services/tokenUse.service.js';
import type { UnsentUsage } from './entities/unsent-usage.entity.js';
import { TokenSvcClientService } from './services/token-svc-client.service.js';
import { UsageOutboxService } from './services/usageOutbox.service.js';
import type { UsageRecord } from './usage/usageRecord.js';

/** Every use of it is a failure of the test. */
const untouched = <T extends object>(what: string): T =>
  new Proxy({} as T, {
    get: (_, name) => {
      if (name === 'then') return undefined;
      throw new Error(`${what}.${String(name)} was used`);
    },
  });

const clientWith = (env: Record<string, string>): TokenSvcClientService => new TokenSvcClientService({ get: (name: string) => env[name] } as unknown as ConfigService);

describe('an installation without token-svc (TOKEN_SVC_ENABLED=false)', () => {
  const before = process.env.TOKEN_SVC_ENABLED;
  beforeEach(() => void (process.env.TOKEN_SVC_ENABLED = 'false'));
  afterEach(() => {
    if (before === undefined) delete process.env.TOKEN_SVC_ENABLED;
    else process.env.TOKEN_SVC_ENABLED = before;
  });

  it('starts without an address and a key, which are needed otherwise', () => {
    expect(() => clientWith({})).not.toThrow();
    process.env.TOKEN_SVC_ENABLED = 'true';
    expect(() => clientWith({})).toThrow(/TOKEN_SVC_BASE_URL is required.*TOKEN_SVC_ENABLED=false/);
  });

  it('answers 404 with a code of its own where billing is asked for, without a call', async () => {
    const client = clientWith({ TOKEN_SVC_BASE_URL: 'http://127.0.0.1:1', TOKEN_SVC_ADMIN_KEY: 'k' });
    await expect((async () => client.adminGet('/v1/admin/plans'))()).rejects.toMatchObject({ status: 404, response: { code: 'BILLING_NOT_CONFIGURED' } });
    expect(() => client.assertEnabled()).toThrow(NotFoundException);
  });

  it('counts tokens, and keeps, sends and repeats nothing', async () => {
    const countOwnCall = jest.fn().mockResolvedValue(undefined);
    const outbox = new UsageOutboxService(untouched<Repository<UnsentUsage>>('the table of unsent usage'), untouched<TokenSvcClientService>('token-svc'), untouched<Redis>('Redis'), { countOwnCall } as unknown as TokenUseService);
    const usage = { organizationId: 'org-1' } as unknown as UsageRecord;
    await expect((await outbox.send(usage)).settled).resolves.toEqual({ outcome: 'posted', creditHoldStatus: null });
    expect(countOwnCall).toHaveBeenCalledWith(usage);
    await expect(outbox.sweep()).resolves.toBeUndefined();
  });

  it('refuses no run, and reserves nothing', async () => {
    const gate = new BudgetGate(untouched<TokenSvcClientService>('token-svc'), untouched<CreditLimitStateService>('the credit limits'));
    await expect(gate.creditVerdict('org-1', 'deny')).resolves.toBeNull();
    await expect(gate.assertCreditsAvailable('org-1', 'deny')).resolves.toBeUndefined();
    await expect(gate.reserveCredits('org-1', '5', 'deny')).resolves.toEqual({ reservationId: null });
    await expect(gate.reserveCreditsForPlatformCost('org-1', '5', 'deny')).resolves.toEqual({ reservationId: null });
  });
});
