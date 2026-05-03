import { Inject, Injectable, Optional } from '@nestjs/common';
import { ALL_MANIFESTS } from '@integrationbuilder/runner';
import {
  collectSecretRefs,
  COMPONENT_NODE_TYPE,
  type ComponentManifestDTO,
  type ComponentNodeData,
  FlowGraph,
  InputTypeENUM,
  NODE_REGISTRY,
  NodeTypeDef,
  SecretRef,
  SecretRefRow,
  ValidationError,
  validateFlowGraphStructure,
  validateSecretRefBindings,
} from '@integrationbuilder/shared-dto';
import { EntityManager, In } from 'typeorm';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants';

export const NODE_REGISTRY_TOKEN = 'NODE_REGISTRY';

@Injectable()
export class FlowGraphValidator {
  private readonly legacyRegistry: Readonly<Record<string, NodeTypeDef>>;
  private readonly manifestById: ReadonlyMap<string, ComponentManifestDTO>;

  constructor(
    @Optional()
    @Inject(NODE_REGISTRY_TOKEN)
    legacyRegistry?: Readonly<Record<string, NodeTypeDef>>,
    @Optional()
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    manifests?: ReadonlyArray<ComponentManifestDTO>,
  ) {
    this.legacyRegistry = legacyRegistry ?? NODE_REGISTRY;
    this.manifestById = new Map(
      (manifests ?? ALL_MANIFESTS).map((m) => [m.componentId, m]),
    );
  }

  async validate(
    graph: FlowGraph,
    organizationId: string,
    em: EntityManager,
  ): Promise<ValidationError[]> {
    const errors: ValidationError[] = [];
    const componentNodeIds = new Set<string>();

    for (const node of graph.nodes) {
      if (node.type === COMPONENT_NODE_TYPE) {
        const id = (node.data as ComponentNodeData | undefined)?.componentId;
        if (typeof id !== 'string' || !this.manifestById.has(id)) {
          errors.push({
            code: 'UNKNOWN_COMPONENT_ID',
            nodeId: node.id,
            componentId: String(id),
          });
        } else {
          componentNodeIds.add(node.id);
        }
      }
    }

    // Legacy structural validation runs against the legacy registry. Filter
    // out its UNKNOWN_NODE_TYPE / EDGE_DANGLING errors that are about
    // component-era nodes/edges — those are handled below.
    const structural = validateFlowGraphStructure(graph, this.legacyRegistry);
    for (const e of structural) {
      if (e.code === 'UNKNOWN_NODE_TYPE' && componentNodeIds.has(e.nodeId)) {
        continue;
      }
      // Edge dangling errors are emitted only when a node is unknown to the
      // legacy registry. For component-era edges we want our own checks; skip
      // legacy dangling errors that point at component nodes.
      if (
        (e.code === 'EDGE_DANGLING_SOURCE' ||
          e.code === 'EDGE_DANGLING_TARGET') &&
        componentNodeIds.has(e.nodeId)
      ) {
        continue;
      }
      errors.push(e);
    }

    for (const edge of graph.edges) {
      const sourceIsComp = componentNodeIds.has(edge.source);
      const targetIsComp = componentNodeIds.has(edge.target);
      if (sourceIsComp !== targetIsComp) {
        // Mixed legacy <-> component edges are rejected outright in Spec C.
        // (Transient until C.5 unifies the validator.)
        errors.push({ code: 'MIXED_ERA_EDGE', edgeId: edge.id });
        continue;
      }
      if (!sourceIsComp) continue; // legacy <-> legacy: structural path covers it

      const srcNode = graph.nodes.find((n) => n.id === edge.source);
      const tgtNode = graph.nodes.find((n) => n.id === edge.target);
      const srcM =
        srcNode &&
        this.manifestById.get((srcNode.data as ComponentNodeData).componentId);
      const tgtM =
        tgtNode &&
        this.manifestById.get((tgtNode.data as ComponentNodeData).componentId);
      if (!srcM || !tgtM) continue; // already reported as UNKNOWN_COMPONENT_ID

      const out = srcM.outputs.find((o) => o.name === edge.sourceHandle);
      const inp = tgtM.inputs.find((i) => i.name === edge.targetHandle);
      if (!out) {
        errors.push({
          code: 'UNKNOWN_OUTPUT_HANDLE',
          edgeId: edge.id,
          sourceNodeId: edge.source,
          sourceHandle: String(edge.sourceHandle),
        });
        continue;
      }
      if (!inp) {
        errors.push({
          code: 'UNKNOWN_INPUT_HANDLE',
          edgeId: edge.id,
          targetNodeId: edge.target,
          targetHandle: String(edge.targetHandle),
        });
        continue;
      }
      if (inp.type !== InputTypeENUM.HANDLE) {
        errors.push({
          code: 'INPUT_NOT_HANDLE',
          edgeId: edge.id,
          targetNodeId: edge.target,
          targetHandle: String(edge.targetHandle),
        });
        continue;
      }
      if (out.type !== 'HANDLE') {
        // Defensive: a non-HANDLE output can't be wired into a HANDLE input.
        errors.push({
          code: 'INPUT_NOT_HANDLE',
          edgeId: edge.id,
          targetNodeId: edge.target,
          targetHandle: String(edge.targetHandle),
        });
        continue;
      }
      const accepts: string[] = Array.isArray(inp.accepts)
        ? [...inp.accepts]
        : [inp.accepts];
      if (!accepts.includes(out.handleType)) {
        errors.push({
          code: 'HANDLE_TYPE_MISMATCH',
          edgeId: edge.id,
          sourceHandleType: out.handleType,
          targetAccepts: accepts,
        });
      }
    }

    // Secret-ref validation: legacy-only path. New component nodes have no
    // input values in Spec C — that's Spec C.5.
    const refs = collectSecretRefs(graph, this.legacyRegistry);
    if (refs.length > 0) {
      const ids = [...new Set(refs.map((r) => r.secretRefId))];
      const rows = await em.find(SecretRef, {
        where: { secretRefId: In(ids) },
      });
      const fetched: SecretRefRow[] = rows.map((r) => ({
        secretRefId: r.secretRefId,
        organizationId: r.organizationId,
        isActive: r.isActive,
        vaultPath: r.vaultPath,
      }));
      errors.push(
        ...validateSecretRefBindings(
          graph,
          this.legacyRegistry,
          fetched,
          organizationId,
        ),
      );
    }

    return errors;
  }
}
