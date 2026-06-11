import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ComponentAIMetadataRowDTO, ComponentAIMetadataSourceENUM, type ComponentManifestDTO, UpsertComponentAIMetadataDTO } from '@kineticflux/shared-dto';
import { ComponentAIMetadata } from '../entities/component-ai-metadata.entity.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { COMPONENT_AI_METADATA_REMOVED, COMPONENT_AI_METADATA_UPSERTED, type ComponentAIMetadataUpsertedPayload } from '../events/component-ai-metadata.events.js';

interface ResolvedFields {
  value: string | null;
  source: ComponentAIMetadataSourceENUM;
}

function resolve(dbValue: string | null | undefined, manifestValue: string | undefined): ResolvedFields {
  if (dbValue != null) return { value: dbValue, source: ComponentAIMetadataSourceENUM.DB };
  if (manifestValue != null) return { value: manifestValue, source: ComponentAIMetadataSourceENUM.MANIFEST };
  return { value: null, source: ComponentAIMetadataSourceENUM.UNSET };
}

function buildRow(componentId: string, manifest: ComponentManifestDTO | undefined, db: ComponentAIMetadata | undefined): ComponentAIMetadataRowDTO {
  const summary = resolve(db?.aiSummary, manifest?.aiSummary);
  const notes = resolve(db?.aiSystemPromptNotes, manifest?.aiSystemPromptNotes);
  return {
    componentId,
    displayName: manifest?.displayName ?? null,
    category: manifest?.category ?? null,
    aiSummary: summary.value,
    aiSystemPromptNotes: notes.value,
    summarySource: summary.source,
    notesSource: notes.source,
    isOrphan: manifest === undefined,
  };
}

@Injectable()
export class ComponentAIMetadataService {
  constructor(
    @InjectRepository(ComponentAIMetadata)
    private readonly writeRepo: Repository<ComponentAIMetadata>,
    @InjectRepository(ComponentAIMetadata, 'read')
    private readonly readRepo: Repository<ComponentAIMetadata>,
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    private readonly manifests: ReadonlyArray<ComponentManifestDTO>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(): Promise<ComponentAIMetadataRowDTO[]> {
    const dbRows = await this.readRepo.find();
    const manifestMap = new Map(this.manifests.map((m) => [m.componentId, m] as const));
    const dbMap = new Map(dbRows.map((r) => [r.componentId, r] as const));
    const allIds = new Set<string>([...manifestMap.keys(), ...dbMap.keys()]);

    const rows: ComponentAIMetadataRowDTO[] = [];
    for (const id of allIds) rows.push(buildRow(id, manifestMap.get(id), dbMap.get(id)));

    rows.sort((a, b) => {
      if (a.isOrphan !== b.isOrphan) return a.isOrphan ? 1 : -1;
      const akey = a.isOrphan ? a.componentId : (a.displayName ?? a.componentId);
      const bkey = b.isOrphan ? b.componentId : (b.displayName ?? b.componentId);
      return akey.localeCompare(bkey);
    });
    return rows;
  }

  async get(componentId: string): Promise<ComponentAIMetadataRowDTO> {
    const manifest = this.manifests.find((m) => m.componentId === componentId);
    const db = (await this.readRepo.findOne({ where: { componentId } })) ?? undefined;
    if (!manifest && !db) throw new NotFoundException(`Unknown componentId: ${componentId}`);
    return buildRow(componentId, manifest, db);
  }

  async upsert(componentId: string, body: UpsertComponentAIMetadataDTO, actorUserId: string): Promise<ComponentAIMetadataRowDTO> {
    const manifest = this.manifests.find((m) => m.componentId === componentId);
    const existing = await this.readRepo.findOne({ where: { componentId } });
    if (!manifest && !existing) throw new NotFoundException(`Unknown componentId: ${componentId}`);

    // svc-09-F1: partial-update semantics — `undefined` means "keep existing";
    // only `null` (explicit clear) or a non-empty string replaces the stored value.
    // normalize() converts both undefined and empty-string to null, so we
    // distinguish them BEFORE normalizing: undefined → preserve, else → normalize.
    const aiSummary: string | null =
      body.aiSummary === undefined
        ? (existing?.aiSummary ?? null) // preserve
        : normalize(body.aiSummary); // explicit set or explicit null clear
    const aiSystemPromptNotes: string | null =
      body.aiSystemPromptNotes === undefined
        ? (existing?.aiSystemPromptNotes ?? null) // preserve
        : normalize(body.aiSystemPromptNotes); // explicit set or explicit null clear

    await this.writeRepo.save({ componentId, aiSummary, aiSystemPromptNotes });

    // Build the response directly from the write payload + manifest to avoid
    // a post-save replica read. A read from the replica immediately after a
    // write risks returning stale data under replica lag, falsely showing the
    // old value (AS1). We know exactly what we wrote — use it directly.
    const savedDb = { componentId, aiSummary, aiSystemPromptNotes } as ComponentAIMetadata;
    const row = buildRow(componentId, manifest, savedDb);

    const payload: ComponentAIMetadataUpsertedPayload = {
      componentId,
      summarySource: row.summarySource,
      notesSource: row.notesSource,
      actorUserId,
    };
    await this.events.sendMessage(COMPONENT_AI_METADATA_UPSERTED, payload);
    return row;
  }

  async remove(componentId: string, actorUserId: string): Promise<void> {
    await this.writeRepo.delete({ componentId });
    await this.events.sendMessage(COMPONENT_AI_METADATA_REMOVED, { componentId, actorUserId });
  }

  /**
   * AssistService-facing projection: resolve a component's AI metadata
   * (DB override falling back to manifest baseline). Returns null fields
   * when neither source has a value, instead of throwing — Assist treats
   * unknown components as "no AI hint."
   */
  async resolveForComponent(componentId: string): Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }> {
    const manifest = this.manifests.find((m) => m.componentId === componentId);
    const db = (await this.readRepo.findOne({ where: { componentId } })) ?? undefined;
    const summary = resolve(db?.aiSummary, manifest?.aiSummary);
    const notes = resolve(db?.aiSystemPromptNotes, manifest?.aiSystemPromptNotes);
    return { aiSummary: summary.value, aiSystemPromptNotes: notes.value };
  }
}

function normalize(v: string | null | undefined): string | null {
  if (v === undefined) return null;
  if (v === null) return null;
  if (v === '') return null;
  return v;
}
