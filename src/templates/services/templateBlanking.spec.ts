import type { FlowNode } from '@kineticflux/shared-dto';
import { applyBlanking } from './templateBlanking.js';

function makeNode(id: string, fields: Record<string, unknown>): FlowNode {
  return {
    id,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { node: { template: fields } },
  };
}

/** Typed accessor for template field values; avoids unsafe `any` in assertions. */
function getFieldValue(out: FlowNode[], nodeId: string, fieldName: string): unknown {
  const node = out.find((n) => n.id === nodeId);
  const tpl = (node?.data as { node?: { template?: Record<string, unknown> } } | undefined)?.node?.template;
  const fcfg = tpl?.[fieldName];
  return (fcfg as { value?: unknown } | undefined)?.value;
}

describe('applyBlanking', () => {
  it('always blanks password=true fields regardless of client list', () => {
    const nodes = [makeNode('n1', { secret: { password: true, value: 'hunter2' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'secret')).toBe('');
  });

  it('blanks fields the client opted into', () => {
    const nodes = [makeNode('n1', { url: { value: 'https://example.com' } })];
    const out = applyBlanking(nodes, [{ nodeId: 'n1', fieldName: 'url' }]);
    expect(getFieldValue(out, 'n1', 'url')).toBe('');
  });

  it('leaves unrelated fields alone', () => {
    const nodes = [makeNode('n1', { msg: { value: 'hello' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'msg')).toBe('hello');
  });

  it('does not mutate the input', () => {
    const nodes = [makeNode('n1', { secret: { password: true, value: 'hunter2' } })];
    applyBlanking(nodes, []);
    expect(getFieldValue(nodes, 'n1', 'secret')).toBe('hunter2');
  });

  it('silently no-ops when blanked field references a missing node or field', () => {
    const nodes = [makeNode('n1', { url: { value: 'x' } })];
    const out = applyBlanking(nodes, [
      { nodeId: 'missing', fieldName: 'whatever' },
      { nodeId: 'n1', fieldName: 'missing' },
    ]);
    expect(getFieldValue(out, 'n1', 'url')).toBe('x');
  });

  it('handles non-object field values without throwing', () => {
    const nodes = [makeNode('n1', { flag: true, count: 3 })];
    const out = applyBlanking(nodes, []);
    expect(out[0].data).toEqual(nodes[0].data);
  });

  it('handles nodes with no template gracefully', () => {
    // Node with data that has no `node` key — applyBlanking should pass it through unchanged.
    const nodes = [makeNode('n1', {})];
    nodes[0].data = {};
    const out = applyBlanking(nodes, []);
    expect(out[0].data).toEqual({});
  });
});

// ── web-18-F1: svc-authoritative secret blanking ────────────────────────────
// svc must re-derive the secret set server-side, regardless of the client's
// blankedFields list. An empty blankedFields must still blank ALL secret fields.
describe('applyBlanking — server-authoritative secret detection (web-18-F1)', () => {
  it('blanks _input_type=SecretStrInput fields even when blankedFields is empty', () => {
    const nodes = [makeNode('n1', { apiKey: { _input_type: 'SecretStrInput', value: 'sk-secret' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'apiKey')).toBe('');
  });

  it('blanks _input_type=TextFileSecretInput fields even when blankedFields is empty', () => {
    const nodes = [makeNode('n1', { cert: { _input_type: 'TextFileSecretInput', value: '-----BEGIN CERT-----' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'cert')).toBe('');
  });

  it('blanks _input_type=MultilineSecretInput fields even when blankedFields is empty', () => {
    const nodes = [makeNode('n1', { pem: { _input_type: 'MultilineSecretInput', value: '-----BEGIN PRIVATE KEY-----' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'pem')).toBe('');
  });

  it('blanks __secretref_-prefixed values even when blankedFields is empty', () => {
    const nodes = [makeNode('n1', { token: { value: '__secretref_org:my-vault-ref' } })];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'token')).toBe('');
  });

  it('blanks a secret nested inside a structured object value (recursive scan)', () => {
    // HTTP-headers-style field: value is an object, one of whose leaf values starts with __secretref_
    const nodes = [
      makeNode('n1', {
        headers: {
          value: {
            Authorization: '__secretref_org:bearer-token',
            'Content-Type': 'application/json',
          },
        },
      }),
    ];
    const out = applyBlanking(nodes, []);
    // The entire `headers` field.value must be blanked when any nested value is secret
    expect(getFieldValue(out, 'n1', 'headers')).toBe('');
  });

  it('blanks a secret nested inside an array value (recursive scan)', () => {
    // If value is an array and any string element starts with __secretref_, blank the field
    const nodes = [
      makeNode('n1', {
        tokens: {
          value: ['__secretref_org:tok1', 'plain-value'],
        },
      }),
    ];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'tokens')).toBe('');
  });

  it('does NOT blank a structured value that contains no secret leaves', () => {
    const nodes = [
      makeNode('n1', {
        headers: {
          value: {
            'Content-Type': 'application/json',
            Accept: 'text/plain',
          },
        },
      }),
    ];
    const out = applyBlanking(nodes, []);
    expect(getFieldValue(out, 'n1', 'headers')).toEqual({
      'Content-Type': 'application/json',
      Accept: 'text/plain',
    });
  });

  it('union: client blankedFields still blank additional non-secret fields', () => {
    const nodes = [makeNode('n1', { url: { value: 'https://example.com' }, apiKey: { _input_type: 'SecretStrInput', value: 'sk-123' } })];
    // Client sends blankedFields for url (non-secret) and an empty list ignores apiKey (server catches it)
    const out = applyBlanking(nodes, [{ nodeId: 'n1', fieldName: 'url' }]);
    expect(getFieldValue(out, 'n1', 'url')).toBe('');
    expect(getFieldValue(out, 'n1', 'apiKey')).toBe('');
  });

  it('does not mutate input when blanking secret fields', () => {
    const nodes = [makeNode('n1', { apiKey: { _input_type: 'SecretStrInput', value: 'sk-secret' } })];
    applyBlanking(nodes, []);
    expect(getFieldValue(nodes, 'n1', 'apiKey')).toBe('sk-secret');
  });
});
