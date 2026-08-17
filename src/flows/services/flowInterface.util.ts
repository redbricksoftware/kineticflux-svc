import { createHash } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import type { FlowGraph, FlowNode, FlowInterfaceDTO, FlowIoFieldDTO } from '@kineticflux/shared-dto';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto';
import { normalizeFlowIoType, safeFlowIoTypeString } from '@kineticflux/shared-dto/utils/flowIoToZod';

const FLOW_INPUT_TRIGGER_ID = 'generic.flow_input_trigger';
const FLOW_RETURN_ID = 'core.flow_return';
export const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

export const RESERVED_NAMES = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  'toLocaleString',
  'propertyIsEnumerable',
]);

/** name/duplicate/enum-missing all share this shape — rejected against a known field. */
type FieldValidationError = {
  code: 'FLOW_INTERFACE_INVALID_FIELD_NAME' | 'FLOW_INTERFACE_DUPLICATE_FIELD' | 'FLOW_INTERFACE_ENUM_MISSING_VALUES';
  nodeId: string;
  fieldName: string;
};

/** A rejected declared `type` additionally carries the raw value and the allowed vocabulary. */
type FieldTypeValidationError = {
  code: 'FLOW_INTERFACE_INVALID_FIELD_TYPE';
  nodeId: string;
  fieldName: string;
  /** the rejected raw type, truncated (user/model-supplied). */
  value?: string;
  /** the canonical types the caller may use instead. */
  allowed?: string[];
};

/** computeFlowInterface's own multiple-triggers throw — no fieldName, it isn't a field error. */
type MultipleTriggersValidationError = {
  code: 'FLOW_INTERFACE_MULTIPLE_TRIGGERS';
  nodeId: string;
};

type InterfaceValidationError = FieldValidationError | FieldTypeValidationError | MultipleTriggersValidationError;

/** Max chars of a rejected field name or field-type value echoed back in a 422 — both are user/model-supplied. */
const MAX_ERROR_VALUE_LEN = 100;
const ALLOWED_FLOW_IO_TYPES: string[] = Object.values(FlowIoTypeENUM);

/**
 * The same vocabulary as `allowed`, as PROSE (FLOWIO-TYPES review). The per-entry
 * `value`/`allowed` keys above serve machine consumers (web renders them into the
 * field error); this string serves the consumers that only ever see a message —
 * a human reading the 422, and Assist, whose describeFlowPersistError rendering
 * summarizes codes and never reaches into the entries. Without it a rejected type
 * makes the next attempt a guess, which matters because Assist authors `__inputs`
 * via set_field_value and plausibly emits `date` / `any` / `str`.
 *
 * Derived from ALLOWED_FLOW_IO_TYPES so it cannot drift from FlowIoTypeENUM. The
 * aliases are listed literally — they live in shared-dto's normalizer, not here.
 */
export const FLOW_IO_TYPE_VOCABULARY_HINT = `field \`type\` must be one of ${ALLOWED_FLOW_IO_TYPES.join(', ')} (the aliases text/int/integer/float/bool/json/list are also accepted, case-insensitively)`;

function componentId(node: FlowNode): string {
  const raw = (node.data as Record<string, unknown>)?.componentId;
  return typeof raw === 'string' ? raw : '';
}

/**
 * The vertex id of the graph's FlowInputTrigger, or null when the flow has none.
 * A callable flow has exactly one (computeFlowInterface rejects >1), so this
 * returns the first match. Used at enqueue time to key a callable run's inputs
 * under the trigger vertex id, so the executor's strict `rootInputs[vertex.id]`
 * lookup seeds the trigger — the same vertex-keyed shape webhook/schedule triggers
 * already use.
 */
export function findFlowInputTriggerVertexId(graph: FlowGraph): string | null {
  const trigger = graph.nodes.find((n) => componentId(n) === FLOW_INPUT_TRIGGER_ID);
  return trigger ? trigger.id : null;
}

/** Safely stringify a hostile/non-string rejected field name for a 422 payload — mirrors shared-dto's safeFlowIoTypeString. */
function safeFieldNameString(name: unknown): string {
  return typeof name === 'string' ? name : Object.prototype.toString.call(name);
}

