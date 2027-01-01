import { addNodeTool } from '../mutation/add-node.tool.js';
import { addEdgeTool } from '../mutation/add-edge.tool.js';
import { setFieldValueTool } from '../mutation/set-field-value.tool.js';
import { applyTemplateTool } from '../mutation/apply-template.tool.js';
import { createConnectorInstanceTool } from '../mutation/create-connector-instance.tool.js';
import { updateConnectorInstanceTool } from '../mutation/update-connector-instance.tool.js';
import { deepScanForSecret, isSensitiveKey, looksLikeSecret, redactSecretsDeep, SECRET_REDACTION_SENTINEL } from '../mutation/secret-pattern-detector.js';
import { AssistToolContext } from '../types.js';
import { InputTypeENUM } from '@kineticflux/shared-dto';

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {
        listManifests: () => [
          {
            componentId: 'http.request',
            displayName: 'HTTP Request',
            inputs: [
              { name: 'url', type: InputTypeENUM.STRING },
              { name: 'apiKey', type: InputTypeENUM.SECRET },
              { name: 'timeoutMs', type: InputTypeENUM.INTEGER },
              { name: 'followRedirects', type: InputTypeENUM.BOOLEAN },
              { name: 'method', type: InputTypeENUM.DROPDOWN, options: ['GET', 'POST', 'PUT'] },
            ],
            outputs: [{ name: 'body', type: 'HANDLE', handleType: 'string' }],
          },
          {
            componentId: 'kineticflux.http_request',
            displayName: 'HTTP Request',
            inputs: [{ name: 'url', type: InputTypeENUM.STRING }],
            outputs: [{ name: 'body', type: 'HANDLE', handleType: 'json' }],
          },
          // Typed-I/O dynamic-handle components (Track-3 Task 2): flow_input_trigger
          // exposes one OUTPUT per declared __inputs field; flow_return exposes one
          // INPUT per declared __fields field — neither is a static manifest handle.
          {
            componentId: 'generic.flow_input_trigger',
            displayName: 'Flow Input Trigger',
            inputs: [
              { name: '__inputs', type: 'DATA', noHandle: true },
              { name: '__outputs', type: 'DATA', noHandle: true },
            ],
            outputs: [],
          },
          {
            componentId: 'core.flow_return',
            displayName: 'Flow Return',
            inputs: [{ name: '__fields', type: 'DATA', noHandle: true }],
            outputs: [],
          },
        ],
      },
      flows: {},
      // templates.applyTo still returns { vertices, edges } — adapt at the boundary.
      templates: { applyTo: jest.fn().mockResolvedValue({ vertices: [{ id: 'v-new', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } }], edges: [] }) },
      secretRefs: { idsForFlowsByName: () => Promise.resolve(new Map()) },
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  };
}

function pushNode(ctx: AssistToolContext, id: string, componentId: string, extra: Record<string, unknown> = {}): void {
  ctx.workingFlowData!.nodes.push({
    id,
    type: 'component',
    position: { x: 0, y: 0 },
    data: { componentId, ...extra },
  });
}

