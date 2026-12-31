import { Inject, Injectable, Optional } from '@nestjs/common';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { augmentAllManifestsWithErrorPort } from '@kineticflux/shared-dto/engine-helpers';
import {
  COMPONENT_NODE_TYPE,
  type ComponentManifestDTO,
  type ComponentNodeData,
  DataMapperConfigDTO,
  FIELD_REF_REGEX,
  FlowGraph,
  type FlowGraphWarning,
  type InputDefinitionDTO,
  InputTypeENUM,
  PATH_REGEX,
  RESERVED_NODE_DATA_KEYS,
  SecretRef,
  type SecretRefRow,
  ValidationError,
  VERTEX_SAMPLE_OUTPUTS_KEY,
} from '@kineticflux/shared-dto';
import { MAX_ARTIFACT_EXPIRY_SECONDS, MIN_ARTIFACT_EXPIRY_SECONDS } from '@kineticflux/shared-dto/run-artifact/dto/destination.dto';
import { findDeadSteps, joinEdgesOf } from '@kineticflux/shared-dto/flow-graph/deadSteps';
import { loopScopes } from '@kineticflux/shared-dto/flow-graph/loopBody';
import { readJsonTemplate } from '@kineticflux/shared-dto/template-expressions/jsonTemplate';
import { parseTemplate } from '@kineticflux/shared-dto/template-expressions/parser';
import type { RefSegment } from '@kineticflux/shared-dto/template-expressions/grammar';
import { RESERVED_NOW_REF } from '@kineticflux/shared-dto/template-expressions/date-presets';
import { plainToInstance } from 'class-transformer';
import { validateSync, type ValidationError as ClassValidationError } from 'class-validator';
import { EntityManager, In } from 'typeorm';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { blankSecretFieldsForServe } from '../../shared/templates/templateFieldClassifier.js';
import { activeWhenMatches, mayBecomeActive, effectiveDropdownAllowed, type WiredInputs, wiredInputsOf } from './activeInputs.js';
import { effectiveAcceptsForNonHandleInput, wireTypeSatisfies } from './handle-accepts.js';
import { isSecretId } from '../../secretRefs/secretRefNames.js';

/**
 * True when a component input declares `templateExpressions: false`, i.e. it
 * owns its own `{{…}}` dialect and must not be parsed as a flow-level node
 * reference. Contract: shared-dto `TemplateExpressionOptOut`.
 *
 * Written against the wire shape rather than the narrowed union on purpose —
 * `input` here comes out of a manifest produced by whichever @kineticflux/runner
 * build svc is pinned to, so an absent field must read as "not opted out"
 * without a type error.
 */
function optsOutOfTemplateExpressions(input: InputDefinitionDTO): boolean {
  return (input as { templateExpressions?: unknown }).templateExpressions === false;
}

@Injectable()
export class FlowGraphValidator {
  readonly manifests: ReadonlyArray<ComponentManifestDTO>;
  private readonly manifestById: ReadonlyMap<string, ComponentManifestDTO>;

  constructor(
    @Optional()
    @Inject(COMPONENT_MANIFESTS_TOKEN)
    manifests?: ReadonlyArray<ComponentManifestDTO>,
  ) {
    // The DI-injected value (ComponentsModule's ManifestsProvider) is already
    // error-port-augmented; augment the no-DI fallback too so tests that
    // construct the validator directly validate the same manifests prod does.
    this.manifests = manifests ?? augmentAllManifestsWithErrorPort(ALL_MANIFESTS);
    this.manifestById = new Map(this.manifests.map((m) => [m.componentId, m]));
  }

