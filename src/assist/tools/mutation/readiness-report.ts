import { activeWhenMatches, wiredInputsOf } from '../../../flows/services/activeInputs.js';
import { z } from 'zod';
import type { FlowEdge, FlowNode } from '@kineticflux/shared-dto';
import type { ReadinessError } from '../../../flows/services/flow.service.js';
import { buildSetupChecklist } from './setup-checklist.js';
import { isTriggerComponentId } from '../trigger/trigger-catalog.js';

export const ReadinessSetupItemSchema = z.object({
  vertexId: z.string(),
  componentId: z.string(),
  displayName: z.string(),
  missingSecrets: z.array(z.object({ name: z.string(), label: z.string() })),
  missingConnector: z.object({ vendor: z.string() }).optional(),
  missingFields: z.array(z.object({ name: z.string(), label: z.string() })),
});
export const ReadinessIssueSchema = z.object({
  bucket: z.enum(['config', 'graph', 'runnability']),
  code: z.string(),
  vertexId: z.string().optional(),
  displayName: z.string().optional(),
  field: z.string().optional(),
  detail: z.string(),
});
export const ReadinessReportSchema = z.object({
  ready: z.boolean(),
  setupNeeded: z.array(ReadinessSetupItemSchema),
  issues: z.array(ReadinessIssueSchema),
  summary: z.string(),
});
export type ReadinessReport = z.infer<typeof ReadinessReportSchema>;
type ReadinessSetupItem = z.infer<typeof ReadinessSetupItemSchema>;
type ReadinessIssue = z.infer<typeof ReadinessIssueSchema>;

interface ScanInput {
  name: string;
  type: string;
  required?: boolean;
  displayName?: string;
  vendor?: string;
  activeWhen?: Record<string, string | number | boolean>;
}
interface ScanManifest {
  componentId: string;
  displayName: string;
  inputs: ScanInput[];
}
interface ComponentsLike {
  listManifests: () => ScanManifest[];
}
interface ReadinessGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** Heuristic, forward-compatible bucketing (spec §5). */
function bucketFor(code: string): 'setup' | 'config' | 'graph' {
  if (code === 'MISSING_REQUIRED_INPUT') return 'setup';
  if (code === 'COMPONENT_UPGRADE' || code === 'INVALID_TYPE' || code === 'INVALID_ENUM_VALUE' || code.startsWith('TEMPLATE_') || code.startsWith('TIER_') || code.startsWith('SECRET_')) return 'config';
  return 'graph';
}

