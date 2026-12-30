import { isPermanentTokenSvcError } from '../tokenSvcErrorClass.js';
import { isUsagePayer, payerOfRow, toAdminUsageBody, type UsagePayer, type UsageRecord } from './usageRecord.js';

const record = (payer: UsagePayer, more: Partial<UsageRecord> = {}): UsageRecord => ({
  orgId: 'org',
  name: 'step',
  occurredAt: '2026-12-30T10:00:00.000Z',
  llm: 'gemini',
  model: 'gemini-3.8-flash',
  inputTokens: '10',
  outputTokens: '2',
  idempotencyKey: 'key',
  metadata: { flowRunId: 'run' },
  payer,
  ...more,
});

describe('toAdminUsageBody', () => {
  // By source, so that a new one does not compile before it is decided and tested.
  const EXPECTED: { [S in UsagePayer['source']]: [Extract<UsagePayer, { source: S }>, { billable: boolean; waivedReason?: string }] } = {
    BYO: [{ source: 'BYO' }, { billable: false, waivedReason: 'BYO' }],
    PLATFORM_COST_CENTER: [{ source: 'PLATFORM_COST_CENTER' }, { billable: false, waivedReason: 'PLATFORM_COST_CENTER' }],
    ASSISTANT: [{ source: 'ASSISTANT' }, { billable: false, waivedReason: 'ASSISTANT' }],
    UNKNOWN: [{ source: 'UNKNOWN' }, { billable: false, waivedReason: 'UNKNOWN_SOURCE' }],
    PLATFORM: [{ source: 'PLATFORM' }, { billable: true }],
    KF_TIER: [{ source: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' }, { billable: true }],
  };

  it.each(Object.values(EXPECTED))('%j', (payer, charge) => {
    const { source, ...tier } = payer;
    expect(toAdminUsageBody(record(payer))).toEqual({
      orgId: 'org',
      name: 'step',
      occurredAt: '2026-12-30T10:00:00.000Z',
      llm: 'google',
      model: 'gemini-3.8-flash',
      inputTokens: '10',
      outputTokens: '2',
      idempotencyKey: 'key',
      ...charge,
      metadata: { flowRunId: 'run', providerSource: source, ...tier },
    });
  });

  it('names the tier of a call on the own key, which stays free', () => {
    expect(toAdminUsageBody(record({ source: 'BYO', tierKey: 'FOCUS', tierVersion: '1.0' }))).toMatchObject({ billable: false, metadata: { providerSource: 'BYO', tierKey: 'FOCUS', tierVersion: '1.0' } });
  });

  it('does not let the metadata of a caller change the source', () => {
    expect(toAdminUsageBody(record({ source: 'BYO' }, { metadata: { providerSource: 'PLATFORM' } })).metadata).toEqual({ providerSource: 'BYO' });
  });

  it.each([undefined, null, {}, { source: 'OTHER' }, { source: 'toString' }, { source: 'KF_TIER' }, { source: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '' }])('refuses a stored record with the payer %j, for good', (payer) => {
    let refused: unknown;
    try {
      toAdminUsageBody(record(payer as UsagePayer));
    } catch (err) {
      refused = err;
    }
    expect(isPermanentTokenSvcError(refused)).toBe(true);
    expect(isUsagePayer(payer)).toBe(false);
  });
});

describe('payerOfRow', () => {
  const row = (providerSource: string | null, tierKey: string | null = null, tierVersion: string | null = null) => payerOfRow({ providerSource, tierKey, tierVersion });

  it('takes over what the row says', () => {
    expect(row('BYO')).toEqual({ source: 'BYO' });
    expect(row('BYO', 'FOCUS', '1.0')).toEqual({ source: 'BYO', tierKey: 'FOCUS', tierVersion: '1.0' });
    expect(row('KF_TIER', 'FOCUS', '1.0')).toEqual({ source: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
  });

  it.each([[null], ['KF_TIER'], ['PLATFORM'], ['']])('charges nobody for a row with the source %j alone', (source) => {
    expect(row(source)).toEqual({ source: 'UNKNOWN' });
  });
});