  /**
   * Returns a copy of `graph` with all server-authoritative secret field values
   * removed. Called when creating a flow FROM a template so stale SecretRef IDs
   * and org-specific bindings from the source org don't fail validation or
   * persist into the new flow's data. Users re-configure secrets after the flow
   * is created.
   *
   * SVC-SEC-146 install backstop: this used to strip ONLY SECRET / SECRET_FILE
   * inputs, so a template published while the publish-time blanker was a no-op
   * (its stored nodes still carrying a CONNECTOR_INSTANCE binding, or a secret
   * pasted into a plain-text field) would carry those secrets straight into the
   * installing org's flow. It now applies the SAME manifest-driven classifier
   * as publish-time `applyBlanking` — SECRET / SECRET_FILE / CONNECTOR_INSTANCE
   * plus the content heuristic — via the shared `blankSecretFieldsForServe`, so
   * serve, install, and publish cannot drift. Unknown-component nodes (and their
   * edges) are still dropped first, as before.
   */
  sanitizeForTemplate(graph: FlowGraph): FlowGraph {
    const removedNodeIds = new Set<string>();
    const knownNodes = graph.nodes.filter((node) => {
      const componentId = (node.data as ComponentNodeData)?.componentId;
      const known = typeof componentId === 'string' && this.manifestById.has(componentId);
      if (!known) removedNodeIds.add(node.id);
      return known;
    });
    const nodes = blankSecretFieldsForServe(knownNodes, this.manifestById);
    const edges = removedNodeIds.size > 0 ? graph.edges.filter((e) => !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target)) : graph.edges;
    return { ...graph, nodes, edges };
  }

  /**
   * Structural pass — runs on save AND publish.
   * Errors here indicate a corrupt graph payload that the canvas itself
   * shouldn't produce (cycles, dangling edges, unknown components, unknown
   * input keys, malformed component config, handle-wiring mismatches).
   */
  validateStructure(graph: FlowGraph): ValidationError[] {
    const errors: ValidationError[] = [];

    errors.push(...detectDuplicateNodeIds(graph));
    errors.push(...detectDuplicateEdgeIds(graph));
    errors.push(...detectDanglingEdges(graph));
    errors.push(...detectCycles(graph));

    const componentNodeIds = new Set<string>();
    for (const node of graph.nodes) {
      // `now` is reserved for the date/time template token (RESERVED_NOW_REF)
      // — no vertex, of any node type, may claim it as an id. Mirrors the
      // runner engine's Graph constructor check (src/engine/graph.ts).
      if (node.id === RESERVED_NOW_REF) {
        errors.push({ code: 'RESERVED_NODE_ID', nodeId: node.id });
      }
      if (node.type !== COMPONENT_NODE_TYPE) {
        errors.push({
          code: 'UNKNOWN_COMPONENT_ID',
          nodeId: node.id,
          componentId: '<missing>',
        });
        continue;
      }
      const componentId = (node.data as ComponentNodeData)?.componentId;
      const manifest = typeof componentId === 'string' ? this.manifestById.get(componentId) : undefined;
      if (!manifest) {
        errors.push({
          code: 'UNKNOWN_COMPONENT_ID',
          nodeId: node.id,
          componentId: String(componentId),
        });
        continue;
      }
      componentNodeIds.add(node.id);
      errors.push(...validateInputKeys(node, manifest));
      errors.push(...validateComponentConfig(node, manifest));
      errors.push(...validateErrorPolicy(node));
    }

    errors.push(...validateEdges(graph, componentNodeIds, this.manifestById));

    return errors;
  }

  /**
   * Completeness pass — runs on publish only.
   * Errors here are things the user can fix by typing into a field:
   * missing required inputs, invalid type/enum values, missing or
   * inactive secret refs.
   */
  async validateCompleteness(graph: FlowGraph, organizationId: string, em: EntityManager): Promise<ValidationError[]> {
    const errors: ValidationError[] = [];

    for (const node of graph.nodes) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const componentId = (node.data as ComponentNodeData)?.componentId;
      const manifest = typeof componentId === 'string' ? this.manifestById.get(componentId) : undefined;
      if (!manifest) continue;
      // Whether the edges themselves are valid is for validateStructure.
      errors.push(...validateInputCompleteness(node, manifest, wiredInputsOf(graph, node.id)));
      errors.push(...validateArtifactExpiry(node, manifest));
    }

    errors.push(...this.validateTemplates(graph));
    errors.push(...(await validateSecretBindings(graph, this.manifestById, em, organizationId)));

    return errors;
  }

  private validateTemplates(graph: FlowGraph): ValidationError[] {
    const errors: ValidationError[] = [];
    const nodeById = new Map<string, FlowGraph['nodes'][number]>(graph.nodes.map((n) => [n.id, n]));

    // Build forward adjacency map: source → [targets]
    const forwardAdj = new Map<string, string[]>();
    for (const n of graph.nodes) forwardAdj.set(n.id, []);
    for (const e of graph.edges) {
      if (forwardAdj.has(e.source)) {
        forwardAdj.get(e.source)!.push(e.target);
      }
    }

    // How many loops a vertex can count on for $loop: the fewest around any place where it
    // runs. A handler of a step before the loop and of a body step runs outside too.
    const loops = graph.nodes.flatMap(({ id, data }) => (data.componentId === 'core.loop' && typeof data.endVertexId === 'string' && data.endVertexId ? [{ loopId: id, endId: data.endVertexId }] : []));
    const scopes = loopScopes(
      loops,
      joinEdgesOf(graph, (id) => this.manifestById.get(id)),
    );
    const loopNestingDepth = (id: string): number => Math.min(...scopes.scopesOf(id).map((scope) => scopes.loopsAround(scope).length));

    // BFS reachability: can we reach `targetId` from `startId` following edges forward?
    const canReach = (startId: string, targetId: string): boolean => {
      const visited = new Set<string>();
      const queue: string[] = [startId];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (current === targetId) return true;
        if (visited.has(current)) continue;
        visited.add(current);
        for (const next of forwardAdj.get(current) ?? []) {
          queue.push(next);
        }
      }
      return false;
    };

    const TEMPLATE_ELIGIBLE_TYPES = new Set([InputTypeENUM.STRING, InputTypeENUM.MULTILINE_STRING, InputTypeENUM.DATA]);

    for (const node of graph.nodes) {
      if (node.type !== COMPONENT_NODE_TYPE) continue;
      const componentId = (node.data as ComponentNodeData)?.componentId;
      const manifest = typeof componentId === 'string' ? this.manifestById.get(componentId) : undefined;
      if (!manifest) continue;

      const data = (node.data ?? {}) as Record<string, unknown>;
      const wired = wiredInputsOf(graph, node.id);

      for (const input of manifest.inputs) {
        if (!TEMPLATE_ELIGIBLE_TYPES.has(input.type)) continue;
        // The editor hides it, so nobody could repair what is left in it, and the run leaves it alone. (svc-059-09)
        if (!mayBecomeActive(input.activeWhen, data, manifest.inputs, wired)) continue;
        // `templateExpressions: false` — the component owns these braces
        // (Handlebars in core.template-render, {{key}} in core.logger), so the
        // flow-level node-ref grammar does not apply and the value is not
        // scanned. The runner's executor skips the same inputs at run time.
        // Read defensively: manifests arrive from the pinned @kineticflux/runner
        // build, and a pin predating the flag simply omits it (= scan, today's
        // behavior). (BUG-QA-2)
        if (optsOutOfTemplateExpressions(input)) continue;

        const value = data[input.name];
        if (typeof value !== 'string' || !value.includes('{{')) continue;

        const parseResult = parseTemplate(value);

        if (!parseResult.ok) {
          errors.push({
            code: 'TEMPLATE_PARSE_ERROR',
            nodeId: node.id,
            inputName: input.name,
            message: parseResult.error.message,
            offset: parseResult.error.offset,
          });
          continue;
        }

        const refSegments = parseResult.segments.filter((s): s is RefSegment => s.kind === 'ref');

        for (const ref of refSegments) {
          // $loop virtual variable — special handling before node-ref check
          if (ref.nodeId === '$loop') {
            const depth = loopNestingDepth(node.id);
            if (depth === 0) {
              errors.push({ code: 'TEMPLATE_LOOP_REF_OUTSIDE_BODY', nodeId: node.id, inputName: input.name });
              continue;
            }

            // Count leading 'parent' steps in the path
            let parentCount = 0;
            for (const step of ref.path) {
              if (step.kind === 'prop' && step.name === 'parent') parentCount++;
              else break;
            }
            if (parentCount >= depth) {
              errors.push({ code: 'TEMPLATE_LOOP_PARENT_OVERFLOW', nodeId: node.id, inputName: input.name, parentCount, nestingDepth: depth });
              continue;
            }

            const LOOP_FIELDS = new Set(['item', 'index', 'total', 'loopVertexId', 'parent']);
            const firstFieldStep = ref.path[parentCount];
            if (firstFieldStep && firstFieldStep.kind === 'prop' && !LOOP_FIELDS.has(firstFieldStep.name)) {
              errors.push({ code: 'TEMPLATE_LOOP_UNKNOWN_FIELD', nodeId: node.id, inputName: input.name, fieldName: firstFieldStep.name });
              continue;
            }

            continue;
          }

          // `now` reserved date/time token — always valid at save time: the
          // parser already rejects `now.<path>` and enforces date-filter arg
          // counts; zone validity is a runtime concern (INVALID_TIMEZONE).
          if (ref.nodeId === RESERVED_NOW_REF) {
            continue;
          }

          // 1. Node-ref check
          const refNode = nodeById.get(ref.nodeId);
          if (!refNode || refNode.type !== COMPONENT_NODE_TYPE) {
            errors.push({ code: 'TEMPLATE_UNKNOWN_NODE_REF', nodeId: node.id, inputName: input.name, referencedNodeId: ref.nodeId });
            continue;
          }

          // 2. Reachability check: referenced node must be able to reach current node
          if (!canReach(ref.nodeId, node.id)) {
            errors.push({ code: 'TEMPLATE_UNREACHABLE_NODE', nodeId: node.id, inputName: input.name, referencedNodeId: ref.nodeId });
            continue;
          }

          // 3. First-level output name check
          const refComponentId = (refNode.data as ComponentNodeData)?.componentId;
          const refManifest = typeof refComponentId === 'string' ? this.manifestById.get(refComponentId) : undefined;
          if (refManifest && refManifest.outputs.length > 0) {
            const firstStep = ref.path[0];
            if (firstStep && firstStep.kind === 'prop') {
              const outputNames = new Set(refManifest.outputs.map((o) => o.name));
              if (!outputNames.has(firstStep.name)) {
                errors.push({
                  code: 'TEMPLATE_UNKNOWN_PATH',
                  nodeId: node.id,
                  inputName: input.name,
                  referencedNodeId: ref.nodeId,
                  path: firstStep.name,
                });
              }
            }
          }
          // No manifest or empty outputs → skip (defer to runtime)
        }

        // The engine reads the template by the same function, so what passes here also runs.
        if (input.type === InputTypeENUM.DATA && refSegments.length > 0) {
          const { error } = readJsonTemplate(parseResult.segments);
          if (error !== undefined) errors.push({ code: 'TEMPLATE_DATA_JSON_INVALID', nodeId: node.id, inputName: input.name, message: error });
        }
      }
    }

    return errors;
  }

  /**
   * What the author should know about a flow that may still be published: steps
   * that no run can ever execute (D26). The rule is the one the engine runs by.
   */
  findWarnings(graph: FlowGraph): FlowGraphWarning[] {
    return findDeadSteps(graph, (componentId) => this.manifestById.get(componentId));
  }

  async validate(graph: FlowGraph, organizationId: string, em: EntityManager): Promise<ValidationError[]> {
    return [...this.validateStructure(graph), ...(await this.validateCompleteness(graph, organizationId, em))];
  }
}