export function buildReadinessReport(graph: ReadinessGraph, components: ComponentsLike, validationErrors: readonly ReadinessError[]): ReadinessReport {
  const manifests = components.listManifests();
  const manifestByComponentId = new Map(manifests.map((m) => [m.componentId, m]));
  const componentIdByVertex = new Map<string, string>();
  for (const n of graph.nodes) {
    const cid = (n.data as Record<string, unknown>)?.componentId;
    if (typeof cid === 'string') componentIdByVertex.set(n.id, cid);
  }
  const displayNameForVertex = (vertexId: string): string | undefined => {
    const cid = componentIdByVertex.get(vertexId);
    return cid ? manifestByComponentId.get(cid)?.displayName : undefined;
  };

  // 1. Seed setupNeeded from buildSetupChecklist (secrets + connectors).
  const setupByVertex = new Map<string, ReadinessSetupItem>();
  for (const item of buildSetupChecklist(graph, components)) {
    setupByVertex.set(item.vertexId, {
      vertexId: item.vertexId,
      componentId: item.componentId,
      displayName: item.displayName,
      missingSecrets: item.missingSecrets,
      missingFields: [],
      ...(item.missingConnector ? { missingConnector: item.missingConnector } : {}),
    });
  }

  // 2. Bucket validation errors.
  const issues: ReadinessIssue[] = [];
  for (const err of validationErrors) {
    const bucket = bucketFor(err.code);
    if (bucket === 'setup') {
      const e = err as { nodeId: string; inputName: string };
      const cid = componentIdByVertex.get(e.nodeId);
      const manifest = cid ? manifestByComponentId.get(cid) : undefined;
      const input = manifest?.inputs.find((i) => i.name === e.inputName);
      const label = input?.displayName ?? e.inputName;
      let entry = setupByVertex.get(e.nodeId);
      if (!entry) {
        entry = { vertexId: e.nodeId, componentId: cid ?? '', displayName: manifest?.displayName ?? cid ?? e.nodeId, missingSecrets: [], missingFields: [] };
        setupByVertex.set(e.nodeId, entry);
      }
      entry.missingFields.push({ name: e.inputName, label });
      continue;
    }
    const vertexId = 'nodeId' in err ? (err as { nodeId: string }).nodeId : undefined;
    const displayName = vertexId ? displayNameForVertex(vertexId) : undefined;
    issues.push({
      bucket,
      code: err.code,
      ...(vertexId ? { vertexId } : {}),
      ...(displayName ? { displayName } : {}),
      ...('inputName' in err ? { field: (err as { inputName: string }).inputName } : {}),
      detail: describeValidationError(err, displayName),
    });
  }

  // 3. Runnability.
  const triggerCount = graph.nodes.filter((n) => {
    const cid = (n.data as Record<string, unknown>)?.componentId;
    return typeof cid === 'string' && isTriggerComponentId(cid);
  }).length;
  if (triggerCount === 0) {
    issues.push({ bucket: 'runnability', code: 'NO_TRIGGER', detail: "This flow has no runnable trigger. Add a webhook or manual trigger. (Schedule/queue triggers aren't runnable yet.)" });
  } else if (triggerCount > 1) {
    issues.push({ bucket: 'runnability', code: 'MULTIPLE_TRIGGERS', detail: `This flow has ${triggerCount} triggers; it can have only one. Remove the extra trigger(s).` });
  }

  // Callable-flow wiring: a flow_return with no inbound edge returns nothing.
  for (const n of graph.nodes) {
    if ((n.data as Record<string, unknown>)?.componentId !== 'core.flow_return') continue;
    const hasInbound = graph.edges.some((e) => e.target === n.id);
    if (!hasInbound) {
      const displayName = displayNameForVertex(n.id);
      issues.push({
        bucket: 'graph',
        code: 'FLOW_RETURN_NOT_WIRED',
        vertexId: n.id,
        ...(displayName ? { displayName } : {}),
        detail: 'The Return node has no incoming connection, so the flow would return nothing. Connect each declared output’s producing step into it (e.g. wire the step’s output to core.flow_return.<field>).',
      });
    }
  }

  // Config-population: a required field that is SET but semantically empty does
  // nothing at run time (e.g. add_node seeds data-mapper with mappings: []).
  // MISSING_REQUIRED_INPUT owns undefined/''; this owns set-but-empty.
  const SKIP_TYPES = new Set(['HANDLE', 'SECRET', 'SECRET_FILE', 'CONNECTOR_INSTANCE', 'TAB']);
  const isSetButEmpty = (value: unknown, inputType: string): boolean => {
    if (value === undefined || value === '') return false; // MISSING_REQUIRED_INPUT's territory
    if (typeof value === 'string') return value.trim() === '';
    if (Array.isArray(value)) return value.length === 0;
    if (inputType === 'DATA_MAPPER_CONFIG' && value !== null && typeof value === 'object') {
      const mappings = (value as { mappings?: unknown }).mappings;
      return !Array.isArray(mappings) || mappings.length === 0;
    }
    if (value !== null && typeof value === 'object') return Object.keys(value).length === 0;
    return false;
  };
  for (const n of graph.nodes) {
    const data = (n.data ?? {}) as Record<string, unknown>;
    const manifest = typeof data.componentId === 'string' ? manifestByComponentId.get(data.componentId) : undefined;
    if (!manifest) continue;
    const wired = wiredInputsOf(graph, n.id);
    for (const input of manifest.inputs) {
      if (input.required !== true || SKIP_TYPES.has(input.type) || !activeWhenMatches(input.activeWhen, data, manifest.inputs, wired)) continue;
      if (!isSetButEmpty(data[input.name], input.type)) continue;
      issues.push({
        bucket: 'config',
        code: 'EMPTY_REQUIRED_CONFIG',
        vertexId: n.id,
        ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
        field: input.name,
        detail: `Required field "${input.name}" on "${manifest.displayName}" is set but empty — the step would do nothing at run time. Fill it (via set_field_value) before treating the flow as complete.`,
      });
    }
  }

  const setupNeeded = [...setupByVertex.values()];
  const ready = setupNeeded.length === 0 && issues.length === 0;
  return { ready, setupNeeded, issues, summary: summarize(setupNeeded, issues) };
}

