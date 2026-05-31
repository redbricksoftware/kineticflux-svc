import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ComponentController } from './component.controller.js';
import { ComponentService } from '../services/component.service.js';
import { LoadOptionsService } from '../services/loadOptions.service.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { PermissionENUM } from '@kineticflux/shared-dto';

describe('ComponentController', () => {
  let controller: ComponentController;
  const loadOptions = { invoke: jest.fn() };
  const componentService = { list: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ComponentController],
      providers: [{ provide: ComponentService, useValue: componentService }, { provide: LoadOptionsService, useValue: loadOptions }, Reflector],
    }).compile();

    controller = module.get(ComponentController);
    jest.clearAllMocks();
  });

  describe('invokeLoadOptions', () => {
    it('delegates to LoadOptionsService.invoke with the right args', async () => {
      loadOptions.invoke.mockResolvedValue({ options: [{ value: 'a' }] });
      const out = await controller.invokeLoadOptions('org-1', 'llm', 'model', { inputs: { provider: 'ollama' } });
      expect(loadOptions.invoke).toHaveBeenCalledWith('org-1', 'llm', 'model', { provider: 'ollama' });
      expect(out).toEqual({ options: [{ value: 'a' }] });
    });

    it('passes empty object to invoke when body.inputs is missing', async () => {
      loadOptions.invoke.mockResolvedValue({ options: [] });
      await controller.invokeLoadOptions('org-1', 'llm', 'model', {} as unknown as { inputs: Record<string, unknown> });
      expect(loadOptions.invoke).toHaveBeenCalledWith('org-1', 'llm', 'model', {});
    });

    it('requires FLOW_EDIT permission on invokeLoadOptions', () => {
      const reflector = new Reflector();
      const proto = ComponentController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.invokeLoadOptions);
      expect(perms).toEqual(expect.arrayContaining([PermissionENUM.FLOW_EDIT]));
    });
  });

  describe('list', () => {
    it('delegates to ComponentService.list', () => {
      const manifests = [{ componentId: 'test.fake' }];
      componentService.list.mockReturnValue(manifests);
      const result = controller.list('org-1');
      expect(componentService.list).toHaveBeenCalledWith('org-1');
      expect(result).toBe(manifests);
    });

    it('requires FLOW_READ permission on list', () => {
      const reflector = new Reflector();
      const proto = ComponentController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.list);
      expect(perms).toEqual(expect.arrayContaining([PermissionENUM.FLOW_READ]));
    });
  });
});