// ----- structural primitives (inlined from the deleted validateFlowGraphStructure) -----

function detectDuplicateNodeIds(graph: FlowGraph): ValidationError[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const n of graph.nodes) {
    if (seen.has(n.id)) dupes.add(n.id);
    seen.add(n.id);
  }
  return [...dupes].map((nodeId) => ({ code: 'DUPLICATE_NODE_ID', nodeId }));
}

function detectDuplicateEdgeIds(graph: FlowGraph): ValidationError[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const e of graph.edges) {
    if (seen.has(e.id)) dupes.add(e.id);
    seen.add(e.id);
  }
  return [...dupes].map((edgeId) => ({ code: 'DUPLICATE_EDGE_ID', edgeId }));
}

function detectDanglingEdges(graph: FlowGraph): ValidationError[] {
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const errors: ValidationError[] = [];
  for (const e of graph.edges) {
    if (!nodeIds.has(e.source)) {
      errors.push({ code: 'EDGE_DANGLING_SOURCE', edgeId: e.id, nodeId: e.source });
    }
    if (!nodeIds.has(e.target)) {
      errors.push({ code: 'EDGE_DANGLING_TARGET', edgeId: e.id, nodeId: e.target });
    }
  }
  return errors;
}

export function detectCycles(graph: FlowGraph): ValidationError[] {
  // Tarjan's SCC; report each non-trivial SCC as a cycle.
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let counter = 0;

  const adj = new Map<string, string[]>();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    if (adj.has(e.source) && adj.has(e.target)) {
      adj.get(e.source)!.push(e.target);
    }
  }

  function strongconnect(v: string): void {
    idx.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      // SCC of size >=2 OR a self-loop is a cycle.
      const hasSelfLoop = (adj.get(v) ?? []).includes(v);
      if (scc.length > 1 || hasSelfLoop) {
        cycles.push(scc);
      }
    }
  }

  for (const n of graph.nodes) {
    if (!idx.has(n.id)) strongconnect(n.id);
  }
  return cycles.map((nodeIds) => ({ code: 'CYCLE_DETECTED', nodeIds }));
}

