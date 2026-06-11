import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ComponentAIMetadataSourceENUM, ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO } from '@kineticflux/shared-dto';
import { ComponentAIMetadata } from '../entities/component-ai-metadata.entity.js';
import { ComponentAIMetadataService } from './component-ai-metadata.service.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { COMPONENT_AI_METADATA_UPSERTED, COMPONENT_AI_METADATA_REMOVED } from '../events/component-ai-metadata.events.js';

const ACTOR_ID = '00000000-0000-0000-0000-000000000001';

function makeManifest(componentId: string, overrides: Partial<ComponentManifestDTO> = {}): ComponentManifestDTO {
  return {
    componentId,
    vendor: componentId.split('.')[0],
    name: componentId.split('.')[1],
    displayName: componentId,
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [],
    outputs: [],
    ...overrides,
  };
}

interface RepoMock {
  save: jest.Mock;
  delete: jest.Mock;
}
interface ReadRepoMock {
  find: jest.Mock;
  findOne: jest.Mock;
}

describe('ComponentAIMetadataService', () => {
  let service: ComponentAIMetadataService;
  let repo: RepoMock;
  let readRepo: ReadRepoMock;
  let events: { sendMessage: jest.Mock };

  const manifests: ComponentManifestDTO[] = [makeManifest('test.with_default', { displayName: 'With Default', aiSummary: 'manifest-default-summary' }), makeManifest('test.without_default', { displayName: 'Without Default' })];

  beforeEach(async () => {
    repo = { save: jest.fn(), delete: jest.fn() };
    readRepo = { find: jest.fn().mockResolvedValue([]), findOne: jest.fn() };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        ComponentAIMetadataService,
        { provide: getRepositoryToken(ComponentAIMetadata), useValue: repo },
        { provide: getRepositoryToken(ComponentAIMetadata, 'read'), useValue: readRepo },
        { provide: COMPONENT_MANIFESTS_TOKEN, useValue: manifests },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    }).compile();
    service = moduleRef.get(ComponentAIMetadataService);
  });

  describe('list()', () => {
    it('returns one row per manifest componentId when DB is empty; MANIFEST/UNSET sources', async () => {
      const rows = await service.list();
      expect(rows).toHaveLength(2);
      const withDefault = rows.find((r) => r.componentId === 'test.with_default');
      const withoutDefault = rows.find((r) => r.componentId === 'test.without_default');
      expect(withDefault).toMatchObject({ aiSummary: 'manifest-default-summary', summarySource: ComponentAIMetadataSourceENUM.MANIFEST, notesSource: ComponentAIMetadataSourceENUM.UNSET, isOrphan: false });
      expect(withoutDefault).toMatchObject({ aiSummary: null, summarySource: ComponentAIMetadataSourceENUM.UNSET, isOrphan: false });
    });

    it('DB row wins over manifest default; sources are DB', async () => {
      readRepo.find.mockResolvedValue([{ componentId: 'test.with_default', aiSummary: 'db-override-summary', aiSystemPromptNotes: 'db-notes' } as ComponentAIMetadata]);
      const rows = await service.list();
      const row = rows.find((r) => r.componentId === 'test.with_default')!;
      expect(row.aiSummary).toBe('db-override-summary');
      expect(row.summarySource).toBe(ComponentAIMetadataSourceENUM.DB);
      expect(row.notesSource).toBe(ComponentAIMetadataSourceENUM.DB);
    });

    it('orphan rows: DB componentId not in manifest map → isOrphan=true, displayName=null', async () => {
      readRepo.find.mockResolvedValue([{ componentId: 'test.removed_component', aiSummary: 'left-over', aiSystemPromptNotes: null } as ComponentAIMetadata]);
      const rows = await service.list();
      const orphan = rows.find((r) => r.componentId === 'test.removed_component')!;
      expect(orphan.isOrphan).toBe(true);
      expect(orphan.displayName).toBeNull();
      expect(orphan.aiSummary).toBe('left-over');
      expect(orphan.summarySource).toBe(ComponentAIMetadataSourceENUM.DB);
    });

    it('sorts non-orphans alphabetically by displayName, orphans last alphabetically by componentId', async () => {
      readRepo.find.mockResolvedValue([{ componentId: 'zzz.orphan_b', aiSummary: null, aiSystemPromptNotes: null } as ComponentAIMetadata, { componentId: 'aaa.orphan_a', aiSummary: null, aiSystemPromptNotes: null } as ComponentAIMetadata]);
      const rows = await service.list();
      const ids = rows.map((r) => r.componentId);
      expect(ids).toEqual(['test.with_default', 'test.without_default', 'aaa.orphan_a', 'zzz.orphan_b']);
    });
  });

  describe('get()', () => {
    it('returns the resolved row for a known componentId', async () => {
      const row = await service.get('test.with_default');
      expect(row.componentId).toBe('test.with_default');
      expect(row.summarySource).toBe(ComponentAIMetadataSourceENUM.MANIFEST);
    });

    it('throws NotFoundException for unknown componentId (no manifest, no DB)', async () => {
      await expect(service.get('nope.unknown')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('upsert()', () => {
    it('persists provided values, normalizes empty string to null, emits upserted event', async () => {
      repo.save.mockResolvedValue({});
      await service.upsert('test.with_default', { aiSummary: 'admin-summary', aiSystemPromptNotes: '' }, ACTOR_ID);
      expect(repo.save).toHaveBeenCalledWith({ componentId: 'test.with_default', aiSummary: 'admin-summary', aiSystemPromptNotes: null });
      expect(events.sendMessage).toHaveBeenCalledWith(COMPONENT_AI_METADATA_UPSERTED, expect.objectContaining({ componentId: 'test.with_default', actorUserId: ACTOR_ID }));
    });

    it('rejects orphan creation: PUT for unknown id with no existing row throws NotFoundException', async () => {
      readRepo.findOne.mockResolvedValue(null);
      await expect(service.upsert('nope.unknown', { aiSummary: 'x' }, ACTOR_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.save).not.toHaveBeenCalled();
    });

    it('allows editing an existing orphan row (DB row exists for unknown componentId)', async () => {
      readRepo.findOne.mockResolvedValue({ componentId: 'test.removed_component', aiSummary: 'old', aiSystemPromptNotes: null });
      repo.save.mockResolvedValue({});
      await service.upsert('test.removed_component', { aiSummary: 'new' }, ACTOR_ID);
      expect(repo.save).toHaveBeenCalled();
    });

    // svc-09-F1: partial-update — omitting a field must preserve the existing DB value,
    // not silently wipe it. Previously normalize(undefined)===null overwrote both columns.
    it('svc-09-F1: omitting aiSystemPromptNotes preserves the existing value (partial-update contract)', async () => {
      readRepo.findOne.mockResolvedValue({
        componentId: 'test.with_default',
        aiSummary: 'old-summary',
        aiSystemPromptNotes: 'existing-notes',
      });
      repo.save.mockResolvedValue({});
      // PUT with only aiSummary — aiSystemPromptNotes is omitted (undefined)
      await service.upsert('test.with_default', { aiSummary: 'new-summary' }, ACTOR_ID);
      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          componentId: 'test.with_default',
          aiSummary: 'new-summary',
          aiSystemPromptNotes: 'existing-notes', // preserved, NOT null
        }),
      );
    });

    it('svc-09-F1: explicit null clears the existing value (null means "clear")', async () => {
      readRepo.findOne.mockResolvedValue({
        componentId: 'test.with_default',
        aiSummary: 'old-summary',
        aiSystemPromptNotes: 'existing-notes',
      });
      repo.save.mockResolvedValue({});
      // PUT with null — explicit clear
      await service.upsert('test.with_default', { aiSystemPromptNotes: null }, ACTOR_ID);
      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          aiSystemPromptNotes: null,
          aiSummary: 'old-summary', // preserved
        }),
      );
    });
  });

  describe('remove()', () => {
    it('issues DELETE by PK and emits removed event', async () => {
      repo.delete.mockResolvedValue({ affected: 1, raw: {} });
      await service.remove('test.with_default', ACTOR_ID);
      expect(repo.delete).toHaveBeenCalledWith({ componentId: 'test.with_default' });
      expect(events.sendMessage).toHaveBeenCalledWith(COMPONENT_AI_METADATA_REMOVED, { componentId: 'test.with_default', actorUserId: ACTOR_ID });
    });

    it('is idempotent: no error when row does not exist', async () => {
      repo.delete.mockResolvedValue({ affected: 0, raw: {} });
      await expect(service.remove('test.nothing', ACTOR_ID)).resolves.toBeUndefined();
      expect(events.sendMessage).toHaveBeenCalled();
    });
  });
});
