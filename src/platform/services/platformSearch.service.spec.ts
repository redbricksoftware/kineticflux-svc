import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { PlatformSearchService } from './platformSearch.service';

describe('PlatformSearchService', () => {
  let svc: PlatformSearchService;
  let queryFn: jest.Mock;

  beforeEach(async () => {
    queryFn = jest.fn().mockResolvedValue([]);
    const ds = { query: queryFn };
    const mod = await Test.createTestingModule({
      providers: [
        PlatformSearchService,
        { provide: getDataSourceToken('read'), useValue: ds },
      ],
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
    queryFn.mockResolvedValueOnce([
      { type: 'org', id: 'o1', label: 'Acme Corp', score: 0.6, externalOrgId: null },
    ]);
    const out = await svc.search('acme');
    expect(queryFn).toHaveBeenCalled();
    expect(out.results).toHaveLength(1);
  });
});