// ----- per-node input-value validation -----

/**
 * Non-input `node.data` keys the structural pass must NOT flag as UNKNOWN_INPUT.
 *
 * Built from shared-dto's canonical framework-metadata set — `componentId`
 * (manifest discriminator), `componentVersion` (stamped manifest version for the
 * upgrade pipeline, ComponentNodeData §3.4), `errorPolicy` (per-vertex
 * VertexErrorPolicyDTO, validated separately by validateErrorPolicy()) — so this
 * exempt set stays in lockstep with the template blanker / field classifier that
 * own that constant, PLUS two svc-validator-specific reserved keys:
 *   • `config` — per-component config blob, validated separately by
 *     validateComponentConfig(); not part of the shared classifier's set.
 *   • VERTEX_SAMPLE_OUTPUTS_KEY (`__sampleOutputs`) — design-reserved persisted
 *     vertex output samples (VertexOutputSampleDTO[], shipped 2026-07-25). The
 *     IsBoundedFlowGraph DTO boundary permits it and templateFieldClassifier
 *     treats it as first-class (CAPTURED_SAMPLE), but it is NOT a manifest input
 *     on any component — so without this exemption any vertex carrying stored
 *     samples yields UNKNOWN_INPUT → 422 on BOTH save and publish. See the
 *     shared-dto VERTEX_SAMPLE_OUTPUTS_KEY JSDoc, which documents this exemption.
 */
const NON_INPUT_RESERVED_KEYS: ReadonlySet<string> = new Set<string>([...RESERVED_NODE_DATA_KEYS, 'config', VERTEX_SAMPLE_OUTPUTS_KEY]);

function validateInputKeys(node: FlowGraph['nodes'][number], manifest: ComponentManifestDTO): ValidationError[] {
  const errors: ValidationError[] = [];
  const data = (node.data ?? {}) as Record<string, unknown>;
  const inputByName = new Map(manifest.inputs.map((i) => [i.name, i]));

  // Unknown inputs (keys in data not in the manifest), skipping reserved
  // per-node metadata keys (NON_INPUT_RESERVED_KEYS).
  for (const key of Object.keys(data)) {
    if (NON_INPUT_RESERVED_KEYS.has(key)) continue;
    if (!inputByName.has(key)) {
      errors.push({ code: 'UNKNOWN_INPUT', nodeId: node.id, inputName: key });
    }
  }

  return errors;
}

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '';

