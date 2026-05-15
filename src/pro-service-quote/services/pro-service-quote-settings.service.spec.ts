import { ProServiceQuoteSettingsService } from './pro-service-quote-settings.service';

describe('resolveRateBand', () => {
  const svc = new ProServiceQuoteSettingsService(null as any, null as any, null as any);
  it('uses org override when present', () => {
    const result = svc.resolveRateBand(
      { rateLowPerHour: '10.00', rateHighPerHour: '20.00' } as any,
      { defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00' } as any,
    );
    expect(result).toEqual({ low: '10.00', high: '20.00' });
  });
  it('falls back to singleton default when org override is null', () => {
    const result = svc.resolveRateBand(null, {
      defaultRateLowPerHour: '5.00',
      defaultRateHighPerHour: '15.00',
    } as any);
    expect(result).toEqual({ low: '5.00', high: '15.00' });
  });
  it('returns nulls when neither configured', () => {
    expect(svc.resolveRateBand(null, { defaultRateLowPerHour: null, defaultRateHighPerHour: null } as any))
      .toEqual({ low: null, high: null });
  });
  it('partial org override falls back column-by-column', () => {
    const result = svc.resolveRateBand(
      { rateLowPerHour: '10.00', rateHighPerHour: null } as any,
      { defaultRateLowPerHour: '5.00', defaultRateHighPerHour: '15.00' } as any,
    );
    expect(result).toEqual({ low: '10.00', high: '15.00' });
  });
});
