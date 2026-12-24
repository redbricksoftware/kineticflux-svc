import type { OrgProServiceConfig, ProServiceQuoteSettings } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';

const orgConfig = (init: Partial<OrgProServiceConfig>): OrgProServiceConfig => init as OrgProServiceConfig;
const settings = (init: Partial<ProServiceQuoteSettings>): ProServiceQuoteSettings => init as ProServiceQuoteSettings;

describe('resolveRateBand', () => {
  // svc-29-F2: service now takes 6 repo args (3 writer + 3 reader).
  // resolveRateBand is pure (no repo I/O) so null repos are fine for this suite.
  const nullRepo = null as unknown as Repository<never>;
  const svc = new ProServiceQuoteSettingsService(nullRepo, nullRepo, nullRepo, nullRepo, nullRepo, nullRepo);
  it('uses org override when present', () => {
    const result = svc.resolveRateBand(orgConfig({ rateLowPerHour: '10.00', rateHighPerHour: '20.00' }), settings({ defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00' }));
    expect(result).toEqual({ low: '10.00', high: '20.00' });
  });
  it('falls back to singleton default when org override is null', () => {
    const result = svc.resolveRateBand(null, settings({ defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00' }));
    expect(result).toEqual({ low: '5.00', high: '15.00' });
  });
  it('returns nulls when neither configured', () => {
    expect(svc.resolveRateBand(null, settings({ defaultRateLowPerHour: null, defaultRateHighPerHour: null }))).toEqual({ low: null, high: null });
  });
  it('partial org override falls back column-by-column', () => {
    const result = svc.resolveRateBand(orgConfig({ rateLowPerHour: '10.00', rateHighPerHour: null }), settings({ defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00' }));
    expect(result).toEqual({ low: '10.00', high: '15.00' });
  });
});

it('null clears a setting, the secret too; one that is not sent stays (shared-dto-011-03)', async () => {
  const row = settings({ defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00', webhookUrl: 'https://hook.invalid/', webhookSecretEncrypted: 'sealed' });
  const repo = { findOne: () => Promise.resolve(row), save: (saved: unknown) => Promise.resolve(saved) } as unknown as Repository<never>;
  const svc = new ProServiceQuoteSettingsService(repo, repo, repo, repo, repo, repo);
  expect(await svc.updateSingleton('admin', { webhookUrl: null, webhookSecret: null, defaultRateLowPerHour: null })).toMatchObject({ webhookUrl: null, webhookSecretEncrypted: null, defaultRateLowPerHour: null, defaultRateHighPerHour: '15.00' });
});