/** `wired`: the inputs that an edge supplies. The run takes the value of the edge, so the field may be empty. */
function validateInputCompleteness(node: FlowGraph['nodes'][number], manifest: ComponentManifestDTO, wired: WiredInputs): ValidationError[] {
  const errors: ValidationError[] = [];
  const data = (node.data ?? {}) as Record<string, unknown>;

  for (const input of manifest.inputs) {
    if (input.type === InputTypeENUM.HANDLE) continue;
    // Input-level activeWhen skips ALL completeness checks (required-ness AND
    // type-shape) for the inactive branch — the canvas hides the row, the user
    // can't have entered a value, and the runtime won't read it. Matches the
    // semantics of the canvas renderer and prevents stale values left over
    // from a prior `provider` selection from failing validation.
    if (!activeWhenMatches(input.activeWhen, data, manifest.inputs, wired)) continue;
    const value = data[input.name];
    const isMissing = value === undefined || value === '';
    const isRequired = 'required' in input && input.required === true;

    if (isMissing) {
      // Secret inputs are only required at run-time (the runner's inputSchema
      // validates them at execution). Saving a flow without filling in secrets
      // must be allowed so users can configure them after the flow is created.
      const isSecretInput = input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE;
      // An input that was never set shows the default of the manifest, and the run takes it. One
      // that was emptied does neither. (svc-059-08)
      const hasDefault = value === undefined && !isEmpty((input as { value?: unknown }).value);
      if (isRequired && !isSecretInput && !hasDefault && !wired.has(input.name)) {
        errors.push({
          code: 'MISSING_REQUIRED_INPUT',
          nodeId: node.id,
          inputName: input.name,
        });
      }
      continue; // missing-and-not-required: nothing more to check
    }

    // value present — type-shape check
    switch (input.type) {
      case InputTypeENUM.STRING:
      case InputTypeENUM.MULTILINE_STRING:
        if (typeof value !== 'string') {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'string',
          });
        }
        break;
      case InputTypeENUM.SECRET:
      case InputTypeENUM.SECRET_FILE:
        if (typeof value !== 'string') {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'secretRefId',
          });
        }
        break;
      case InputTypeENUM.BOOLEAN:
        if (typeof value !== 'boolean') {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'boolean',
          });
        }
        break;
      case InputTypeENUM.INTEGER:
        if (typeof value !== 'number' || !Number.isInteger(value)) {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'integer',
          });
        }
        break;
      case InputTypeENUM.DROPDOWN:
      case InputTypeENUM.TAB: {
        const allowed = effectiveDropdownAllowed(input, data, manifest.inputs, wired);
        if (allowed === null) break; // loadOptions active — any non-empty string acceptable
        if (!allowed.includes(value as string)) {
          errors.push({
            code: 'INVALID_ENUM_VALUE',
            nodeId: node.id,
            inputName: input.name,
            value: typeof value === 'string' ? value : JSON.stringify(value),
            allowed: [...allowed],
          });
        }
        break;
      }
      case InputTypeENUM.MULTISELECT: {
        const opts = (input as { options: readonly string[] }).options;
        if (!Array.isArray(value)) {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'string[]',
          });
        } else {
          for (const v of value) {
            if (!opts.includes(v as string)) {
              errors.push({
                code: 'INVALID_ENUM_VALUE',
                nodeId: node.id,
                inputName: input.name,
                value: String(v),
                // Copy the manifest's readonly options array (like DROPDOWN/TAB
                // above) so a downstream mutation of `allowed` can't corrupt the
                // process-wide shared manifest.
                allowed: [...opts],
              });
            }
          }
        }
        break;
      }
      case InputTypeENUM.DATA:
        // Any JSON value, as over a wire. The component's own schema decides the
        // shape when the step runs, as in the runner's validateInputValuesAgainstManifest.
        break;
      // HANDLE is filtered out earlier (continue at the top of the loop), so
      // it's already excluded from `input.type` here.
      //
      // The three structured-config inputs below get a SHALLOW shape check only
      // (added 2026-05-31). Their values come from structured canvas controls
      // (CONNECTOR_INSTANCE picker → id string; JSON_SCHEMA builder → object;
      // DATA_MAPPER_CONFIG modal → object), so the check is a no-op for every
      // UI-authored flow — it exists to fail fast at SAVE time on a corrupt /
      // API-authored / hand-edited graph instead of deferring the crash to run
      // time. DEEP semantics are deliberately delegated to the consumer, NOT
      // duplicated here: CONNECTOR_INSTANCE existence + vendor + org-scope are
      // enforced at run time by ctx.connectorInstanceResolver; JSON_SCHEMA
      // well-formedness and DATA_MAPPER_CONFIG structural validity are enforced
      // by the consuming component's build(). Keep in sync with the runtime
      // mirror in runner/src/engine/validateInputValuesAgainstManifest.ts.
      case InputTypeENUM.CONNECTOR_INSTANCE:
        if (typeof value !== 'string') {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'connectorInstanceId',
          });
        }
        break;
      case InputTypeENUM.JSON_SCHEMA:
      case InputTypeENUM.DATA_MAPPER_CONFIG:
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          errors.push({
            code: 'INVALID_TYPE',
            nodeId: node.id,
            inputName: input.name,
            expected: 'object',
          });
        }
        break;
      // TABLE was dropped in C.5 and is not actively used; it carries no
      // value-shape contract, so it is left intentionally unvalidated. The
      // default-less switch keeps switch-exhaustiveness firing if a NEW
      // InputType is added without a deliberate arm here.
      case InputTypeENUM.TABLE:
        break;
    }
  }

  return errors;
}

