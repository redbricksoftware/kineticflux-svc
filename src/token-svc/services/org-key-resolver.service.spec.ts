import { BadGatewayException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TokenSvcClientService } from './token-svc-client.service';
import { OrgKeyResolverService } from './org-key-resolver.service';

describe('OrgKeyResolverService', () => {
  const config = {
    get: (k: string) => (k === 'TOKEN_SVC_USE_PER_ORG_KEYS' ? 'false' : undefined),
  } as unknown as ConfigService;

  let client: jest.Mocked<TokenSvcClientService>;
  let resolver: OrgKeyResolverService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-05-09T00:00:00Z') });
    client = { adminGet: jest.fn() } as unknown as jest.Mocked<TokenSvcClientService>;
    resolver = new OrgKeyResolverService(config, client);
  });
  afterEach(() => jest.useRealTimers());

  describe('resolveOutboundAuth', () => {
    it('returns mode=admin in v1 (perOrgKeys=false)', async () => {
      const auth = await resolver.resolveOutboundAuth('org-a');
      expect(auth).toEqual({ mode: 'admin' });
      expect(client.adminGet).not.toHaveBeenCalled();
    });
  });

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
