import type { FlowNode } from '@integrationbuilder/shared-dto';
import { applyBlanking } from './templateBlanking';

function makeNode(id: string, fields: Record<string, unknown>): FlowNode {
  return {
    id,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { node: { template: fields } },
  } as unknown as FlowNode;
}

describe('applyBlanking', () => {
  it('always blanks password=true fields regardless of client list', () => {
    const nodes = [makeNode('n1', { secret: { password: true, value: 'hunter2' } })];
    const out = applyBlanking(nodes, []);
    expect((out[0].data as any).node.template.secret.value).toBe('');
  });

  it('blanks fields the client opted into', () => {
    const nodes = [makeNode('n1', { url: { value: 'https://example.com' } })];
    const out = applyBlanking(nodes, [{ nodeId: 'n1', fieldName: 'url' }]);
    expect((out[0].data as any).node.template.url.value).toBe('');
  });

  it('leaves unrelated fields alone', () => {
    const nodes = [makeNode('n1', { msg: { value: 'hello' } })];
    const out = applyBlanking(nodes, []);
    expect((out[0].data as any).node.template.msg.value).toBe('hello');
  });

  it('does not mutate the input', () => {
    const nodes = [makeNode('n1', { secret: { password: true, value: 'hunter2' } })];
    applyBlanking(nodes, []);
    expect((nodes[0].data as any).node.template.secret.value).toBe('hunter2');
  });

  it('silently no-ops when blanked field references a missing node or field', () => {
    const nodes = [makeNode('n1', { url: { value: 'x' } })];
    const out = applyBlanking(nodes, [
      { nodeId: 'missing', fieldName: 'whatever' },
      { nodeId: 'n1', fieldName: 'missing' },
    ]);
    expect((out[0].data as any).node.template.url.value).toBe('x');
  });

  it('handles non-object field values without throwing', () => {
    const nodes = [makeNode('n1', { flag: true, count: 3 })];
    const out = applyBlanking(nodes, []);
    expect(out[0].data).toEqual(nodes[0].data);
  });

  it('handles nodes with no template gracefully', () => {
    const nodes: FlowNode[] = [{ id: 'n1', type: 'misc', position: { x: 0, y: 0 }, data: {} } as unknown as FlowNode];
    const out = applyBlanking(nodes, []);
    expect(out).toEqual(nodes);
  });
});