// ----- edge handle compatibility -----

function validateEdges(graph: FlowGraph, componentNodeIds: ReadonlySet<string>, manifestById: ReadonlyMap<string, ComponentManifestDTO>): ValidationError[] {
  const errors: ValidationError[] = [];
  const nodeById = new Map<string, FlowGraph['nodes'][number]>(graph.nodes.map((n) => [n.id, n]));
  for (const edge of graph.edges) {
    if (!componentNodeIds.has(edge.source) || !componentNodeIds.has(edge.target)) continue;
    const srcNode = nodeById.get(edge.source);
    const tgtNode = nodeById.get(edge.target);
    if (!srcNode || !tgtNode) continue;
    const srcM = manifestById.get((srcNode.data as ComponentNodeData).componentId);
    const tgtM = manifestById.get((tgtNode.data as ComponentNodeData).componentId);
    if (!srcM || !tgtM) continue;

    const out = srcM.outputs.find((o) => o.name === edge.sourceHandle);
    const inp = tgtM.inputs.find((i) => i.name === edge.targetHandle);

    // FlowInputTrigger exposes one source handle per declared input field
    // (data.__inputs[].name) — these are dynamic and not in the static manifest.
    const srcComponentId = (srcNode.data as ComponentNodeData).componentId;
    const isDynamicFlowInputSource =
      !out && srcComponentId === 'generic.flow_input_trigger' && !!(srcNode.data as Record<string, unknown>).__inputs && !!(srcNode.data as { __inputs?: Array<{ name: string }> }).__inputs?.some((f) => f.name === edge.sourceHandle);

    // FlowReturn exposes one target handle per declared output field
    // (data.__fields[].name) — these are dynamic and not in the static manifest.
    const tgtComponentId = (tgtNode.data as ComponentNodeData).componentId;
    const isDynamicFlowReturnTarget = !inp && tgtComponentId === 'core.flow_return' && !!(tgtNode.data as Record<string, unknown>).__fields && !!(tgtNode.data as { __fields?: Array<{ name: string }> }).__fields?.some((f) => f.name === edge.targetHandle);

    if (!out && !isDynamicFlowInputSource) {
      errors.push({
        code: 'UNKNOWN_OUTPUT_HANDLE',
        edgeId: edge.id,
        sourceNodeId: edge.source,
        sourceHandle: String(edge.sourceHandle),
      });
      continue;
    }
    if (!inp && !isDynamicFlowReturnTarget) {
      errors.push({
        code: 'UNKNOWN_INPUT_HANDLE',
        edgeId: edge.id,
        targetNodeId: edge.target,
        targetHandle: String(edge.targetHandle),
      });
      continue;
    }

    // SECRET/SECRET_FILE and noHandle inputs must ALWAYS be rejected when the
    // target resolves to a real manifest input (`inp` defined) — regardless
    // of whether the edge's SOURCE is a dynamic FlowInputTrigger handle. This
    // runs ahead of the dynamic-source carve-out below so a caller-supplied
    // MCP tool argument can never be wired into a secret-typed or noHandle
    // input. A dynamic FlowReturn TARGET has no resolved `inp` (there's no
    // static input definition for a user-declared field, and its runtime
    // type is always plain JSON — see FlowIoTypeENUM, which has no SECRET
    // variant), so it's exempt from this check — there's nothing to inspect.
    if (inp) {
      const inputIsSecret = inp.type === InputTypeENUM.SECRET || inp.type === InputTypeENUM.SECRET_FILE;
      const inputIsNoHandle = 'noHandle' in inp && inp.noHandle === true;
      if (inputIsSecret || inputIsNoHandle) {
        errors.push({
          code: 'INPUT_TYPE_INCOMPATIBLE',
          edgeId: edge.id,
          targetNodeId: edge.target,
          targetHandle: String(edge.targetHandle),
        });
        continue;
      }
    }

    // A dynamic handle carries 'json'. Runtime Zod checks the value, so the detailed
    // type-compatibility check is skipped, but an input that takes no edge at all (a
    // connection, a schema) takes none from here either: the caller of the flow would
    // choose the connection (svc-924-04).
    if (isDynamicFlowInputSource || isDynamicFlowReturnTarget) {
      if (inp && inp.type !== InputTypeENUM.HANDLE && effectiveAcceptsForNonHandleInput(inp.type).length === 0) {
        errors.push({ code: 'HANDLE_TYPE_MISMATCH', edgeId: edge.id, sourceHandleType: 'json', targetAccepts: [] });
      }
      continue;
    }

    // At this point both out and inp are guaranteed defined: any path where
    // either was absent has already continued above.
    const resolvedOut = out!;
    const resolvedInp = inp!;

    // Per-input handle compatibility (spec 2026-05-08).
    const inputIsHandle = resolvedInp.type === InputTypeENUM.HANDLE;

    // Per-input-handle-override pattern (langflow-style): every input has
    // an effective accepts list. DATA outputs default to handleType 'json'
    // so they're wirable to compatible inputs; runtime coerces (see runner
    // gatherInputsForVertex). HANDLE inputs use their declared accepts;
    // non-HANDLE inputs fall back to the per-type table below. SECRET +
    // noHandle are still excluded (handled above).
    const sourceHandleType = resolvedOut.type === 'HANDLE' ? resolvedOut.handleType : (resolvedOut.handleType ?? 'json');

    let accepts: string[];
    if (inputIsHandle) {
      accepts = Array.isArray(resolvedInp.accepts) ? [...resolvedInp.accepts] : [resolvedInp.accepts];
    } else {
      accepts = effectiveAcceptsForNonHandleInput(resolvedInp.type);
    }

    if (!wireTypeSatisfies(sourceHandleType, accepts)) {
      errors.push({
        code: 'HANDLE_TYPE_MISMATCH',
        edgeId: edge.id,
        sourceHandleType,
        targetAccepts: accepts,
      });
    }
    // No further check at edit time — runtime Zod will coerce/fail per-vertex.
  }
  return errors;
}

