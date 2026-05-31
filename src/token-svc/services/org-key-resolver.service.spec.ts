import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { TokenSvcClientService } from './token-svc-client.service.js';
import { OrgKeyResolverService } from './org-key-resolver.service.js';

describe('OrgKeyResolverService', () => {
  let client: { adminGet: jest.Mock };
  let resolver: OrgKeyResolverService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-05-09T00:00:00Z') });
    client = { adminGet: jest.fn() };
    resolver = new OrgKeyResolverService(client as unknown as TokenSvcClientService);
  });
  afterEach(() => jest.useRealTimers());

  describe('verifyOrgKnown', () => {
    it('calls upstream once on first verify', async () => {
      client.adminGet.mockResolvedValue({ id: 'org-a' });
      await expect(resolver.verifyOrgKnown('org-a')).resolves.toBe(true);
      expect(client.adminGet).toHaveBeenCalledWith('/v1/admin/organizations/org-a');
    });

    it('caches a hit for the TTL window', async () => {
      client.adminGet.mockResolvedValue({ id: 'org-a' });
      await resolver.verifyOrgKnown('org-a');
      jest.advanceTimersByTime(60_000);
      await resolver.verifyOrgKnown('org-a');
      expect(client.adminGet).toHaveBeenCalledTimes(1);
    });

    it('refetches after the TTL window', async () => {
      client.adminGet.mockResolvedValue({ id: 'org-a' });
      await resolver.verifyOrgKnown('org-a');
      jest.advanceTimersByTime(5 * 60_000 + 1);
      await resolver.verifyOrgKnown('org-a');
      expect(client.adminGet).toHaveBeenCalledTimes(2);
    });

    it('returns false when upstream throws NotFound', async () => {
      client.adminGet.mockRejectedValue(new NotFoundException());
      await expect(resolver.verifyOrgKnown('ghost')).resolves.toBe(false);
    });

    it('rethrows non-404 errors', async () => {
      client.adminGet.mockRejectedValue(new BadGatewayException());
      await expect(resolver.verifyOrgKnown('org-a')).rejects.toBeInstanceOf(BadGatewayException);
    });
  });
});
