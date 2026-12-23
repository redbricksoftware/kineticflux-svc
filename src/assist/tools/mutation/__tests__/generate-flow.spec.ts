import { InputTypeENUM } from '@kineticflux/shared-dto';
import { generateFlowTool } from '../generate-flow.tool.js';
import type { AssistToolContext } from '../../types.js';

const manifests = [
  { componentId: 'generic.webhook_trigger', displayName: 'Webhook', inputs: [], outputs: [{ name: 'body', type: 'DATA' }] },
  {
    componentId: 'slack.post',
    displayName: 'Slack: Post',
    inputs: [
      { name: 'connection', type: InputTypeENUM.CONNECTOR_INSTANCE, vendor: 'slack', required: true, displayName: 'Slack connection' },
      { name: 'text', type: InputTypeENUM.STRING, required: true, displayName: 'Text', accepts: 'json' },
    ],
    outputs: [{ name: 'ok', type: 'DATA' }],
  },
  {
    componentId: 'generic.schedule_trigger',
    displayName: 'Schedule',
    inputs: [
      { name: 'frequency', type: InputTypeENUM.STRING, displayName: 'Frequency' },
      { name: 'atTime', type: InputTypeENUM.STRING, displayName: 'At time' },
      { name: 'timezone', type: InputTypeENUM.STRING, displayName: 'Timezone' },
    ],
    outputs: [{ name: 'tick', type: 'DATA' }],
  },
  {
    // Mirrors runner's FlowInputTrigger: config-only `__inputs`/`__outputs` (noHandle)
    // and NO static output handles — the canvas renders one per declared input, so
    // generate_flow can place it but can't wire an edge off it; downstream nodes read
    // declared fields via {{ref.fieldName}} templates instead.
    componentId: 'generic.flow_input_trigger',
    displayName: 'Flow Input',
    inputs: [
      { name: '__inputs', type: InputTypeENUM.DATA, noHandle: true, displayName: 'Inputs' },
      { name: '__outputs', type: InputTypeENUM.DATA, noHandle: true, displayName: 'Outputs' },
    ],
    outputs: [],
  },
  { componentId: 'kineticflux.http_request', displayName: 'HTTP Request', inputs: [{ name: 'url', type: InputTypeENUM.STRING, displayName: 'URL', accepts: 'json' }], outputs: [{ name: 'body', type: 'DATA' }] },
  {
    componentId: 'core.loop',
    displayName: 'Loop',
    inputs: [
      { name: 'items', type: InputTypeENUM.HANDLE, accepts: 'json' },
      { name: 'endVertexId', type: InputTypeENUM.STRING },
    ],
    outputs: [{ name: 'currentItem', type: 'DATA' }],
  },
  {
    componentId: 'core.loop-end',
    displayName: 'Loop End',
    inputs: [
      { name: 'bodyResult', type: InputTypeENUM.HANDLE, accepts: 'json' },
      { name: 'loopId', type: InputTypeENUM.STRING },
    ],
    outputs: [{ name: 'results', type: 'DATA' }],
  },
  { componentId: 'core.flow_return', displayName: 'Return', inputs: [{ name: '__fields', type: InputTypeENUM.DATA, noHandle: true, displayName: 'Output fields' }], outputs: [] },
];

function ctx(nodes: unknown[] = [], resolveForComponent?: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'u1',
    flowId: 'f1',
    conversationId: 'c1',
    messageId: 'm1',
    workingFlowData: { nodes: nodes as never, edges: [] },
    emit: () => {},
    services: {
      components: { listManifests: () => manifests },
      secretRefs: { idsForFlowsByName: () => Promise.resolve(new Map()) },
      componentAiMetadata: {
        resolveForComponent: resolveForComponent ?? ((_id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null })),
      },
    } as never,
  };
}