// ----- secret-ref binding -----

interface BindingSite {
  nodeId: string;
  inputName: string;
  secretRefId: string;
}

async function validateSecretBindings(graph: FlowGraph, manifestById: ReadonlyMap<string, ComponentManifestDTO>, em: EntityManager, organizationId: string): Promise<ValidationError[]> {
  const sites: BindingSite[] = [];
  for (const node of graph.nodes) {
    const componentId = (node.data as ComponentNodeData)?.componentId;
    const manifest = typeof componentId === 'string' ? manifestById.get(componentId) : undefined;
    if (!manifest) continue;
    const data = (node.data ?? {}) as Record<string, unknown>;
    const wired = wiredInputsOf(graph, node.id);
    for (const input of manifest.inputs) {
      if (input.type !== InputTypeENUM.SECRET && input.type !== InputTypeENUM.SECRET_FILE) continue;
      // Skip stale values left behind on inactive (activeWhen-gated) inputs —
      // e.g. an `anthropicApiKey` value preserved in node.data after the user
      // switched provider to openai. The canvas hides the input, runtime won't
      // read it, and the SecretRef itself may have been deleted independently.
      if (!activeWhenMatches(input.activeWhen, data, manifest.inputs, wired)) continue;
      const v = data[input.name];
      if (typeof v === 'string' && v.length > 0) {
        sites.push({ nodeId: node.id, inputName: input.name, secretRefId: v });
      }
    }
  }
  if (sites.length === 0) return [];

  const ids = [...new Set(sites.map((s) => s.secretRefId).filter(isSecretId))];
  // Scope by org at the DB layer: cross-org refs simply don't come back, so
  // they fall through into SECRET_REF_NOT_FOUND below. This both satisfies the
  // MissingOrgFilter guard and avoids leaking the existence of a SecretRef in
  // a different org via a WRONG_ORG diagnostic. (The runner's snapshot-replay
  // path keeps emitting SECRET_REF_WRONG_ORG independently — that one is
  // detecting drift between a saved snapshot and the current SecretRef table.)
  const rows = ids.length > 0 ? await em.find(SecretRef, { where: { secretRefId: In(ids), organizationId } }) : [];
  const rowById = new Map<string, SecretRefRow>(
    rows.map((r) => [
      r.secretRefId,
      {
        secretRefId: r.secretRefId,
        organizationId: r.organizationId,
        isActive: r.isActive,
        vaultPath: r.vaultPath,
      },
    ]),
  );

  const errors: ValidationError[] = [];
  for (const site of sites) {
    const row = rowById.get(site.secretRefId);
    if (!row) {
      errors.push({
        code: 'SECRET_REF_NOT_FOUND',
        nodeId: site.nodeId,
        inputName: site.inputName,
        // Not a typed text: it may be a password, and this goes to logs, to MCP and to Assist. (svc-1033-01)
        secretRefId: isSecretId(site.secretRefId) ? site.secretRefId : '',
      });
      continue;
    }
    if (!row.isActive) {
      errors.push({
        code: 'SECRET_REF_INACTIVE',
        nodeId: site.nodeId,
        inputName: site.inputName,
        secretRefId: site.secretRefId,
      });
    }
  }
  return errors;
}

// ----- per-component config validation -----

/**
 * Map componentId → config class for components whose `node.data.config`
 * payload should be class-validator-checked at the API boundary. Add a new
 * entry whenever a component's config has security-critical or shape
 * constraints that the runner-side parser/validator alone shouldn't be
 * the only barrier.
 */
const CONFIG_CLASS_BY_COMPONENT_ID: ReadonlyMap<string, new () => object> = new Map<string, new () => object>([['core.data-mapper', DataMapperConfigDTO]]);

/**
 * Structural validation of node.data.errorPolicy (VertexErrorPolicyDTO).
 * Types and enum membership only — range clamping is the ENGINE's job
 * (runner src/engine/error-policy.ts), so an out-of-range number saves fine
 * and degrades to the clamped value at run time.
 */
