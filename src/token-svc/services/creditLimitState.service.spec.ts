import { Logger } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import type { Repository } from 'typeorm';
import type { CreditLimitState } from '../entities/creditLimitState.entity.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CreditLimitStateService } from './creditLimitState.service.js';
import type { TokenSvcClientService } from './token-svc-client.service.js';

/** What is stored, and that it outlives a restart, is tested with a database. */
describe('CreditLimitStateService', () => {
  const query = jest.fn();
  const findOneBy = jest.fn();
  const creditCheck = jest.fn();
  const service = new CreditLimitStateService({ query, findOneBy } as unknown as Repository<CreditLimitState>, { creditCheck } as unknown as TokenSvcClientService);

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['known to be off', { limited: false }, true],
    ['known to be on', { limited: true }, false],
    ['never learned', null, false],
  ])('%s', async (_what, row, off) => {
    findOneBy.mockResolvedValue(row);
    await expect(service.areOff('org')).resolves.toBe(off);
  });

  it('counts them as on when the state cannot be read', async () => {
    findOneBy.mockRejectedValue(new Error('db down'));
    await expect(service.areOff('org')).resolves.toBe(false);
  });

  it('never rejects when the state cannot be written or learned', async () => {
    query.mockRejectedValue(new Error('db down'));
    await expect(service.remember('org', true)).resolves.toBeUndefined();
    creditCheck.mockRejectedValue(new Error('token-svc down'));
    await expect(service.learn('org')).resolves.toBeUndefined();
  });

  it('learns from one question', async () => {
    creditCheck.mockResolvedValue({ configured: false });
    await service.learn('org');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('credit_limit_states'), ['org', false, expect.any(Date)]);
  });

  it.each(['token_svc.credit_metering.updated', 'token_svc.credit_policy.updated', 'token_svc.credit_grant.created', 'token_svc.org_plan.assigned', 'token_svc.enterprise_terms.updated'] as const)('learns at once after %s', async (event) => {
    creditCheck.mockResolvedValue({ configured: true });
    const app = await Test.createTestingModule({ imports: [EventEmitterModule.forRoot()], providers: [KFEventEmitterV2, { provide: CreditLimitStateService, useValue: service }] }).compile();
    await app.init();
    app.get(KFEventEmitterV2).emit(event, { orgId: 'org' });
    await new Promise(setImmediate);
    await app.close();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('credit_limit_states'), ['org', true, expect.any(Date)]);
  });
});
