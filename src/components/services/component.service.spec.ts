import { Test } from '@nestjs/testing';
import type { ComponentManifestDTO } from '@integrationbuilder/shared-dto';
import {
  ComponentCategoryENUM,
  ComponentKindENUM,
} from '@integrationbuilder/shared-dto';
import { ComponentService } from './component.service';
import { COMPONENT_MANIFESTS_TOKEN } from '../components.module';

describe('ComponentService', () => {
  const fixture: ComponentManifestDTO[] = [
    {
      componentId: 'test.fake_a',
      vendor: 'test',
      name: 'fake_a',
      displayName: 'Fake A',
      description: '',
      icon: '',
      category: ComponentCategoryENUM.CONNECTOR,
      kind: ComponentKindENUM.ACTION,
      version: 1,
      inputs: [],
      outputs: [],
    },
  ];

  let service: ComponentService;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        ComponentService,
        { provide: COMPONENT_MANIFESTS_TOKEN, useValue: fixture },
      ],
    }).compile();
    service = moduleRef.get(ComponentService);
  });

  it('returns the injected manifests array', () => {
    expect(service.list('11111111-1111-1111-1111-111111111111')).toEqual(
      fixture,
    );
  });

  it('returns the same array regardless of organizationId (forward-compat note)', () => {
    const a = service.list('11111111-1111-1111-1111-111111111111');
    const b = service.list('22222222-2222-2222-2222-222222222222');
    expect(a).toBe(b);
  });
});
