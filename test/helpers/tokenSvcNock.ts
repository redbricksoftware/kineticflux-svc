import nock, { Scope } from 'nock';

const BASE = process.env.TOKEN_SVC_BASE_URL ?? 'http://token-svc.test';
const ADMIN_KEY = process.env.TOKEN_SVC_ADMIN_KEY ?? 'admin-test-key';

export function tokenSvcAdminNock(): Scope {
  return nock(BASE).matchHeader('x-admin-key', ADMIN_KEY);
}

export function tokenSvcOrgNock(orgKey: string): Scope {
  return nock(BASE).matchHeader('authorization', `Bearer ${orgKey}`);
}

/** Convenience: silence net-connect for the test process; call in beforeAll. */
export function disableUpstreamNet(): void {
  nock.disableNetConnect();
  nock.enableNetConnect((host) => host.includes('127.0.0.1') || host.includes('localhost'));
}
