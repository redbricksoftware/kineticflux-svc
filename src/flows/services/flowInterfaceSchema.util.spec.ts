import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { deriveFlowInputSchema, evaluateFlowToolEligibility } from './flowInterfaceSchema.util.js';

function iface(overrides: Partial<FlowInterfaceDTO> = {}): FlowInterfaceDTO {
  return { inputs: [], outputs: [], hash: 'h', callable: true, ...overrides };
}

describe('deriveFlowInputSchema', () => {
  it('derives both the Zod schema and the JSON Schema for a valid interface', () => {
    const derived = deriveFlowInputSchema(iface({ inputs: [{ name: 'associateOid', type: FlowIoTypeENUM.STRING, required: true }] }));

    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.jsonSchema).toMatchObject({ type: 'object', properties: { associateOid: { type: 'string' } } });
    expect(derived.zod.safeParse({ associateOid: 'x' }).success).toBe(true);
  });

  it('accepts a lowercase alias type — those are legitimately in the vocabulary', () => {
    const derived = deriveFlowInputSchema(iface({ inputs: [{ name: 'count', type: 'int' as unknown as FlowIoTypeENUM, required: false }] }));

    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(derived.jsonSchema).toMatchObject({ properties: { count: { type: 'number' } } });
  });

  it.each([
    ['a type outside the vocabulary', [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }], 'bogus'],
    ['an ENUM field with no enumValues', [{ name: 'choice', type: FlowIoTypeENUM.ENUM, required: true }], 'choice'],
  ])('reports %s as underivable, naming the field, instead of throwing', (_label, inputs, fieldName) => {
    const derived = deriveFlowInputSchema(iface({ inputs }));

    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.detail).toContain(fieldName);
  });

  it('caps the detail so an unbounded stamped `type` cannot be echoed back whole', () => {
    const derived = deriveFlowInputSchema(iface({ inputs: [{ name: 'f', type: 'x'.repeat(5000) as unknown as FlowIoTypeENUM, required: true }] }));

    expect(derived.ok).toBe(false);
    if (derived.ok) return;
    expect(derived.detail.length).toBeLessThanOrEqual(200);
  });

  it('treats a missing inputs array as an empty one', () => {
    expect(deriveFlowInputSchema({ inputs: undefined as unknown as FlowInterfaceDTO['inputs'] }).ok).toBe(true);
  });
});

describe('evaluateFlowToolEligibility', () => {
  it('NOT_PUBLISHED when the flow has no published version', () => {
    expect(evaluateFlowToolEligibility({ publishedVersionId: null, isActive: true }, undefined)).toEqual({ eligible: false, reason: 'NOT_PUBLISHED' });
  });

  it.each([
    ['the published version row is missing', undefined],
    ['the version has no stamped interface', { flowInterface: null }],
    ['the interface is not callable', { flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }],
  ])('NOT_CALLABLE when %s', (_label, version) => {
    expect(evaluateFlowToolEligibility({ publishedVersionId: 'v1', isActive: true }, version as { flowInterface?: FlowInterfaceDTO | null })).toEqual({ eligible: false, reason: 'NOT_CALLABLE' });
  });

  it('FLOW_DISABLED when the flow is switched off, though it could run otherwise (svc-064-01)', () => {
    expect(evaluateFlowToolEligibility({ publishedVersionId: 'v1', isActive: false }, { flowInterface: iface({ inputs: [] }) })).toEqual({ eligible: false, reason: 'FLOW_DISABLED' });
  });

  it('SCHEMA_UNDERIVABLE when a callable interface no longer derives', () => {
    const verdict = evaluateFlowToolEligibility({ publishedVersionId: 'v1', isActive: true }, { flowInterface: iface({ inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }] }) });

    expect(verdict.eligible).toBe(false);
    if (verdict.eligible) return;
    expect(verdict.reason).toBe('SCHEMA_UNDERIVABLE');
    expect(verdict.detail).toContain('bogus');
  });

  it('eligible flows carry the derived input schema, so callers never re-derive it', () => {
    const verdict = evaluateFlowToolEligibility({ publishedVersionId: 'v1', isActive: true }, { flowInterface: iface({ inputs: [{ name: 'name', type: FlowIoTypeENUM.STRING, required: true }] }) });

    expect(verdict.eligible).toBe(true);
    if (!verdict.eligible) return;
    expect(verdict.publishedVersionId).toBe('v1');
    expect(verdict.inputSchema).toMatchObject({ type: 'object', properties: { name: { type: 'string' } } });
  });

  it('reports NOT_PUBLISHED ahead of any interface problem', () => {
    // Order matters for the admin-facing message: "publish it" is the actionable
    // instruction, not "your field type is wrong on a version nobody runs".
    const verdict = evaluateFlowToolEligibility({ publishedVersionId: null, isActive: true }, { flowInterface: iface({ inputs: [{ name: 'bogus', type: 'banana' as unknown as FlowIoTypeENUM, required: true }] }) });

    expect(verdict).toEqual({ eligible: false, reason: 'NOT_PUBLISHED' });
  });
});
