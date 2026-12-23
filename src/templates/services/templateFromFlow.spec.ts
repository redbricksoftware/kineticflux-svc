import type { ComponentManifestDTO, FlowNode } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { stepsForTemplate } from './templateFromFlow.js';

const manifests = new Map<string, ComponentManifestDTO>(ALL_MANIFESTS.map((m) => [m.componentId, m]));
const HTTP = { componentId: 'kineticflux.http_request', method: 'GET', url: 'https://anna:hunter2@shop.example/items', formerField: 'plain-55d' };
const nodes = [
  { id: 'http', type: 'component', position: { x: 0, y: 0 }, data: HTTP },
  { id: 'hook', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger', apiKey: 'blue-42x', samplePayload: '{"a":1}' } },
] as FlowNode[];

describe('the steps of a flow in a template (svc-948-01)', () => {
  it('hold nothing that was hidden from the person who makes it, although the request names no field, and it is reported', () => {
    const { nodes: steps, blankedFields } = stepsForTemplate(nodes, [], manifests, false);
    expect(steps.map((n) => n.data)).toEqual([
      { componentId: 'kineticflux.http_request', method: 'GET' },
      { componentId: 'generic.webhook_trigger', samplePayload: '{"a":1}' },
    ]);
    expect(blankedFields).toEqual([
      { nodeId: 'http', fieldName: 'url' },
      { nodeId: 'http', fieldName: 'formerField' },
      { nodeId: 'hook', fieldName: 'apiKey' },
    ]);
  });

  it('keep the ordinary fields that an editor left in, and report those that they or svc left out', () => {
    const { nodes: steps, blankedFields } = stepsForTemplate(nodes, [{ nodeId: 'http', fieldName: 'method' }], manifests, true);
    expect(steps[0].data).toMatchObject({ formerField: 'plain-55d' });
    expect(blankedFields).toEqual(
      expect.arrayContaining([
        { nodeId: 'http', fieldName: 'method' },
        { nodeId: 'hook', fieldName: 'apiKey' },
      ]),
    );
    expect(nodes[0].data).toBe(HTTP);
  });
});
