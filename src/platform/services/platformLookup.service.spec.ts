import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { PlatformLookupService } from './platformLookup.service.js';

describe('PlatformLookupService', () => {
  let svc: PlatformLookupService;
  let queryFn: jest.Mock<Promise<unknown>, [string, unknown[]]>;

  beforeEach(async () => {
    queryFn = jest.fn<Promise<unknown>, [string, unknown[]]>().mockResolvedValue([]);
    const ds = { query: queryFn };
    const mod = await Test.createTestingModule({
      providers: [PlatformLookupService, { provide: getDataSourceToken('read'), useValue: ds }],
    }).compile();
    svc = mod.get(PlatformLookupService);
  });

  describe('lookupUsers', () => {
    it('returns empty without querying when q is shorter than the minimum', async () => {
      const out = await svc.lookupUsers('a');
      expect(out.items).toEqual([]);
      expect(queryFn).not.toHaveBeenCalled();
    });

    it('returns empty without querying when q is whitespace', async () => {
      const out = await svc.lookupUsers('   ');
      expect(out.items).toEqual([]);
      expect(queryFn).not.toHaveBeenCalled();
    });

    it('passes a LIKE prefix pattern to the read replica and maps the rows', async () => {
      queryFn.mockResolvedValueOnce([
        {
          userId: '00000000-0000-0000-0000-000000000001',
          emailOrUserName: 'alice@acme.test',
          name: 'Alice',
          primaryOrgId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          primaryOrgName: 'Acme',
          orgMembershipCount: 2,
        },
      ]);

      const out = await svc.lookupUsers('al', 5);

      expect(queryFn).toHaveBeenCalledTimes(1);
      const [, params] = queryFn.mock.calls[0];
      expect(params[0]).toBe('al%');
      expect(params[1]).toBe(5);
      expect(out.items).toEqual([
        {
          userId: '00000000-0000-0000-0000-000000000001',
          emailOrUserName: 'alice@acme.test',
          name: 'Alice',
          primaryOrgId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          primaryOrgName: 'Acme',
          orgMembershipCount: 2,
        },
      ]);
    });

    it('falls back to emailOrUserName when display name is missing', async () => {
      queryFn.mockResolvedValueOnce([
        {
          userId: 'u',
          emailOrUserName: 'bob@acme.test',
          name: null,
          primaryOrgId: null,
          primaryOrgName: null,
          orgMembershipCount: 0,
        },
      ]);

      const out = await svc.lookupUsers('bob');

      expect(out.items[0].name).toBe('bob@acme.test');
      expect(out.items[0].primaryOrgId).toBeNull();
      expect(out.items[0].orgMembershipCount).toBe(0);
    });

    it('escapes wildcard characters in the search input', async () => {
      queryFn.mockResolvedValueOnce([]);
      await svc.lookupUsers('foo%_bar');
      const [, params] = queryFn.mock.calls[0];
      expect(params[0]).toBe('foo\\%\\_bar%');
    });

    it('clamps an out-of-range limit to the safe upper bound', async () => {
      queryFn.mockResolvedValueOnce([]);
      await svc.lookupUsers('alpha', 999);
      const [, params] = queryFn.mock.calls[0];
      expect(params[1]).toBe(25);
    });
  });

  describe('lookupOrganizations', () => {
    it('returns empty without querying when q is shorter than the minimum', async () => {
      const out = await svc.lookupOrganizations('');
      expect(out.items).toEqual([]);
      expect(queryFn).not.toHaveBeenCalled();
    });

    it('uses a substring LIKE so an org name fragment matches anywhere', async () => {
      queryFn.mockResolvedValueOnce([{ organizationId: 'o1', name: 'Acme Corp', externalOrgId: 'ACME-001' }]);

      const out = await svc.lookupOrganizations('cme');

      const [, params] = queryFn.mock.calls[0];
      expect(params[0]).toBe('%cme%');
      expect(out.items).toEqual([{ organizationId: 'o1', name: 'Acme Corp', externalOrgId: 'ACME-001' }]);
    });

    it('maps a null externalOrgId through unchanged', async () => {
      queryFn.mockResolvedValueOnce([{ organizationId: 'o1', name: 'Acme', externalOrgId: null }]);
      const out = await svc.lookupOrganizations('acme');
      expect(out.items[0].externalOrgId).toBeNull();
    });
  });

  describe('lookupUserMemberships', () => {
    it('queries memberships scoped to the userId and returns mapped rows', async () => {
      queryFn.mockResolvedValueOnce([
        { organizationId: 'o1', name: 'Acme', externalOrgId: 'ACME-001' },
        { organizationId: 'o2', name: 'Beta', externalOrgId: null },
      ]);

      const out = await svc.lookupUserMemberships('00000000-0000-0000-0000-000000000001');

      const [, params] = queryFn.mock.calls[0];
      expect(params[0]).toBe('00000000-0000-0000-0000-000000000001');
      expect(out.items).toHaveLength(2);
      expect(out.items[1].externalOrgId).toBeNull();
    });

    it('returns an empty list when the user has no active memberships', async () => {
      queryFn.mockResolvedValueOnce([]);
      const out = await svc.lookupUserMemberships('u');
      expect(out.items).toEqual([]);
    });
  });
});