describe('mutation tools', () => {
  describe('add_node', () => {
    it('inserts a node into workingFlowData.nodes with React Flow shape', async () => {
      const ctx = buildCtx();
      const r = (await addNodeTool.handler({ componentId: 'http.request', position: { x: 100, y: 200 } }, ctx)) as { vertexId: string };
      expect(ctx.workingFlowData!.nodes).toHaveLength(1);
      const n = ctx.workingFlowData!.nodes[0];
      expect(n.id).toBe(r.vertexId);
      expect(n.type).toBe('component');
      expect(n.position).toEqual({ x: 100, y: 200 });
      expect((n.data as Record<string, unknown>).componentId).toBe('http.request');
      expect(r.vertexId).toBeTruthy();
    });

    it('flattens initialConfig keys onto data alongside componentId', async () => {
      const ctx = buildCtx();
      await addNodeTool.handler({ componentId: 'http.request', position: { x: 0, y: 0 }, initialConfig: { url: 'https://example.com', method: 'POST' } }, ctx);
      const n = ctx.workingFlowData!.nodes[0];
      const data = n.data as Record<string, unknown>;
      expect(data.componentId).toBe('http.request');
      expect(data.url).toBe('https://example.com');
      expect(data.method).toBe('POST');
      // No nested config wrapper.
      expect(data.config).toBeUndefined();
    });

    it('rejects unknown componentId', async () => {
      const ctx = buildCtx();
      await expect(addNodeTool.handler({ componentId: 'nope', position: { x: 0, y: 0 } }, ctx)).rejects.toThrow(/unknown/i);
    });

    it('unknown componentId error includes fuzzy-matched suggestions (bug #24-A)', async () => {
      const ctx = buildCtx({
        services: {
          components: {
            listManifests: () => [
              { componentId: 'generic.webhook_trigger', displayName: 'Webhook Trigger', inputs: [], outputs: [] },
              { componentId: 'slack.slack_events_trigger', displayName: 'Slack Events Trigger', inputs: [], outputs: [] },
              { componentId: 'core.logger', displayName: 'Logger', inputs: [], outputs: [] },
            ],
          },
          flows: {},
          templates: { applyTo: jest.fn() },
          secretRefs: {},
          componentAiMetadata: {},
        } as unknown as AssistToolContext['services'],
      });
      // Pre-fix: model retried "manual.trigger" 3 times and burned its loop
      // budget. Post-fix: first failed call surfaces a "Did you mean" list.
      await expect(addNodeTool.handler({ componentId: 'manual.trigger', position: { x: 0, y: 0 } }, ctx)).rejects.toThrow(/unknown componentId: manual\.trigger.*Did you mean.*generic\.webhook_trigger.*slack\.slack_events_trigger/);
    });

    it('unknown componentId with no fuzzy matches surfaces the "tell the user" instruction', async () => {
      const ctx = buildCtx({
        services: {
          components: {
            listManifests: () => [{ componentId: 'core.logger', displayName: 'Logger', inputs: [], outputs: [] }],
          },
          flows: {},
          templates: { applyTo: jest.fn() },
          secretRefs: {},
          componentAiMetadata: {},
        } as unknown as AssistToolContext['services'],
      });
      await expect(addNodeTool.handler({ componentId: 'salesforce.opportunity_create', position: { x: 0, y: 0 } }, ctx)).rejects.toThrow(/No similar components found.*tell the user/);
    });
  });

  describe('add_edge', () => {
    it('inserts an edge between existing nodes using the React Flow shape', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)) as { edgeId: string };
      expect(ctx.workingFlowData!.edges).toHaveLength(1);
      const e = ctx.workingFlowData!.edges[0];
      expect(e.id).toBe(r.edgeId);
      expect(e.source).toBe('v-1');
      expect(e.sourceHandle).toBe('body');
      expect(e.target).toBe('v-2');
      expect(e.targetHandle).toBe('url');
    });

    it('rejects edge against missing node', async () => {
      const ctx = buildCtx();
      await expect(addEdgeTool.handler({ sourceVertexId: 'nope', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)).rejects.toThrow();
    });

    it('rejects self-loop (sourceVertexId === targetVertexId)', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-1', targetInput: 'url' }, ctx)).rejects.toThrow(/self-loop/i);
    });

    it('rejects duplicate quad (same source/sourceHandle/target/targetHandle, different id)', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx);
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)).rejects.toThrow(/duplicate edge/i);
    });

    it('rejects unknown sourceOutput with a structured "Valid output handles" hint', async () => {
      // Regression for #16: model invented sourceHandle "output" on Slack
      // PostMessage (real outputs: ts / channel). add_edge used to accept the
      // bogus handle in-memory and the end-of-turn FlowGraph validator
      // rejected the WHOLE flow with UNKNOWN_OUTPUT_HANDLE. Now the tool
      // rejects synchronously so the model self-corrects on next iteration.
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'output', targetVertexId: 'v-2', targetInput: 'url' }, ctx)).rejects.toThrow(/unknown output handle "output".*Valid output handles: \[body\]/);
    });

    it('rejects unknown targetInput with a structured "Valid input handles" hint', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'input' }, ctx)).rejects.toThrow(/unknown input handle "input".*Valid input handles:/);
    });

    it('still allows valid handles after the new validation', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)) as { edgeId: string };
      expect(typeof r.edgeId).toBe('string');
    });

    it('inputSchema rejects malformed UUIDs with an actionable refinement message (bug #8)', () => {
      // Pre-fix: gemma4:26b emitted "01rm9be3-b5ef-..." (garbled hex) and the
      // tool surfaced "source vertex not found" — useless feedback. The model
      // retried with a slightly different but still-wrong UUID. With the
      // UUID-shape gate at the schema boundary, malformed input is rejected
      // BEFORE the handler runs with a message telling the model to copy-
      // paste the exact UUID returned by add_node.
      const parse = addEdgeTool.inputSchema.safeParse({
        sourceVertexId: '01rm9be3-b5ef-70c9-ab3b-7152133c54dc',
        sourceOutput: 'body',
        targetVertexId: '019e32e5-b5ef-70c9-ab3b-7152133c54dc',
        targetInput: 'url',
      });
      expect(parse.success).toBe(false);
      if (!parse.success) {
        const sourceIssue = parse.error.issues.find((iss) => iss.path[0] === 'sourceVertexId');
        expect(sourceIssue?.message).toMatch(/malformed UUID.*copy-paste the exact vertexId/);
      }
    });

    it('inputSchema accepts well-formed UUIDs', () => {
      const parse = addEdgeTool.inputSchema.safeParse({
        sourceVertexId: '019e32e5-b5ef-70c9-ab3b-7152133c54dc',
        sourceOutput: 'body',
        targetVertexId: '019e32e6-c000-7000-a000-000000000001',
        targetInput: 'url',
      });
      expect(parse.success).toBe(true);
    });

    it('rejects json→file edge with a Create File hint (bug #21)', async () => {
      // Webhook outputs body/headers/query as Output.handle({ handleType: 'json' }).
      // S3 Upload's file input is Input.handle({ accepts: 'file' }).
      // Wiring them directly is a common model mistake — used to slip past
      // add_edge and detonate at end-of-turn FlowGraph validation. Now we
      // catch it synchronously with a structured hint naming Create File
      // as the bridge.
      const ctx = buildCtx({
        services: {
          components: {
            listManifests: () => [
              { componentId: 'generic.webhook_trigger', inputs: [], outputs: [{ name: 'body', type: 'HANDLE', handleType: 'json' }] },
              { componentId: 's3.s3_upload', inputs: [{ name: 'file', type: InputTypeENUM.HANDLE, accepts: 'file' }], outputs: [] },
            ],
          },
          flows: {},
          templates: { applyTo: jest.fn() },
          secretRefs: {},
          componentAiMetadata: {},
        } as unknown as AssistToolContext['services'],
      });
      pushNode(ctx, 'v-trigger', 'generic.webhook_trigger');
      pushNode(ctx, 'v-upload', 's3.s3_upload');
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-trigger', sourceOutput: 'body', targetVertexId: 'v-upload', targetInput: 'file' }, ctx)).rejects.toThrow(
        /handle-type mismatch.*emits "json".*accepts \[file\].*Insert a "kineticflux\.create_file" vertex/,
      );
    });

    it('rejects other handle-type mismatches with a generic structured error', async () => {
      const ctx = buildCtx({
        services: {
          components: {
            listManifests: () => [
              { componentId: 'a.src', inputs: [], outputs: [{ name: 'tools', type: 'HANDLE', handleType: 'Tool[]' }] },
              { componentId: 'b.dest', inputs: [{ name: 'data', type: InputTypeENUM.HANDLE, accepts: 'json' }], outputs: [] },
            ],
          },
          flows: {},
          templates: { applyTo: jest.fn() },
          secretRefs: {},
          componentAiMetadata: {},
        } as unknown as AssistToolContext['services'],
      });
      pushNode(ctx, 'v-1', 'a.src');
      pushNode(ctx, 'v-2', 'b.dest');
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'tools', targetVertexId: 'v-2', targetInput: 'data' }, ctx)).rejects.toThrow(/handle-type mismatch.*emits "Tool\[\]".*accepts \[json\]/);
    });

    it('DATA output → handle:json input passes (DATA defaults to json)', async () => {
      const ctx = buildCtx({
        services: {
          components: {
            listManifests: () => [
              { componentId: 'a.src', inputs: [], outputs: [{ name: 'result', type: 'DATA' }] },
              { componentId: 'b.dest', inputs: [{ name: 'data', type: InputTypeENUM.HANDLE, accepts: 'json' }], outputs: [] },
            ],
          },
          flows: {},
          templates: { applyTo: jest.fn() },
          secretRefs: {},
          componentAiMetadata: {},
        } as unknown as AssistToolContext['services'],
      });
      pushNode(ctx, 'v-1', 'a.src');
      pushNode(ctx, 'v-2', 'b.dest');
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'result', targetVertexId: 'v-2', targetInput: 'data' }, ctx)) as { edgeId: string };
      expect(typeof r.edgeId).toBe('string');
    });

    it('allows fan-in: different source into the same target handle', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      pushNode(ctx, 'v-2', 'http.request');
      pushNode(ctx, 'v-3', 'http.request');
      await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-3', targetInput: 'url' }, ctx);
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-2', sourceOutput: 'body', targetVertexId: 'v-3', targetInput: 'url' }, ctx)) as { edgeId: string };
      expect(r.edgeId).toBeTruthy();
      expect(ctx.workingFlowData!.edges).toHaveLength(2);
    });

    it('wires a producing node into a flow_return declared field (stamps the __fields mirror)', async () => {
      // Working graph: flow_input_trigger (declares __outputs), an http producer
      // (json body output), and flow_return (no __fields yet — add_edge must
      // stamp the mirror from the trigger's __outputs before validating so the
      // dynamic input handle "rate" resolves).
      const ctx = buildCtx();
      pushNode(ctx, 't', 'generic.flow_input_trigger', { __inputs: [], __outputs: [{ name: 'rate' }] });
      pushNode(ctx, 'h', 'kineticflux.http_request');
      pushNode(ctx, 'r', 'core.flow_return');
      const out = (await addEdgeTool.handler({ sourceVertexId: 'h', sourceOutput: 'body', targetVertexId: 'r', targetInput: 'rate' }, ctx)) as { edgeId: string };
      expect(out.edgeId).toBeDefined();
      expect(ctx.workingFlowData!.edges).toHaveLength(1);
    });
  });

  describe('set_field_value', () => {
    it('inputSchema rejects malformed UUID vertexId (bug #8)', () => {
      const parse = setFieldValueTool.inputSchema.safeParse({
        vertexId: 'not-a-uuid',
        fieldName: 'url',
        value: 'https://example.com',
      });
      expect(parse.success).toBe(false);
      if (!parse.success) {
        expect(parse.error.issues[0]?.message).toMatch(/malformed UUID.*copy-paste the exact vertexId/);
      }
    });

    it('writes a non-secret value flat onto node.data', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: 'https://example.com' }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
      const n = ctx.workingFlowData!.nodes[0];
      const data = n.data as Record<string, unknown>;
      expect(data.url).toBe('https://example.com');
      // No data.config wrapper.
      expect(data.config).toBeUndefined();
    });

    it('writes the id of the secret that a variable name stands for (svc-015-08)', async () => {
      const ctx = buildCtx();
      const idsForFlowsByName = jest.fn(() => Promise.resolve(new Map([['KF_VAR_apiKey_abc', '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b']])));
      ctx.services.secretRefs = { idsForFlowsByName };
      pushNode(ctx, 'v-1', 'http.request');
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'apiKey', value: { variableName: 'KF_VAR_apiKey_abc' } }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
      const n = ctx.workingFlowData!.nodes[0];
      expect((n.data as Record<string, unknown>).apiKey).toBe('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
      expect(idsForFlowsByName).toHaveBeenCalledWith(ctx.organizationId, ['KF_VAR_apiKey_abc']);
    });

    it('rejects values that look like raw secrets', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'apiKey', value: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc' }, ctx)).rejects.toThrow(/looks like a secret/i);
    });

    it('rejects bare KF_VAR_* variable-name strings with a wrap-it hint', async () => {
      // Regression for #17: model passed the variable name as a raw string
      // for a SECRET field. The tool used to accept any string assuming it
      // was a secretRefId UUID; Postgres then 22P02'd far downstream when
      // casting to UUID. Now we reject inline with a hint.
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'apiKey', value: 'KF_VAR_apiKey_abc' }, ctx)).rejects.toThrow(/bare variable-name string.*wrap it as \{ "variableName": "KF_VAR_apiKey_abc" \}/);
    });

    it('rejects a fieldName that is not in the manifest', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'madeUpField', value: 'some-value' }, ctx)).rejects.toThrow(/field not in manifest/i);
    });

    it('rejects when the node componentId resolves to no manifest', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'unknown.component');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: 'https://example.com' }, ctx)).rejects.toThrow(/no manifest found/i);
    });

    // ─── manifest-type reconciliation (coerce vs reject) ─────────────────────
    // The Anthropic LLM occasionally hands us values with a near-miss type
    // (e.g. integer for a STRING field). Coerce primitive mismatches that have
    // an unambiguous projection; reject genuine shape mismatches with a clear
    // tool_error so the model retries.

    it('coerces a number into a string for STRING-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: 443322 }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
      expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).url).toBe('443322');
    });

    it('coerces a numeric string into an integer for INTEGER-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'timeoutMs', value: '5000' }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
      expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).timeoutMs).toBe(5000);
    });

    it('rejects a non-integer number for INTEGER-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'timeoutMs', value: 1.5 }, ctx)).rejects.toThrow(/expects an integer/i);
    });

    it('coerces "true"/"false" strings into booleans for BOOLEAN-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'followRedirects', value: 'true' }, ctx);
      expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).followRedirects).toBe(true);
      await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'followRedirects', value: 'False' }, ctx);
      expect((ctx.workingFlowData!.nodes[0].data as Record<string, unknown>).followRedirects).toBe(false);
    });

    it('rejects an arbitrary string for BOOLEAN-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'followRedirects', value: 'maybe' }, ctx)).rejects.toThrow(/expects a boolean/i);
    });

    it('rejects a DROPDOWN value that is not in the options list', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'method', value: 'PATCH' }, ctx)).rejects.toThrow(/expects one of/i);
    });

    it('rejects a { variableName } reference for non-SECRET inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: { variableName: 'KF_VAR_apiKey_abc' } }, ctx)).rejects.toThrow(/variableName.*SECRET/i);
    });

    it('rejects an object value for STRING-typed inputs', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'v-1', 'http.request');
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: { not: 'a string' } }, ctx)).rejects.toThrow(/expects a string/i);
    });
  });

  describe('looksLikeSecret', () => {
    it.each([
      ['sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc', true],
      ['Bearer abcd1234567890', true],
      ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signature_x', true],
      ['hello world', false],
      ['https://example.com', false],
      ['   sk_' + 'live_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', true],
      ['sk_' + 'live_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA   ', true],
      ['AKIAIOSFODNN7EXAMPLE', true],
      ['AIzaSy' + 'A'.repeat(33), true],
      ['github_pat_' + 'A'.repeat(82), true],
      ['hello world again', false],
    ])('detects %p -> %p', (v, expected) => {
      expect(looksLikeSecret(v)).toBe(expected);
    });
  });

  describe('apply_template', () => {
    it('regenerates ids and merges into workingFlowData.nodes on empty flow', async () => {
      const ctx = buildCtx();
      const r = (await applyTemplateTool.handler({ templateId: 't-1' }, ctx)) as { appliedVertexCount: number; appliedEdgeCount: number };
      expect(r.appliedVertexCount).toBeGreaterThan(0);
      expect(ctx.workingFlowData!.nodes.length).toBeGreaterThan(0);
      // SVC-BUG-189: the template's source id must be REGENERATED, not spliced verbatim.
      expect(ctx.workingFlowData!.nodes[0].id).not.toBe('v-new');
    });

    it('SVC-BUG-189: regenerates node + edge ids, rewires edge endpoints, and rewrites config refs', async () => {
      const ctx = buildCtx();
      (ctx.services.templates as { applyTo: jest.Mock }).applyTo = jest.fn().mockResolvedValue({
        vertices: [
          { id: 'src', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } },
          { id: 'dst', type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'core.template', text: 'Hi {{src.body.name}}' } },
        ],
        edges: [{ id: 'e-old', source: 'src', target: 'dst', sourceHandle: 'result', targetHandle: 'in' }],
      });
      await applyTemplateTool.handler({ templateId: 't-2' }, ctx);
      const nodes = ctx.workingFlowData!.nodes;
      const edges = ctx.workingFlowData!.edges;
      // Node ids regenerated (not the template's 'src'/'dst') so instances never share UUIDs.
      expect(nodes.map((n) => n.id)).not.toContain('src');
      expect(nodes.map((n) => n.id)).not.toContain('dst');
      const newSrc = nodes[0].id;
      const newDst = nodes[1].id;
      // Edge rewired to the new node ids + a fresh edge id; handles preserved.
      expect(edges[0].id).not.toBe('e-old');
      expect(edges[0].source).toBe(newSrc);
      expect(edges[0].target).toBe(newDst);
      expect((edges[0] as { sourceHandle?: string }).sourceHandle).toBe('result');
      // Config template expression rewritten from the old ref to the new node id.
      expect((nodes[1].data as { text: string }).text).toBe(`Hi {{${newSrc}.body.name}}`);
    });

    it('takes a step without settings, as an old template may hold one (svc-015-04)', async () => {
      const ctx = buildCtx();
      (ctx.services.templates as { applyTo: jest.Mock }).applyTo = jest.fn().mockResolvedValue({ vertices: [{ id: 'note', type: 'note', position: { x: 0, y: 0 } }], edges: [] });
      await applyTemplateTool.handler({ templateId: 't-3' }, ctx);
      expect(ctx.workingFlowData!.nodes).toMatchObject([{ type: 'note', data: {} }]);
    });

    it('gives the two ends of a loop the new ids of each other (svc-015-04)', async () => {
      const ctx = buildCtx();
      (ctx.services.templates as { applyTo: jest.Mock }).applyTo = jest.fn().mockResolvedValue({
        vertices: [
          { id: 'loop', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', endVertexId: 'end', itemsPath: 'end' } },
          { id: 'end', type: 'component', position: { x: 200, y: 0 }, data: { componentId: 'core.loop-end', loopId: 'loop' } },
        ],
        edges: [],
      });
      await applyTemplateTool.handler({ templateId: 't-3' }, ctx);
      const [loop, end] = ctx.workingFlowData!.nodes;
      expect(loop.data).toMatchObject({ componentId: 'core.loop', endVertexId: end.id, itemsPath: 'end' });
      expect(end.data).toMatchObject({ componentId: 'core.loop-end', loopId: loop.id });
    });

    it('rejects when target flow already has nodes', async () => {
      const ctx = buildCtx();
      pushNode(ctx, 'pre', 'http.request');
      await expect(applyTemplateTool.handler({ templateId: 't-1' }, ctx)).rejects.toThrow(/empty/i);
    });

    // SVC-TEST-151: applyTo's org-scoping call args were never asserted — the
    // default mock (`jest.fn().mockResolvedValue(...)`) accepts ANY arguments,
    // so a regression passing the wrong org (or omitting it) to the template
    // fetch would pass every other test in this block green.
    it('calls templates.applyTo with (organizationId, templateId) — org-scoping of the template fetch', async () => {
      const ctx = buildCtx();
      await applyTemplateTool.handler({ templateId: 't-1' }, ctx);
      expect((ctx.services.templates as { applyTo: jest.Mock }).applyTo).toHaveBeenCalledWith('org-1', 't-1');
    });
  });

  // ── AS1-FU1: isSensitiveKey word-boundary tightening ──────────────────────
  describe('isSensitiveKey (AS1-FU1: camelCase segment matching)', () => {
    // True positives — should be treated as sensitive.
    it.each([
      // Standalone words
      ['key', true],
      ['token', true],
      ['secret', true],
      ['password', true],
      ['authorization', true],
      ['bearer', true],
      ['credential', true],
      // camelCase with sensitive suffix
      ['apiKey', true],
      ['secretKey', true],
      ['accessToken', true],
      ['authToken', true],
      ['bearerToken', true],
      ['credentials', true], // 'credentials' is a single segment in SENSITIVE_KEY_SEGMENTS
      // snake_case / uppercase
      ['API_KEY', true],
      ['ACCESS_TOKEN', true],
      ['SECRET_VALUE', true],
      // UPPER-run prefixes: APIKey, APIToken, APISecret, GCPKey, APIKEY
      // These were false negatives in the original single-pass camelCase splitter
      // because the first pass only handled lower→UPPER boundaries.
      ['APIKey', true],
      ['APIToken', true],
      ['APISecret', true],
      ['GCPKey', true],
      ['APIKEY', true],
      ['ACCESSTOKEN', true],
      // letter/digit boundaries: oauth2Token → [oauth, 2, token], token2, key1
      ['oauth2Token', true],
      ['token2', true],
      ['key1', true],
    ] as [string, boolean][])('isSensitiveKey(%p) → %p', (key, expected) => {
      expect(isSensitiveKey(key)).toBe(expected);
    });

    // False positives FIXED by AS1-FU1 — must NOT trigger.
    it.each([
      // Words that happened to contain a sensitive substring in the old regex
      ['monkey', false],
      ['keywords', false],
      ['jockey', false],
      ['donkey', false],
      // Common non-sensitive camelCase keys
      ['retryCount', false],
      ['pageSize', false],
      ['itemCount', false],
      ['flowId', false],
      ['componentId', false],
      ['displayName', false],
    ] as [string, boolean][])('isSensitiveKey(%p) → %p (false-positive prevention)', (key, expected) => {
      expect(isSensitiveKey(key)).toBe(expected);
    });
  });

  describe('deepScanForSecret', () => {
    it('detects a secret-shaped leaf nested inside an object', () => {
      expect(deepScanForSecret({ creds: { apiKey: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc' } })).toBe(true);
    });

    it('detects a secret-shaped leaf inside an array', () => {
      expect(deepScanForSecret({ tokens: ['ok', 'xoxb-1234567890abcdef'] })).toBe(true);
    });

    it('returns false when no leaf looks like a secret', () => {
      expect(deepScanForSecret({ name: 'My Slack', label: 'hello world', n: 42, flag: true })).toBe(false);
    });

    it('is cycle-safe', () => {
      const obj: Record<string, unknown> = { name: 'safe' };
      obj.self = obj;
      expect(deepScanForSecret(obj)).toBe(false);
    });

    // KEY-BASED BYPASS CASES (P0.1 Phase 2)

    it('detects Anthropic sk-ant-api03 token (key-blind miss in Phase 1)', () => {
      // sk-ant-api03-… does not match any PATTERNS regex — only caught by isSensitiveKey('apiKey')
      expect(deepScanForSecret({ apiKey: 'sk-ant-api03-EXAMPLE0000000000000000000000000000000000000000000' })).toBe(true);
    });

    it('detects OpenAI sk-proj token (key-blind miss in Phase 1)', () => {
      expect(deepScanForSecret({ apiKey: 'sk-proj-abc123XYZ' })).toBe(true);
    });

    it('detects generic password value (key-blind miss in Phase 1)', () => {
      expect(deepScanForSecret({ password: 'hunter2' })).toBe(true);
    });

    it('detects numeric token value under a sensitive key', () => {
      // A numeric token (e.g. authToken: 12345) — value-only detection misses it because
      // typeof value !== 'string'; key-based detection must catch it.
      expect(deepScanForSecret({ authToken: 12345 })).toBe(true);
    });

    it('does NOT flag numeric leaf under a non-sensitive key', () => {
      expect(deepScanForSecret({ retryCount: 3 })).toBe(false);
    });
  });

  describe('redactSecretsDeep', () => {
    it('replaces only secret-shaped leaves with the sentinel and leaves the input unmutated', () => {
      const input = { name: 'My Stripe', creds: { apiKey: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc', region: 'us-east-1' } };
      const out = redactSecretsDeep(input);
      expect(out).toEqual({ name: 'My Stripe', creds: { apiKey: SECRET_REDACTION_SENTINEL, region: 'us-east-1' } });
      // Original object is not mutated.
      expect(input.creds.apiKey).toBe('sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc');
    });

    it('redacts secret-shaped leaves inside arrays', () => {
      const out = redactSecretsDeep({ tokens: ['xoxb-1234567890abcdef', 'plain'] });
      expect(out).toEqual({ tokens: [SECRET_REDACTION_SENTINEL, 'plain'] });
    });

    // KEY-BASED BYPASS CASES (P0.1 Phase 2)

    it('redacts sk-ant-api03 token under "apiKey" (key-based)', () => {
      const out = redactSecretsDeep({ apiKey: 'sk-ant-api03-EXAMPLE0000000000000000000000000000000000000000000' });
      expect(out).toEqual({ apiKey: SECRET_REDACTION_SENTINEL });
    });

    it('redacts plain password string under "password" (key-based)', () => {
      const out = redactSecretsDeep({ password: 'hunter2' });
      expect(out).toEqual({ password: SECRET_REDACTION_SENTINEL });
    });

    it('redacts numeric token value under "authToken" (key-based, non-string)', () => {
      const out = redactSecretsDeep({ authToken: 12345 });
      expect(out).toEqual({ authToken: SECRET_REDACTION_SENTINEL });
    });

    it('redacts all three bypass cases together in a single object', () => {
      const out = redactSecretsDeep({
        credsJson: {
          apiKey: 'sk-ant-api03-EXAMPLE0000000000000000000000000000000000000000000',
          password: 'hunter2',
          authToken: 12345,
        },
      });
      expect(out).toEqual({
        credsJson: {
          apiKey: SECRET_REDACTION_SENTINEL,
          password: SECRET_REDACTION_SENTINEL,
          authToken: SECRET_REDACTION_SENTINEL,
        },
      });
    });

    it('does NOT redact numeric leaf under a non-sensitive key', () => {
      const out = redactSecretsDeep({ retryCount: 3 });
      expect(out).toEqual({ retryCount: 3 });
    });
  });

  describe('create_connector_instance — credential leak guard', () => {
    it('svc-994-04: links no stored secret, because that takes SECRET_MANAGE', () => {
      const input = { vendor: 'stripe', name: 'My Stripe' };
      expect(createConnectorInstanceTool.inputSchema.safeParse(input).success).toBe(true);
      expect(createConnectorInstanceTool.inputSchema.safeParse({ ...input, secretRefId: '11111111-1111-4111-8111-111111111111' }).success).toBe(false);
    });

    it('throws a tool_error when credsJson contains a secret-shaped string', async () => {
      const ctx = buildCtx();
      await expect(createConnectorInstanceTool.handler({ connectorId: '11111111-1111-1111-1111-111111111111', name: 'My Stripe', credsJson: { apiKey: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc' } }, ctx)).rejects.toThrow(/request_user_input/i);
    });

    it('does NOT throw for non-secret credsJson values', async () => {
      const ctx = buildCtx({
        services: {
          ...buildCtx().services,
          connectorInstances: {
            create: jest.fn().mockResolvedValue({ connectorInstanceId: 'ci-1', name: 'My Ollama', connector: { vendor: 'ollama' } }),
          },
        },
      });
      const r = (await createConnectorInstanceTool.handler({ connectorId: '11111111-1111-1111-1111-111111111111', name: 'My Ollama', credsJson: { baseUrl: 'https://ollama.example.com' } }, ctx)) as { connectorInstanceId: string };
      expect(r.connectorInstanceId).toBe('ci-1');
    });
  });

  describe('update_connector_instance — credential leak guard', () => {
    it('throws a tool_error when credsJson contains a secret-shaped string', async () => {
      const ctx = buildCtx();
      await expect(updateConnectorInstanceTool.handler({ connectorInstanceId: '22222222-2222-2222-2222-222222222222', credsJson: { token: 'xoxb-1234567890abcdef' } }, ctx)).rejects.toThrow(/request_user_input/i);
    });
  });
});
