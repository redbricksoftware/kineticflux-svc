import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OauthAuditService } from './oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';

describe('OauthAuditService', () => {
  let emitter: { emit: jest.Mock };
  let service: OauthAuditService;
  const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

  beforeEach(() => {
    emitter = { emit: jest.fn() };
    service = new OauthAuditService(emitter as unknown as KFEventEmitterV2);
  });

  afterEach(() => {
    process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  });

  it('emits a clean payload straight through to the event emitter', () => {
    const payload = { clientId: 'client_abc', organizationId: 'org-1', mcpServerId: 'srv-1', grantType: 'authorization_code' };
    service.record(OAUTH_EVENTS.TOKEN_ISSUED, payload);

    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith('oauth.token.issued', payload);
  });

  describe('payload hygiene — dev/test throws on a secret-looking key', () => {
    // NODE_ENV=test here → !isDeployedEnv() → throw.
    it.each([
      ['accessToken', { clientId: 'client_abc', accessToken: 'ey.leak' }],
      ['clientSecret', { clientId: 'client_abc', clientSecret: 's3cret' }],
      ['authorizationCode', { clientId: 'client_abc', authorizationCode: 'raw-code' }],
      ['ticket', { clientId: 'client_abc', ticket: 'raw-ticket' }],
    ])('throws when the payload carries a %s key', (_label, payload) => {
      expect(() => service.record(OAUTH_EVENTS.TOKEN_ISSUED, payload)).toThrow(/secret material/i);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('throws even when only one of several keys is disallowed', () => {
      expect(() => service.record(OAUTH_EVENTS.CONSENT_GRANTED, { userId: 'u1', clientId: 'c1', refreshToken: 'raw' })).toThrow(/refreshToken/);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('is case-insensitive (SECRET, Token, CODE, Ticket all trip the guard)', () => {
      expect(() => service.record(OAUTH_EVENTS.TOKEN_ISSUED, { mySECRET: 'x' })).toThrow();
      expect(() => service.record(OAUTH_EVENTS.TOKEN_ISSUED, { Token: 'x' })).toThrow();
      expect(() => service.record(OAUTH_EVENTS.TOKEN_ISSUED, { CODEValue: 'x' })).toThrow();
      expect(() => service.record(OAUTH_EVENTS.TOKEN_ISSUED, { Ticket: 'x' })).toThrow();
    });
  });

  describe('payload hygiene — production drops the offending keys, never throws', () => {
    it('emits the safe subset and omits the disallowed keys', () => {
      process.env.NODE_ENV = 'production';

      service.record(OAUTH_EVENTS.TOKEN_ISSUED, { clientId: 'client_abc', grantType: 'refresh_token', refreshToken: 'ey.leak', secretGoo: 'nope' });

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      const [event, emitted] = emitter.emit.mock.calls[0] as [string, Record<string, unknown>];
      expect(event).toBe('oauth.token.issued');
      expect(emitted).toEqual({ clientId: 'client_abc', grantType: 'refresh_token' });
      expect(emitted).not.toHaveProperty('refreshToken');
      expect(emitted).not.toHaveProperty('secretGoo');
    });

    it('does not throw in staging either', () => {
      process.env.NODE_ENV = 'staging';
      expect(() => service.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: 'c1', code: 'raw' })).not.toThrow();
      expect(emitter.emit).toHaveBeenCalledTimes(1);
    });
  });

  it('lets known GC summary keys through unmodified (they must not trip the guard)', () => {
    // Regression guard: the GC summary counts are named to dodge token/code/secret/ticket.
    service.record(OAUTH_EVENTS.GC_SWEPT, { expiredAuthorizations: 3, expiredPendingRequests: 1, expiredRefresh: 5, orphanedClients: 2 });
    expect(emitter.emit).toHaveBeenCalledTimes(1);
    expect(emitter.emit).toHaveBeenCalledWith('oauth.gc.swept', { expiredAuthorizations: 3, expiredPendingRequests: 1, expiredRefresh: 5, orphanedClients: 2 });
  });
});
