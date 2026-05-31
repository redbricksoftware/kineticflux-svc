import type { OrgProServiceConfig, ProServiceQuoteSettings, ComponentIntegrationMinutes } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service.js';

const orgConfig = (init: Partial<OrgProServiceConfig>): OrgProServiceConfig => init as OrgProServiceConfig;
const settings = (init: Partial<ProServiceQuoteSettings>): ProServiceQuoteSettings => init as ProServiceQuoteSettings;

describe('resolveRateBand', () => {
  const svc = new ProServiceQuoteSettingsService(null as unknown as Repository<ProServiceQuoteSettings>, null as unknown as Repository<OrgProServiceConfig>, null as unknown as Repository<ComponentIntegrationMinutes>);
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
