describe('WEBHOOK_DELIVERY_RETENTION_DAYS (svc-1001-04)', () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
    jest.resetModules();
  });
  const load = async (value: string | undefined, dedup?: string) => {
    if (value === undefined) delete process.env.WEBHOOK_DELIVERY_RETENTION_DAYS;
    else process.env.WEBHOOK_DELIVERY_RETENTION_DAYS = value;
    if (dedup) process.env.WEBHOOK_DEDUP_WINDOW_MS = dedup;
    jest.resetModules();
    return import('./webhookDeliveryPrune.service.js');
  };

  it.each([
    [undefined, 90],
    ['7', 7],
    ['730', 730],
  ])('%s gives %i days', async (value, days) => {
    expect((await load(value)).WEBHOOK_DELIVERY_RETENTION_DAYS).toBe(days);
  });

  it.each(['', ' ', '0', '-1', '6', '731', '30.5', '90 days', 'NaN'])('does not start with "%s"', async (value) => {
    await expect(load(value)).rejects.toThrow(/WEBHOOK_DELIVERY_RETENTION_DAYS/);
  });

  it('never deletes a row that still keeps an event from starting a second run', async () => {
    const { WebhookDeliveryPruneService } = await load('7', String(30 * 86_400_000));
    const query = jest.fn().mockResolvedValue([[], 0]);
    await new WebhookDeliveryPruneService({ query } as never, {} as never).prune();
    const [, [cutoff]] = query.mock.calls[0] as [string, [Date]];
    expect(Date.now() - cutoff.getTime()).toBeGreaterThanOrEqual(30 * 86_400_000);
  });
});
