import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { applyTemplateTool } from '../mutation/apply-template.tool.js';
import { addNodeTool } from '../mutation/add-node.tool.js';
import { generateFlowTool } from '../mutation/generate-flow.tool.js';
import { addTriggerTool } from '../trigger/add-trigger.tool.js';
import { TRIGGER_COMPONENT_IDS } from '../trigger/trigger-catalog.js';
import type { AssistToolContext } from '../types.js';

/** With the real components: which of them are above version 1 changes. */
describe('the version of a step that the assistant makes (runner-161-03)', () => {
  const live = new Map(ALL_MANIFESTS.map((m) => [m.componentId, m.version]));
  const position = { x: 0, y: 0 };
  const context = (services: object = {}) =>
    ({
      workingFlowData: { nodes: [], edges: [] },
      services: { components: { listManifests: () => ALL_MANIFESTS }, componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null }) }, ...services },
    }) as unknown as AssistToolContext;
  const versions = (ctx: AssistToolContext) => ctx.workingFlowData!.nodes.map(({ data }) => (data as { componentVersion?: number }).componentVersion);
  const newer = ALL_MANIFESTS.filter((m) => m.version > 1);
  const trigger = newer.find((m) => m.componentId !== 'generic.schedule_trigger' && TRIGGER_COMPONENT_IDS.includes(m.componentId))!.componentId;

  it('add_node: the live one', async () => {
    const ctx = context();
    for (const { componentId } of newer.slice(0, 20)) await addNodeTool.handler({ componentId, position }, ctx);
    expect(versions(ctx)).toEqual(newer.slice(0, 20).map((m) => m.version));
  });

  it('add_trigger: the live one', async () => {
    const ctx = context();
    await addTriggerTool.handler({ componentId: trigger }, ctx);
    expect(versions(ctx)).toEqual([live.get(trigger)]);
  });

  it('generate_flow: the live one', async () => {
    const ctx = context();
    const step = newer.find((m) => m.componentId.endsWith('http_request') || m.componentId.endsWith('csv-parser'))!.componentId;
    await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'a', componentId: trigger },
          { ref: 'b', componentId: step },
        ],
        edges: [],
      },
      ctx,
    );
    expect(versions(ctx)).toEqual([live.get(trigger), live.get(step)]);
  });

  it('apply_template: what the template says, also when that is old, and the live one when it says nothing', async () => {
    const step = (id: string, componentVersion?: number) => ({ id, type: 'component', position, data: { componentId: newer[0].componentId, componentVersion } });
    const ctx = context({ templates: { applyTo: () => Promise.resolve({ vertices: [step('a', 1), step('b')], edges: [] }) } });
    await applyTemplateTool.handler({ templateId: '11111111-1111-4111-8111-111111111111' }, ctx);
    expect(versions(ctx)).toEqual([1, newer[0].version]);
  });
});
