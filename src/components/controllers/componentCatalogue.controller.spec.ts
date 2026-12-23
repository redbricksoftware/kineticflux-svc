import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { type ComponentManifestDTO, PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { ComponentService } from '../services/component.service.js';
import { ComponentCatalogueController } from './componentCatalogue.controller.js';

describe('ComponentCatalogueController (web-910-13)', () => {
  it('gives every manifest without an organization', () => {
    const manifests = [{ componentId: 'test.fake' }] as ComponentManifestDTO[];
    expect(new ComponentCatalogueController(new ComponentService(manifests)).list()).toBe(manifests);
  });

  it('is for platform administrators only', () => {
    const { list } = ComponentCatalogueController.prototype as unknown as Record<string, () => unknown>;
    expect(new Reflector().get(PERMISSIONS_KEY, list)).toEqual([PermissionENUM.PLATFORM_ADMIN]);
    expect(Reflect.getMetadata(GUARDS_METADATA, ComponentCatalogueController)).toEqual([AccessTokenGuard, PermissionsRESTGuard]);
  });
});
