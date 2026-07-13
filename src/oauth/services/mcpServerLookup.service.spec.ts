import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerLookupService } from './mcpServerLookup.service.js';

const ORG_ID = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
const SLUG = 'hr-tools';

describe('McpServerLookupService', () => {
  let service: McpServerLookupService;
  const mcpServerRead = { findOne: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [McpServerLookupService, { provide: getRepositoryToken(McpServer, 'read'), useValue: mcpServerRead }],
    }).compile();
    service = module.get(McpServerLookupService);
  });

  describe('findEnabled', () => {
    it('queries the read repo with the exact where-clause including isEnabled: true', async () => {
      const fakeServer = { mcpServerId: 'srv-1', organizationId: ORG_ID, slug: SLUG, isEnabled: true } as McpServer;
      mcpServerRead.findOne.mockResolvedValue(fakeServer);

      const result = await service.findEnabled(ORG_ID, SLUG);

      expect(mcpServerRead.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, slug: SLUG, isEnabled: true } });
      expect(result).toBe(fakeServer);
    });

    it('returns null when the repo finds nothing', async () => {
      mcpServerRead.findOne.mockResolvedValue(null);
      expect(await service.findEnabled(ORG_ID, SLUG)).toBeNull();
    });
  });

  describe('findByIdInOrg', () => {
    it('queries the read repo by id AND organizationId (org-scoped so the org-filter guard is satisfied)', async () => {
      const fakeServer = { mcpServerId: 'srv-1', organizationId: ORG_ID, slug: SLUG, isEnabled: true } as McpServer;
      mcpServerRead.findOne.mockResolvedValue(fakeServer);

      const result = await service.findByIdInOrg('srv-1', ORG_ID);

      expect(mcpServerRead.findOne).toHaveBeenCalledWith({ where: { mcpServerId: 'srv-1', organizationId: ORG_ID } });
      expect(result).toBe(fakeServer);
    });

    it('returns null when the repo finds nothing', async () => {
      mcpServerRead.findOne.mockResolvedValue(null);
      expect(await service.findByIdInOrg('srv-missing', ORG_ID)).toBeNull();
    });
  });

  describe('resolveResource', () => {
    it('parses a canonical URL and delegates to findEnabled', async () => {
      const fakeServer = { mcpServerId: 'srv-1', organizationId: ORG_ID, slug: SLUG, isEnabled: true } as McpServer;
      mcpServerRead.findOne.mockResolvedValue(fakeServer);

      const result = await service.resolveResource(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}`);

      expect(mcpServerRead.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, slug: SLUG, isEnabled: true } });
      expect(result).toBe(fakeServer);
    });

    it('returns null on an unparsable URL without touching the repo', async () => {
      const result = await service.resolveResource('https://evil.example.com/not-canonical');

      expect(result).toBeNull();
      expect(mcpServerRead.findOne).not.toHaveBeenCalled();
    });
  });
});
