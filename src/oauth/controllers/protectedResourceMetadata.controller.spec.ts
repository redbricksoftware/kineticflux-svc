import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { NotFoundException } from '@nestjs/common';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator.js';
import { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import { canonicalServerUrl, getPublicBaseUrl } from '../oauth.config.js';
import { ProtectedResourceMetadataController } from './protectedResourceMetadata.controller.js';

const ORG_ID = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
const SLUG = 'hr-tools';

describe('ProtectedResourceMetadataController', () => {
  let controller: ProtectedResourceMetadataController;
  let serverLookup: { findEnabled: jest.Mock };
  let reflector: Reflector;
  const orig = process.env;

  beforeEach(async () => {
    process.env = { ...orig };
    delete process.env.PUBLIC_BASE_URL;

    serverLookup = { findEnabled: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProtectedResourceMetadataController],
      providers: [{ provide: McpServerLookupService, useValue: serverLookup }, Reflector],
    }).compile();

    controller = module.get(ProtectedResourceMetadataController);
    reflector = module.get(Reflector);
  });

  afterEach(() => {
    process.env = orig;
  });

  it('@Public() is set at the controller level', () => {
    expect(reflector.get<boolean>(IS_PUBLIC_KEY, ProtectedResourceMetadataController)).toBe(true);
  });

  it('unknown/disabled server (findEnabled -> null) throws NotFoundException', async () => {
    serverLookup.findEnabled.mockResolvedValue(null);

    await expect(controller.get(ORG_ID, SLUG)).rejects.toThrow(NotFoundException);
    expect(serverLookup.findEnabled).toHaveBeenCalledWith(ORG_ID, SLUG);
  });

  it('happy path returns the exact RFC 9728 protected-resource-metadata document', async () => {
    const fakeServer = { mcpServerId: 'srv-1', organizationId: ORG_ID, slug: SLUG, isEnabled: true } as McpServer;
    serverLookup.findEnabled.mockResolvedValue(fakeServer);

    const result = await controller.get(ORG_ID, SLUG);

    expect(result).toEqual({
      resource: canonicalServerUrl(ORG_ID, SLUG),
      authorization_servers: [getPublicBaseUrl()],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
    // exact-key assertion — no stray/extra keys in the discovery document
    expect(Object.keys(result).sort()).toEqual(['authorization_servers', 'bearer_methods_supported', 'resource', 'scopes_supported']);
  });
});
