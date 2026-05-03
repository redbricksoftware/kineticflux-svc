import type { FlowNode } from '@integrationbuilder/shared-dto';
import { applyBlanking } from './templateBlanking';

function makeNode(id: string, fields: Record<string, unknown>): FlowNode {
  return {
    id,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { node: { template: fields } },
  };
}

/** Typed accessor for template field values; avoids unsafe `any` in assertions. */
function getFieldValue(
  out: FlowNode[],
  nodeId: string,
  fieldName: string,
): unknown {
  const node = out.find((n) => n.id === nodeId);
  const tpl = (
    node?.data as { node?: { template?: Record<string, unknown> } } | undefined
  )?.node?.template;
  const fcfg = tpl?.[fieldName];
  return (fcfg as { value?: unknown } | undefined)?.value;
}

describe('applyBlanking', () => {
  it('always blanks password=true fields regardless of client list', () => {
    const nodes = [
      makeNode('n1', { secret: { password: true, value: 'hunter2' } }),
    ];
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
    const nodes = [
      makeNode('n1', { secret: { password: true, value: 'hunter2' } }),
    ];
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