describe('generate_flow', () => {
  it('applies a valid plan: mints ids, wires edges, lays out, returns checklist', async () => {
    const c = ctx();
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.webhook_trigger' },
          { ref: 'slack', componentId: 'slack.post', config: { text: 'hi' } },
        ],
        edges: [{ sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'slack', targetInput: 'text' }],
      },
      c,
    )) as { appliedVertexCount: number; appliedEdgeCount: number; setupChecklist: unknown[] };
    expect(out.appliedVertexCount).toBe(2);
    expect(out.appliedEdgeCount).toBe(1);
    expect(c.workingFlowData!.nodes).toHaveLength(2);
    expect(c.workingFlowData!.edges).toHaveLength(1);
    expect(c.workingFlowData!.edges[0].source).not.toBe('trigger');
    expect(c.workingFlowData!.edges[0].source).toBe(c.workingFlowData!.nodes[0].id);
    expect(c.workingFlowData!.nodes[0].position.x).not.toBe(c.workingFlowData!.nodes[1].position.x);
    expect(out.setupChecklist).toEqual([expect.objectContaining({ componentId: 'slack.post', missingConnector: { vendor: 'slack' } })]);
  });

  const loopPlan = (endVertexId: string) => ({
    nodes: [
      { ref: 'trigger', componentId: 'generic.webhook_trigger' },
      { ref: 'loop', componentId: 'core.loop', config: { endVertexId } },
      { ref: 'http', componentId: 'kineticflux.http_request' },
      { ref: 'end', componentId: 'core.loop-end', config: { loopId: 'loop' } },
    ],
    edges: [
      { sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'loop', targetInput: 'items' },
      { sourceRef: 'loop', sourceOutput: 'currentItem', targetRef: 'http', targetInput: 'url' },
      { sourceRef: 'http', sourceOutput: 'body', targetRef: 'end', targetInput: 'bodyResult' },
    ],
  });

  it('gives the two ends of a loop the real ids of each other (svc-015-05)', async () => {
    const c = ctx();
    const { refs } = (await generateFlowTool.handler(loopPlan('end'), c)) as { refs: Record<string, string> };
    const dataOf = (ref: string) => c.workingFlowData!.nodes.find((n) => n.id === refs[ref])!.data as Record<string, unknown>;
    expect(dataOf('loop').endVertexId).toBe(refs.end);
    expect(dataOf('end').loopId).toBe(refs.loop);
  });

  it('refuses a loop whose end is no node of the plan', async () => {
    const c = ctx();
    await expect(generateFlowTool.handler(loopPlan('finish'), c)).rejects.toThrow(/"endVertexId" must be the `ref`.*"finish"/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('refuses a plan with a cycle and applies nothing (svc-015-07)', async () => {
    const c = ctx();
    const plan = {
      nodes: [
        { ref: 'trigger', componentId: 'generic.webhook_trigger' },
        { ref: 'a', componentId: 'kineticflux.http_request' },
        { ref: 'b', componentId: 'kineticflux.http_request' },
      ],
      edges: [
        { sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'a', targetInput: 'url' },
        { sourceRef: 'a', sourceOutput: 'body', targetRef: 'b', targetInput: 'url' },
        { sourceRef: 'b', sourceOutput: 'body', targetRef: 'a', targetInput: 'url' },
      ],
    };
    await expect(generateFlowTool.handler(plan, c)).rejects.toThrow(/edges between "b", "a" form a cycle/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('declines on a non-empty flow without mutating', async () => {
    const c = ctx([{ id: 'x', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'slack.post' } }]);
    await expect(generateFlowTool.handler({ nodes: [{ ref: 't', componentId: 'generic.webhook_trigger' }], edges: [] }, c)).rejects.toThrow(/already has components/i);
    expect(c.workingFlowData!.nodes).toHaveLength(1);
  });

  it('rejects atomically on an unknown component (nothing applied)', async () => {
    const c = ctx();
    await expect(
      generateFlowTool.handler(
        {
          nodes: [
            { ref: 't', componentId: 'generic.webhook_trigger' },
            { ref: 'x', componentId: 'made.up' },
          ],
          edges: [],
        },
        c,
      ),
    ).rejects.toThrow(/unknown componentId: made\.up/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
    expect(c.workingFlowData!.edges).toHaveLength(0);
  });

  it('rejects 0 triggers and >1 triggers', async () => {
    const c = ctx();
    await expect(generateFlowTool.handler({ nodes: [{ ref: 's', componentId: 'slack.post', config: { text: 'x' } }], edges: [] }, c)).rejects.toThrow(/exactly one trigger/i);
    await expect(
      generateFlowTool.handler(
        {
          nodes: [
            { ref: 't1', componentId: 'generic.webhook_trigger' },
            { ref: 't2', componentId: 'generic.webhook_trigger' },
          ],
          edges: [],
        },
        c,
      ),
    ).rejects.toThrow(/exactly one trigger|more than one/i);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects a bad edge handle atomically', async () => {
    const c = ctx();
    await expect(
      generateFlowTool.handler(
        {
          nodes: [
            { ref: 't', componentId: 'generic.webhook_trigger' },
            { ref: 's', componentId: 'slack.post', config: { text: 'x' } },
          ],
          edges: [{ sourceRef: 't', sourceOutput: 'nope', targetRef: 's', targetInput: 'text' }],
        },
        c,
      ),
    ).rejects.toThrow(/unknown output handle "nope"/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects a dangling edge ref', async () => {
    const c = ctx();
    await expect(
      generateFlowTool.handler(
        {
          nodes: [{ ref: 't', componentId: 'generic.webhook_trigger' }],
          edges: [{ sourceRef: 't', sourceOutput: 'body', targetRef: 'ghost', targetInput: 'x' }],
        },
        c,
      ),
    ).rejects.toThrow(/ghost/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects an oversized plan (>40 nodes)', async () => {
    const c = ctx();
    const nodes = [{ ref: 't', componentId: 'generic.webhook_trigger' }, ...Array.from({ length: 41 }, (_, i) => ({ ref: `n${i}`, componentId: 'slack.post', config: { text: 'x' } }))];
    await expect(generateFlowTool.handler({ nodes, edges: [] }, c)).rejects.toThrow(/smaller|too large|40/i);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects a duplicate node ref atomically', async () => {
    const c = ctx();
    await expect(
      generateFlowTool.handler(
        {
          nodes: [
            { ref: 't', componentId: 'generic.webhook_trigger' },
            { ref: 't', componentId: 'slack.post', config: { text: 'x' } },
          ],
          edges: [],
        },
        c,
      ),
    ).rejects.toThrow(/duplicate node ref "t"/);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects a bad field value atomically (nothing applied)', async () => {
    const c = ctx();
    // A { variableName } object on a non-secret STRING field is rejected by applySetField with
    // 'expects type STRING; got a { variableName } reference (only valid for SECRET / SECRET_FILE inputs)'
    await expect(
      generateFlowTool.handler(
        {
          nodes: [
            { ref: 'trigger', componentId: 'generic.webhook_trigger' },
            { ref: 'slack', componentId: 'slack.post', config: { text: { variableName: 'KF_VAR_x' } } },
          ],
          edges: [],
        },
        c,
      ),
    ).rejects.toThrow(/node "slack" \(slack\.post\).*expects type/i);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('accepts a schedule trigger and applies its structured config FLAT to node.data', async () => {
    const c = ctx();
    const out = (await generateFlowTool.handler(
      {
        nodes: [{ ref: 's', componentId: 'generic.schedule_trigger', config: { frequency: 'daily', atTime: '09:00', timezone: 'America/New_York' } }],
        edges: [],
      },
      c,
    )) as { appliedVertexCount: number };
    expect(out.appliedVertexCount).toBe(1);
    expect(c.workingFlowData!.nodes).toHaveLength(1);
    const data = c.workingFlowData!.nodes[0].data as Record<string, unknown>;
    // FLAT schedule fields land on node.data (the shape TriggerSyncService reads);
    // counted as the one required trigger (isTriggerComponentId now maps SCHEDULE).
    expect(data).toMatchObject({ componentId: 'generic.schedule_trigger', frequency: 'daily', atTime: '09:00', timezone: 'America/New_York' });
    expect(data.mode).toBeUndefined();
  });

  it.each([
    ['without a frequency', { atTime: '09:00' }, /node "s" \(generic\.schedule_trigger\): frequency/],
    ['at a time that no clock shows', { frequency: 'daily', atTime: '99:99' }, /atTime must be a valid 24-hour/],
    ['in an unknown time zone', { frequency: 'daily', atTime: '09:00', timezone: 'Mars/Base' }, /timezone must be a valid IANA zone/],
    ['of a frequency that there is not', { frequency: 'fortnightly', atTime: '09:00' }, /frequency/],
  ])('refuses a schedule %s, with nothing applied (svc-015-07)', async (_what, config, message) => {
    const c = ctx();
    await expect(generateFlowTool.handler({ nodes: [{ ref: 's', componentId: 'generic.schedule_trigger', config }], edges: [] }, c)).rejects.toThrow(message);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rejects a schedule plan whose config sets an undeclared field (e.g. mode)', async () => {
    const c = ctx();
    // `mode` is not a declared input on the schedule component — applySetField
    // rejects it, matching FlowGraphValidator.validateStructure's UNKNOWN_INPUT rule.
    await expect(
      generateFlowTool.handler(
        {
          nodes: [{ ref: 's', componentId: 'generic.schedule_trigger', config: { frequency: 'daily', mode: 'structured' } }],
          edges: [],
        },
        c,
      ),
    ).rejects.toThrow(/mode/i);
    expect(c.workingFlowData!.nodes).toHaveLength(0);
  });

  it('rewrites ref aliases inside template field values to minted ids', async () => {
    const c = ctx();
    await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.webhook_trigger' },
          { ref: 'slack', componentId: 'slack.post', config: { text: 'Name: {{trigger.body.name}}' } },
        ],
        edges: [],
      },
      c,
    );
    const triggerId = c.workingFlowData!.nodes[0].id;
    const slackNode = c.workingFlowData!.nodes[1].data as { text: string };
    expect(slackNode.text).toBe(`Name: {{${triggerId}.body.name}}`);
    expect(slackNode.text).not.toContain('trigger');
  });

  // ASSIST-NOTES-1: the DB-merged aiSystemPromptNotes for every distinct
  // component in the applied plan ride back in the result, so the model receives
  // each placed component's authoritative setup instructions without having to
  // volunteer a separate get_component_schema lookup.
  it('returns componentNotes (DB-merged) for placed components that have notes, omitting those without', async () => {
    const NOTES = '**Composition hints:** ask the user for a representative sample payload before wiring body mappings.';
    const c = ctx([], (id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'generic.webhook_trigger' ? NOTES : null }));
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.webhook_trigger' },
          { ref: 'slack', componentId: 'slack.post', config: { text: 'hi' } },
        ],
        edges: [{ sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'slack', targetInput: 'text' }],
      },
      c,
    )) as { componentNotes: Array<{ componentId: string; aiSystemPromptNotes: string }> };
    expect(out.componentNotes).toEqual([{ componentId: 'generic.webhook_trigger', aiSystemPromptNotes: NOTES }]);
  });

  it('dedupes componentNotes by componentId when a component is placed more than once', async () => {
    const NOTES = 'slack notes';
    const c = ctx([], (id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'slack.post' ? NOTES : null }));
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.webhook_trigger' },
          { ref: 's1', componentId: 'slack.post', config: { text: 'a' } },
          { ref: 's2', componentId: 'slack.post', config: { text: 'b' } },
        ],
        edges: [],
      },
      c,
    )) as { componentNotes: Array<{ componentId: string; aiSystemPromptNotes: string }> };
    expect(out.componentNotes).toEqual([{ componentId: 'slack.post', aiSystemPromptNotes: NOTES }]);
  });

  it('still commits the flow (componentNotes empty) when notes resolution fails', async () => {
    const c = ctx([], () => Promise.reject(new Error('replica down')));
    const out = (await generateFlowTool.handler(
      {
        nodes: [{ ref: 'trigger', componentId: 'generic.webhook_trigger' }],
        edges: [],
      },
      c,
    )) as { appliedVertexCount: number; componentNotes: unknown[] };
    expect(out.appliedVertexCount).toBe(1);
    expect(out.componentNotes).toEqual([]);
    expect(c.workingFlowData!.nodes).toHaveLength(1);
  });

  it('accepts a plan whose sole trigger is generic.flow_input_trigger (WI-1, F2 — callable-flow entry point)', async () => {
    const c = ctx();
    // flow_input_trigger has no static output handles (see manifest comment above), so
    // this plan carries no edges — downstream nodes would reference declared __inputs
    // fields via {{trigger.fieldName}} templates, not edges. What this test guards is
    // the trigger-count rule (4b): before WI-1, generic.flow_input_trigger was absent
    // from the catalog, so isTriggerComponentId returned false and the handler threw
    // "a flow needs exactly one trigger" — the promise would reject, not resolve.
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.flow_input_trigger' },
          { ref: 'slack', componentId: 'slack.post', config: { text: 'hi' } },
        ],
        edges: [],
      },
      c,
    )) as { appliedVertexCount: number; appliedEdgeCount: number };
    expect(out.appliedVertexCount).toBe(2);
    expect(out.appliedEdgeCount).toBe(0);
  });

  it('allows an edge into a templated input (edge = ordering) and rewrites the ref', async () => {
    // The edge establishes ordering/reachability; the inline template wins at run
    // time (executor) and is rewritten here to the minted node id.
    const c = ctx();
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.webhook_trigger' },
          { ref: 'slack', componentId: 'slack.post', config: { text: 'Name: {{trigger.body.name}}' } },
        ],
        edges: [{ sourceRef: 'trigger', sourceOutput: 'body', targetRef: 'slack', targetInput: 'text' }],
      },
      c,
    )) as { appliedVertexCount: number; appliedEdgeCount: number };
    expect(out.appliedVertexCount).toBe(2);
    expect(out.appliedEdgeCount).toBe(1);
    const triggerId = c.workingFlowData!.nodes[0].id;
    const slackText = (c.workingFlowData!.nodes[1].data as { text: string }).text;
    expect(slackText).toBe(`Name: {{${triggerId}.body.name}}`);
  });

  it('builds a callable flow: declares interface, wires a field into flow_return, returns the refs map', async () => {
    const c = ctx();
    const out = (await generateFlowTool.handler(
      {
        nodes: [
          { ref: 'trigger', componentId: 'generic.flow_input_trigger', config: { __inputs: [{ name: 'zip', type: 'STRING', required: true }], __outputs: [{ name: 'rate', type: 'STRING', required: true }] } },
          { ref: 'http', componentId: 'kineticflux.http_request', config: { url: 'https://api.example.com/{{trigger.zip}}' } },
          { ref: 'ret', componentId: 'core.flow_return' },
        ],
        edges: [
          { sourceRef: 'trigger', sourceOutput: 'zip', targetRef: 'http', targetInput: 'url' },
          { sourceRef: 'http', sourceOutput: 'body', targetRef: 'ret', targetInput: 'rate' },
        ],
      },
      c,
    )) as { appliedVertexCount: number; appliedEdgeCount: number; refs: Record<string, string> };
    expect(out.appliedVertexCount).toBe(3);
    expect(out.appliedEdgeCount).toBe(2);
    expect(Object.keys(out.refs).sort()).toEqual(['http', 'ret', 'trigger']);
    expect(out.refs.trigger).toBe(c.workingFlowData!.nodes[0].id);
    // the flow_return actually received an inbound edge on its declared field
    const retId = out.refs.ret;
    expect(c.workingFlowData!.edges.some((e) => e.target === retId && e.targetHandle === 'rate')).toBe(true);
  });
});