function describeValidationError(err: ReadinessError, displayName?: string): string {
  const where = displayName ? ` on "${displayName}"` : '';
  switch (err.code) {
    case 'COMPONENT_UPGRADE':
    case 'TIER_NOT_AVAILABLE':
    case 'TIER_STATIC_CAPABILITY_MISS':
      return err.message;
    case 'INVALID_ENUM_VALUE':
      return `Field "${err.inputName}"${where} has invalid value "${err.value}". Allowed: [${err.allowed.join(', ')}].`;
    case 'INVALID_TYPE':
      return `Field "${err.inputName}"${where} has the wrong type (expected ${err.expected}).`;
    case 'MISSING_REQUIRED_INPUT':
      return `Required field "${err.inputName}"${where} is not set.`;
    case 'SECRET_REF_NOT_FOUND':
      return `The secret bound to "${err.inputName}"${where} no longer exists. Re-enter it.`;
    case 'SECRET_REF_INACTIVE':
      return `The secret bound to "${err.inputName}"${where} is inactive. Re-enter it.`;
    case 'TEMPLATE_PARSE_ERROR':
      return `Template expression in "${err.inputName}"${where} is invalid: ${err.message}.`;
    case 'TEMPLATE_DATA_JSON_INVALID':
      return `The JSON around the variables in "${err.inputName}"${where} is invalid: ${err.message}.`;
    case 'TEMPLATE_UNKNOWN_NODE_REF':
      return `Template in "${err.inputName}"${where} references an unknown step (${err.referencedNodeId}).`;
    case 'TEMPLATE_UNREACHABLE_NODE':
      return `Template in "${err.inputName}"${where} references a step (${err.referencedNodeId}) that doesn't run before this one.`;
    case 'TEMPLATE_UNKNOWN_PATH':
      return `Template in "${err.inputName}"${where} references an unknown output "${err.path}" on step ${err.referencedNodeId}.`;
    case 'CYCLE_DETECTED':
      return `The flow has a cycle: ${err.nodeIds.join(' → ')}. Remove an edge to break it.`;
    case 'EDGE_DANGLING_SOURCE':
    case 'EDGE_DANGLING_TARGET':
      return `Edge ${err.edgeId} connects to a missing node (${err.nodeId}). Remove or reconnect it.`;
    case 'UNKNOWN_OUTPUT_HANDLE':
      return `Edge ${err.edgeId} uses an unknown output "${err.sourceHandle}". Reconnect it.`;
    case 'UNKNOWN_INPUT_HANDLE':
      return `Edge ${err.edgeId} uses an unknown input "${err.targetHandle}". Reconnect it.`;
    case 'HANDLE_TYPE_MISMATCH':
      return `Edge ${err.edgeId} wires incompatible handle types (${err.sourceHandleType} → [${err.targetAccepts.join(', ')}]).`;
    case 'INPUT_TYPE_INCOMPATIBLE':
      return `Edge ${err.edgeId} targets input "${err.targetHandle}", which can't accept a wired connection.`;
    case 'UNKNOWN_COMPONENT_ID':
      return `Step ${err.nodeId} uses an unknown component "${err.componentId}".`;
    case 'UNKNOWN_INPUT':
      return `Step ${err.nodeId} has an unknown field "${err.inputName}".`;
    case 'INVALID_COMPONENT_CONFIG':
      return `Step ${err.nodeId} has invalid config (${err.field}: ${err.message}).`;
    default:
      return `${err.code}${'inputName' in err ? ` (field ${(err as { inputName: string }).inputName})` : ''}.`;
  }
}

function summarize(setupNeeded: ReadinessSetupItem[], issues: ReadinessIssue[]): string {
  if (setupNeeded.length === 0 && issues.length === 0) return 'Flow is ready to run.';
  const parts: string[] = [];
  if (setupNeeded.length > 0) parts.push(`${setupNeeded.length} component${setupNeeded.length === 1 ? '' : 's'} need setup`);
  const config = issues.filter((i) => i.bucket === 'config').length;
  const graph = issues.filter((i) => i.bucket === 'graph').length;
  if (config > 0) parts.push(`${config} configuration issue${config === 1 ? '' : 's'}`);
  if (graph > 0) parts.push(`${graph} graph issue${graph === 1 ? '' : 's'}`);
  for (const r of issues.filter((i) => i.bucket === 'runnability')) parts.push(r.code === 'NO_TRIGGER' ? 'no trigger' : 'too many triggers');
  return `${parts.join('; ')}.`;
}
