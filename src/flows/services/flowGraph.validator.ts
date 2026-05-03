import { Injectable } from '@nestjs/common';
import {
  collectSecretRefs,
  NODE_REGISTRY,
  NodeTypeDef,
  SecretRef,
  SecretRefRow,
  ValidationError,
  validateFlowGraphStructure,
  validateSecretRefBindings,
} from '@integrationbuilder/shared-dto';
import type { FlowGraph } from '@integrationbuilder/shared-dto/dist/runs/flow.entity';
import { EntityManager, In } from 'typeorm';

@Injectable()
export class FlowGraphValidator {
  constructor(private readonly registry: Readonly<Record<string, NodeTypeDef>> = NODE_REGISTRY) {}

  async validate(
    graph: FlowGraph,
    organizationId: string,
    em: EntityManager,
  ): Promise<ValidationError[]> {
    const structural = validateFlowGraphStructure(graph, this.registry);

    const refs = collectSecretRefs(graph, this.registry);
    if (refs.length === 0) return structural;

    const ids = [...new Set(refs.map(r => r.secretRefId))];
    const rows = await em.find(SecretRef, { where: { secretRefId: In(ids) } });
    const fetched: SecretRefRow[] = rows.map(r => ({
      secretRefId: r.secretRefId,
      organizationId: r.organizationId,
      isActive: r.isActive,
      vaultPath: r.vaultPath,
    }));

    const referential = validateSecretRefBindings(graph, this.registry, fetched, organizationId);
    return [...structural, ...referential];
  }
}
