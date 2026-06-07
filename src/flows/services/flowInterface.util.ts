import { createHash } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import type { FlowGraph, FlowNode, FlowInterfaceDTO, FlowIoFieldDTO } from '@kineticflux/shared-dto';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto';

const FLOW_INPUT_TRIGGER_ID = 'generic.flow_input_trigger';
const FLOW_RETURN_ID = 'core.flow_return';
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

type InterfaceValidationError = {
  code: 'FLOW_INTERFACE_INVALID_FIELD_NAME' | 'FLOW_INTERFACE_DUPLICATE_FIELD' | 'FLOW_INTERFACE_ENUM_MISSING_VALUES';
  nodeId: string;
  fieldName: string;
};

function componentId(node: FlowNode): string {
  return String((node.data as Record<string, unknown>)?.componentId ?? '');
}

function normalizeFields(raw: unknown, nodeId: string): FlowIoFieldDTO[] {
  const arr = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const errors: InterfaceValidationError[] = [];
  const out: FlowIoFieldDTO[] = [];
  for (const item of arr) {
    const f = item as FlowIoFieldDTO;
    if (!NAME_RE.test(f?.name ?? '')) {
      errors.push({ code: 'FLOW_INTERFACE_INVALID_FIELD_NAME', nodeId, fieldName: String(f?.name) });
    } else if (seen.has(f.name)) {
      errors.push({ code: 'FLOW_INTERFACE_DUPLICATE_FIELD', nodeId, fieldName: f.name });
    } else if (f.type === FlowIoTypeENUM.ENUM && (!Array.isArray(f.enumValues) || f.enumValues.length === 0)) {
      errors.push({ code: 'FLOW_INTERFACE_ENUM_MISSING_VALUES', nodeId, fieldName: f.name });
    } else {
      seen.add(f.name);
      out.push({
        name: f.name,
        type: f.type,
        required: Boolean(f.required),
        ...(f.description !== undefined ? { description: f.description } : {}),
        ...(f.default !== undefined ? { default: f.default } : {}),
        ...(f.enumValues !== undefined ? { enumValues: f.enumValues } : {}),
      });
    }
  }
  if (errors.length) {
    throw new UnprocessableEntityException({ message: 'Flow interface invalid', errors });
  }
  return out;
}

function hashInterface(inputs: FlowIoFieldDTO[], outputs: FlowIoFieldDTO[]): string {
  const canon = JSON.stringify({
    inputs: [...inputs].sort((a, b) => a.name.localeCompare(b.name)),
    outputs: [...outputs].sort((a, b) => a.name.localeCompare(b.name)),
  });
  return createHash('sha256').update(canon).digest('hex');
}

export function computeFlowInterface(graph: FlowGraph): { interface: FlowInterfaceDTO; normalizedData: FlowGraph } {
  const trigger = graph.nodes.find((n) => componentId(n) === FLOW_INPUT_TRIGGER_ID);

  if (!trigger) {
    const emptyInterface = {
      inputs: [],
      outputs: [],
      hash: hashInterface([], []),
      callable: false,
    } as FlowInterfaceDTO;
    return { interface: emptyInterface, normalizedData: graph };
  }

  const td = trigger.data as Record<string, unknown>;
  const inputs = normalizeFields(td.__inputs, trigger.id);
  const outputs = normalizeFields(td.__outputs, trigger.id);

  const iface: FlowInterfaceDTO = {
    inputs,
    outputs,
    hash: hashInterface(inputs, outputs),
    callable: true,
  } as FlowInterfaceDTO;

  // Stamp the read-only __fields mirror onto every FlowReturn node.
  // This gives the runtime (and svc) a single source of truth for the
  // declared outputs without re-scanning the trigger node on every access.
  const nodes = graph.nodes.map((n) =>
    componentId(n) === FLOW_RETURN_ID
      ? { ...n, data: { ...(n.data as Record<string, unknown>), __fields: outputs } }
      : n,
  );

  return { interface: iface, normalizedData: { ...graph, nodes } };
}
