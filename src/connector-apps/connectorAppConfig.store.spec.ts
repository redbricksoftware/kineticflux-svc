import { setConnectorAppSnapshot, getConnectorAppRecord, resolveConnectorAppEnv } from './connectorAppConfig.store.js';

describe('connectorAppConfig.store', () => {
  afterEach(() => setConnectorAppSnapshot(new Map()));

  it('resolves clientId/clientSecret/redirectUri from an enabled record', () => {
    setConnectorAppSnapshot(new Map([['zendesk', { vendor: 'zendesk', enabled: true, clientId: 'cid', clientSecret: 'cs', redirectUri: 'http://cb' }]]));
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_CLIENT_ID')).toEqual({ kind: 'value', value: 'cid' });
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_CLIENT_SECRET')).toEqual({ kind: 'value', value: 'cs' });
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_REDIRECT_URI')).toEqual({ kind: 'value', value: 'http://cb' });
  });

  it('returns miss for unknown vendor, unmapped prefix, and non-OAuth names', () => {
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_CLIENT_ID')).toEqual({ kind: 'miss' });
    expect(resolveConnectorAppEnv('POWER_BI_OAUTH_CLIENT_ID')).toEqual({ kind: 'miss' }); // not in the prefix map
    expect(resolveConnectorAppEnv('JWT_ACCESS_SECRET')).toEqual({ kind: 'miss' });
  });

  it('returns miss for state-secret names even when a record exists (state secrets are OURS, never store-served)', () => {
    setConnectorAppSnapshot(new Map([['zendesk', { vendor: 'zendesk', enabled: true, clientId: 'cid' }]]));
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_STATE_SECRET')).toEqual({ kind: 'miss' });
  });

  it('returns disabled (NOT miss) for a disabled record — env fallback must be skipped', () => {
    setConnectorAppSnapshot(new Map([['monday', { vendor: 'monday', enabled: false, clientId: 'cid' }]]));
    expect(resolveConnectorAppEnv('MONDAY_OAUTH_CLIENT_ID')).toEqual({ kind: 'disabled' });
  });

  it('returns miss when the record exists but lacks the field (partial rows fall back to env)', () => {
    setConnectorAppSnapshot(new Map([['zendesk', { vendor: 'zendesk', enabled: true, clientId: 'cid' }]]));
    expect(resolveConnectorAppEnv('ZENDESK_OAUTH_REDIRECT_URI')).toEqual({ kind: 'miss' });
  });

  it('exposes the published record by vendor and replaces the whole snapshot on each publish', () => {
    setConnectorAppSnapshot(new Map([['zendesk', { vendor: 'zendesk', enabled: true, clientId: 'cid' }]]));
    expect(getConnectorAppRecord('zendesk')).toEqual({ vendor: 'zendesk', enabled: true, clientId: 'cid' });
    expect(getConnectorAppRecord('monday')).toBeUndefined();

    // A publish is a full replace, not a merge — a vendor whose row was deleted
    // must disappear from the store rather than linger as a stale record.
    setConnectorAppSnapshot(new Map([['monday', { vendor: 'monday', enabled: true, clientId: 'mid' }]]));
    expect(getConnectorAppRecord('zendesk')).toBeUndefined();
    expect(getConnectorAppRecord('monday')).toEqual({ vendor: 'monday', enabled: true, clientId: 'mid' });
  });
});
