import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { PlatformSearchService } from './platformSearch.service.js';

describe('PlatformSearchService', () => {
  let svc: PlatformSearchService;
  let queryFn: jest.Mock;

  beforeEach(async () => {
    queryFn = jest.fn().mockResolvedValue([]);
    const ds = { query: queryFn };
    const mod = await Test.createTestingModule({
      providers: [PlatformSearchService, { provide: getDataSourceToken('read'), useValue: ds }],
    }).compile();
    svc = mod.get(PlatformSearchService);
  });

  it('classifies a 36-char UUID as uuid-exact', async () => {
    queryFn.mockResolvedValueOnce([{ type: 'org', id: '00000000-0000-0000-0000-000000000001', label: 'Acme Corp' }]);
    const out = await svc.search('00000000-0000-0000-0000-000000000001');
    expect(out.interpretedAs).toBe('uuid-exact');
  });

  it('classifies a string with @ as email', async () => {
    queryFn.mockResolvedValueOnce([{ type: 'user', id: 'u1', label: 'joe@acme.com' }]);
    const out = await svc.search('joe@acme.com');
    expect(out.interpretedAs).toBe('email');
  });

  it('classifies an uppercase code as external-org-id', async () => {
    queryFn.mockResolvedValueOnce([{ type: 'org', id: 'o1', label: 'Acme Corp', externalOrgId: 'ACME-001' }]);
    const out = await svc.search('ACME-001');
    expect(out.interpretedAs).toBe('external-org-id');
  });

  it('falls back to free-text for arbitrary strings', async () => {
    const out = await svc.search('acme');
    expect(out.interpretedAs).toBe('free-text');
  });

  it('free-text fallback runs trigram-style query', async () => {
    queryFn.mockResolvedValueOnce([{ type: 'org', id: 'o1', label: 'Acme Corp', score: 0.6, externalOrgId: null }]);
    const out = await svc.search('acme');
    expect(queryFn).toHaveBeenCalled();
    expect(out.items).toHaveLength(1);
  });

  // The paths of web's route table (web/src/app/routes.tsx). There is no /platform/organizations.
  it('links to pages that web has (web-052-03)', async () => {
    const linksIn = (call: number) => [...(queryFn.mock.calls[call] as [string])[0].matchAll(/^ *'(\/[^ ]*'.*?)(?:,| AS url,)$/gm)].map((m) => m[1]);
    await svc.search('00000000-0000-0000-0000-000000000001');
    expect(linksIn(0)).toEqual([`/platform/flows/' || "organizationId" || '/' || "flowId"`, `/platform/runs/' || "flowRunId"`, `/admin/organizations/' || "organizationId"`, `/admin/users/' || "userId"`]);
    await svc.search('acme');
    expect(new Set(linksIn(1))).toEqual(new Set([`/admin/organizations/' || "organizationId"`, `/admin/users/' || "userId"`, `/platform/flows/' || "organizationId" || '/' || "flowId"`]));
    queryFn.mockResolvedValueOnce([{ organizationId: 'o1', name: 'Acme', externalOrgId: 'ACME-001' }]);
    expect((await svc.search('ACME-001')).items[0].url).toBe('/admin/organizations/o1');
  });

  // SVC-TEST-006 / XC-dos-limits-F6: the limit-normalization guard (NaN/non-finite
  // -> DEFAULT_LIMIT, floor, clamp to [1, MAX_LIMIT]) is a DoS control on the
  // freeText() SQL LIMIT bind. 'acme' is lowercase so it skips UUID/email/
  // external-org-id classification and goes straight to freeText's single
  // `[q, limit]`-bound query call.
  describe('limit clamp (XC-dos-limits-F6)', () => {
    function boundLimit(): number {
      expect(queryFn).toHaveBeenCalledTimes(1);
      const [, params] = queryFn.mock.calls[0] as [string, [string, number]];
      return params[1];
    }

    it('undefined limitArg uses DEFAULT_LIMIT', async () => {
      await svc.search('acme', undefined);
      expect(boundLimit()).toBe(PlatformSearchService.DEFAULT_LIMIT);
    });

    it('NaN limitArg uses DEFAULT_LIMIT', async () => {
      await svc.search('acme', NaN);
      expect(boundLimit()).toBe(PlatformSearchService.DEFAULT_LIMIT);
    });

    it('a huge limitArg clamps to MAX_LIMIT', async () => {
      await svc.search('acme', 5000);
      expect(boundLimit()).toBe(PlatformSearchService.MAX_LIMIT);
    });

    it('a negative limitArg clamps to 1', async () => {
      await svc.search('acme', -3);
      expect(boundLimit()).toBe(1);
    });

    it('a fractional limitArg floors', async () => {
      await svc.search('acme', 3.9);
      expect(boundLimit()).toBe(3);
    });
  });

  // SVC-TEST-006: the externalOrgIdExact() zero-hit branch was previously only
  // exercised with a mocked hit; assert the documented fall-through to free-text.
  describe('externalOrgIdExact zero-hit fallthrough', () => {
    it('falls through to free-text when externalOrgIdExact returns no rows', async () => {
      queryFn.mockResolvedValueOnce([]); // externalOrgIdExact: no matching org
      queryFn.mockResolvedValueOnce([{ type: 'org', id: 'o1', label: 'Acme (ACME-001)', score: 0.4, externalOrgId: 'ACME-001' }]); // freeText hit

      const out = await svc.search('ACME-001');

      expect(out.interpretedAs).toBe('free-text');
      expect(queryFn).toHaveBeenCalledTimes(2);
    });
  });
});