function validateErrorPolicy(node: FlowGraph['nodes'][number]): ValidationError[] {
  const raw = (node.data as Record<string, unknown> | undefined)?.errorPolicy;
  if (raw === undefined) return [];
  const fail = (detail: string): ValidationError[] => [{ code: 'INVALID_ERROR_POLICY', nodeId: node.id, detail }];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail('errorPolicy must be an object');
  const p = raw as Record<string, unknown>;
  if (p.retryOnFail !== undefined && typeof p.retryOnFail !== 'boolean') return fail('retryOnFail must be a boolean');
  if (p.maxTries !== undefined && typeof p.maxTries !== 'number') return fail('maxTries must be a number');
  if (p.waitBetweenTriesMs !== undefined && typeof p.waitBetweenTriesMs !== 'number') return fail('waitBetweenTriesMs must be a number');
  if (p.onError !== undefined && p.onError !== 'stop' && p.onError !== 'continue') return fail("onError must be 'stop' or 'continue'");
  return [];
}

/** The manifest does not say which input is a destination, and this is the only component that has one. */
const ARTIFACT_COMPONENT_ID = 'kineticflux.record_artifact';

/** svc takes no artifact that expires later, and by then the run has uploaded the file (shared-dto-011-02). */
function validateArtifactExpiry(node: FlowGraph['nodes'][number], manifest: ComponentManifestDTO): ValidationError[] {
  if (manifest.componentId !== ARTIFACT_COMPONENT_ID) return [];
  const destination = objectOrJson((node.data as Record<string, unknown> | undefined)?.destination);
  const seconds = destination?.expirySeconds;
  if (seconds === undefined || typeof seconds === 'string') return []; // Not set, or a template: the run knows its value.
  if (Number.isInteger(seconds) && Number(seconds) >= MIN_ARTIFACT_EXPIRY_SECONDS && Number(seconds) <= MAX_ARTIFACT_EXPIRY_SECONDS) return [];
  return [
    {
      code: 'INVALID_COMPONENT_CONFIG',
      nodeId: node.id,
      componentId: manifest.componentId,
      field: 'destination.expirySeconds',
      message: `expirySeconds must be a whole number of seconds from ${MIN_ARTIFACT_EXPIRY_SECONDS} to ${MAX_ARTIFACT_EXPIRY_SECONDS} (30 days)`,
    },
  ];
}

/** The value of a data input: an object, or its JSON as somebody typed it. */
function objectOrJson(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null; // Text with templates in it, or no JSON. That is for the other checks.
    }
  }
  return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
}

function validateComponentConfig(node: FlowGraph['nodes'][number], manifest: ComponentManifestDTO): ValidationError[] {
  const configClass = CONFIG_CLASS_BY_COMPONENT_ID.get(manifest.componentId);
  if (!configClass) return [];

  const configRaw = (node.data as Record<string, unknown>)?.config;
  if (configRaw === undefined || configRaw === null || typeof configRaw !== 'object') {
    return [
      {
        code: 'INVALID_COMPONENT_CONFIG',
        nodeId: node.id,
        componentId: manifest.componentId,
        field: 'config',
        message: 'config object is missing',
      },
    ];
  }

  const instance = plainToInstance(configClass, configRaw);
  const errs = validateSync(instance, { stopAtFirstError: false });
  if (errs.length === 0) return [];

  return flattenClassValidatorErrors(errs).map((flat) => ({
    code: 'INVALID_COMPONENT_CONFIG' as const,
    nodeId: node.id,
    componentId: manifest.componentId,
    field: flat.path,
    message: flat.message,
  }));
}

/** Which paths a run could not read. class-validator only says that one of the list is wrong. */
function unreadableEntries(e: ClassValidationError): string {
  if (!['bindings', 'path', 'sourcePath', 'targetPath', 'scope'].includes(e.property)) return '';
  const entries: unknown[] = Array.isArray(e.value) ? e.value : [e.value];
  const isReadable = (entry: unknown): boolean => typeof entry === 'string' && (e.constraints?.isBindings ? PATH_REGEX : FIELD_REF_REGEX).test(entry);
  return entries
    .filter((entry) => typeof entry === 'string' && (!Array.isArray(e.value) || !isReadable(entry)))
    .slice(0, 5)
    .map((entry) => JSON.stringify(cleanAndCut(entry as string, 512, '…')))
    .join(', ');
}

interface FlatError {
  path: string;
  message: string;
}

/** `owner`: the name of the dynamic field, which a person knows, unlike its number in the path. */
function flattenClassValidatorErrors(errs: ClassValidationError[], parentPath: string[] = [], owner = ''): FlatError[] {
  const out: FlatError[] = [];
  for (const e of errs) {
    const path = [...parentPath, e.property];
    if (e.constraints) {
      const found = unreadableEntries(e);
      const details = [owner && `dynamic field "${owner}"`, found && `found: ${found}`].filter(Boolean).join('; ');
      for (const message of Object.values(e.constraints)) {
        out.push({ path: path.join('.'), message: details ? `${message} (${details})` : message });
      }
    }
    if (e.children && e.children.length > 0) {
      const name = parentPath.at(-1) === 'dynamicFields' ? (e.value as { name?: unknown } | null | undefined)?.name : undefined;
      out.push(...flattenClassValidatorErrors(e.children, path, typeof name === 'string' ? cleanAndCut(name, 128, '…') : owner));
    }
  }
  return out;
}