function normalizeFields(raw: unknown, nodeId: string): FlowIoFieldDTO[] {
  const arr = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const errors: InterfaceValidationError[] = [];
  const out: FlowIoFieldDTO[] = [];
  for (const item of arr) {
    const f = item as FlowIoFieldDTO;
    // Validate the name is a STRING before any regex/coercion touches it. Mirrors the
    // type path's hardening: a hostile non-stringifiable name (e.g. {toString:1,
    // valueOf:2}) would otherwise throw INSIDE NAME_RE.test()/String() below — an
    // uncaught TypeError outside this function's try/catch, i.e. a 500 instead of the
    // documented 422. A boolean/number name would also coerce past NAME_RE
    // ("true" matches) and get stored as a non-string `name`, later crashing
    // hashInterface's a.name.localeCompare(b.name). The typeof guard short-circuits
    // both before either regex or coercion runs.
    const rawName: unknown = f?.name;
    if (typeof rawName !== 'string' || !NAME_RE.test(rawName) || RESERVED_NAMES.has(rawName)) {
      errors.push({ code: 'FLOW_INTERFACE_INVALID_FIELD_NAME', nodeId, fieldName: safeFieldNameString(rawName).slice(0, MAX_ERROR_VALUE_LEN) });
    } else if (seen.has(rawName)) {
      errors.push({ code: 'FLOW_INTERFACE_DUPLICATE_FIELD', nodeId, fieldName: rawName });
    } else {
      // Normalize the declared type into a FlowIoTypeENUM member so the STAMPED interface
      // carries the canonical (uppercase) value — never a lowercase/alias that later reads
      // as an unknown type and degrades validation to z.unknown() (FLOWIO-TYPES). Normalize
      // BEFORE the ENUM check so a lowercase 'enum' still reaches the enumValues validation.
      let normalizedType: FlowIoTypeENUM;
      try {
        normalizedType = normalizeFlowIoType(f.type, rawName);
      } catch {
        errors.push({
          code: 'FLOW_INTERFACE_INVALID_FIELD_TYPE',
          nodeId,
          fieldName: rawName,
          value: safeFlowIoTypeString(f.type).slice(0, MAX_ERROR_VALUE_LEN),
          allowed: ALLOWED_FLOW_IO_TYPES,
        });
        continue;
      }
      if (normalizedType === FlowIoTypeENUM.ENUM && (!Array.isArray(f.enumValues) || f.enumValues.length === 0 || !f.enumValues.every((v) => typeof v === 'string' && v.length > 0))) {
        errors.push({ code: 'FLOW_INTERFACE_ENUM_MISSING_VALUES', nodeId, fieldName: rawName });
      } else {
        seen.add(rawName);
        out.push({
          name: rawName,
          type: normalizedType,
          required: Boolean(f.required),
          ...(f.description !== undefined ? { description: f.description } : {}),
          ...(f.default !== undefined ? { default: f.default } : {}),
          ...(f.enumValues !== undefined ? { enumValues: f.enumValues } : {}),
        });
      }
    }
  }
  if (errors.length) {
    const hasInvalidType = errors.some((e) => e.code === 'FLOW_INTERFACE_INVALID_FIELD_TYPE');
    throw new UnprocessableEntityException({
      message: hasInvalidType ? `Flow interface invalid — ${FLOW_IO_TYPE_VOCABULARY_HINT}` : 'Flow interface invalid',
      errors,
    });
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
  const triggers = graph.nodes.filter((n) => componentId(n) === FLOW_INPUT_TRIGGER_ID);
  if (triggers.length > 1) {
    const errors: MultipleTriggersValidationError[] = triggers.slice(1).map((n) => ({ code: 'FLOW_INTERFACE_MULTIPLE_TRIGGERS', nodeId: n.id }));
    throw new UnprocessableEntityException({
      message: 'Flow interface invalid',
      errors,
    });
  }
  const trigger = triggers[0];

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
    inputs: [...inputs],
    outputs: [...outputs],
    hash: hashInterface(inputs, outputs),
    callable: true,
  };

  // Rewrite the trigger's own __inputs/__outputs to the normalized (canonical-type)
  // values too — web's run dialogs (useFlowTypedInputs et al.) read this raw array
  // directly, so a legacy lowercase/alias type must be healed here, not just in the
  // returned `interface` (Important #1, task-5-report.md). Also stamp the read-only
  // __fields mirror onto every FlowReturn node, single source of truth for the
  // declared outputs without re-scanning the trigger node on every access.
  //
  // Each stamped location gets its OWN fresh array copy ([...inputs]/[...outputs])
  // rather than sharing one array reference across `interface`, the trigger node,
  // and every FlowReturn node — otherwise an in-place mutation by one consumer
  // (e.g. an array sort) would silently leak into the others (FLOWIO-TYPES review).
  const nodes = graph.nodes.map((n) => {
    if (n.id === trigger.id) {
      return { ...n, data: { ...(n.data as Record<string, unknown>), __inputs: [...inputs], __outputs: [...outputs] } };
    }
    return componentId(n) === FLOW_RETURN_ID ? { ...n, data: { ...(n.data as Record<string, unknown>), __fields: [...outputs] } } : n;
  });

  return { interface: iface, normalizedData: { ...graph, nodes } };
}
