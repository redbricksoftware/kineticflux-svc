import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO, type FlowNode, InputTypeENUM, VERTEX_SAMPLE_OUTPUTS_KEY, VertexSampleSourceENUM } from '@kineticflux/shared-dto';
import { applyBlanking } from './templateBlanking.js';

// ── Fixtures — REAL FLAT node shape ──────────────────────────────────────────
// A component's saved field value lives FLAT at `node.data[fieldName]` (sibling
// of `componentId`). The old spec fabricated a phantom `data.node.template`
// shape real graphs never have — which is exactly why the no-op blanker stayed
// green (SVC-TEST-153). These fixtures mirror the persisted DB shape.

const COMPONENT_ID = 'slack.post_message';

function manifest(): ComponentManifestDTO {
  return {
    componentId: COMPONENT_ID,
    vendor: 'slack',
    name: 'post_message',
    displayName: 'Post Message',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.CONNECTOR,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [
      { type: InputTypeENUM.SECRET, name: 'apiKey', displayName: 'API Key' },
      { type: InputTypeENUM.SECRET_FILE, name: 'cert', displayName: 'Client Cert', fileTypes: ['.pem'] },
      { type: InputTypeENUM.CONNECTOR_INSTANCE, name: 'connectorInstanceId', displayName: 'Connection', vendor: 'slack' },
      { type: InputTypeENUM.STRING, name: 'channel', displayName: 'Channel' },
      { type: InputTypeENUM.STRING, name: 'text', displayName: 'Message' },
    ],
    outputs: [],
  };
}

const MANIFESTS: ReadonlyMap<string, ComponentManifestDTO> = new Map([[COMPONENT_ID, manifest()]]);

/** Build a flat component node: `data` carries componentId + field values. */
function node(id: string, data: Record<string, unknown>): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID, ...data } };
}

/** Typed accessor for a flat field value in the output. */
function field(out: FlowNode[], nodeId: string, fieldName: string): unknown {
  return out.find((n) => n.id === nodeId)?.data?.[fieldName];
}

const SECRET_REF_UUID = '018f4e2a-1b2c-7d3e-8f90-1a2b3c4d5e6f'; // canonical UUID — content heuristic EXEMPTS it
const ANTHROPIC_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
const SLACK_TOKEN = 'xoxb-1234567890abcdefghij';

describe('applyBlanking — flat manifest-driven secret blanking (SVC-SEC-146)', () => {
  it('deletes a SECRET-typed field holding a bare secretRefId UUID even with empty blankedFields', () => {
    // The bare UUID is content-heuristic-EXEMPT (canonical UUID) — only the
    // manifest input TYPE catches it. This is the core kill-chain fix.
    const nodes = [node('n1', { apiKey: SECRET_REF_UUID, channel: '#newhire' })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'apiKey')).toBeUndefined();
    expect(field(out, 'n1', 'channel')).toBe('#newhire');
  });

  it('deletes a SECRET-typed field even when its value is weak/low-entropy plaintext', () => {
    // Manifest gate, not entropy: a weak secret ('hunter2') is still a secret.
    const nodes = [node('n1', { apiKey: 'hunter2' })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'apiKey')).toBeUndefined();
  });

  it('deletes a SECRET_FILE-typed field', () => {
    const nodes = [node('n1', { cert: '-----BEGIN CERTIFICATE-----' })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'cert')).toBeUndefined();
  });

  it('deletes a CONNECTOR_INSTANCE-typed field (org-specific binding, useless cross-org)', () => {
    const nodes = [node('n1', { connectorInstanceId: SECRET_REF_UUID })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'connectorInstanceId')).toBeUndefined();
  });

  it('deletes a plain STRING field whose value LOOKS like a raw credential (server-authoritative, NOT client-driven)', () => {
    const nodes = [node('n1', { text: ANTHROPIC_KEY })];
    const out = applyBlanking(nodes, [], MANIFESTS); // empty blankedFields — server catches it
    expect(field(out, 'n1', 'text')).toBeUndefined();
  });

  it('preserves a normal (non-secret, non-secret-shaped) config field', () => {
    const nodes = [node('n1', { channel: '#newhire', text: 'Welcome aboard!' })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'channel')).toBe('#newhire');
    expect(field(out, 'n1', 'text')).toBe('Welcome aboard!');
  });

  it('honours the client blankedFields opt-in for an OPTIONAL field', () => {
    const nodes = [node('n1', { channel: '#newhire', text: 'Welcome aboard!' })];
    const out = applyBlanking(nodes, [{ nodeId: 'n1', fieldName: 'text' }], MANIFESTS);
    expect(field(out, 'n1', 'text')).toBeUndefined(); // opted-in
    expect(field(out, 'n1', 'channel')).toBe('#newhire'); // not opted-in, kept
  });

  it('never touches reserved framework keys (componentId, componentVersion, errorPolicy)', () => {
    const nodes: FlowNode[] = [
      {
        id: 'n1',
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: COMPONENT_ID, componentVersion: 2, errorPolicy: { onError: 'continue' }, apiKey: SECRET_REF_UUID },
      },
    ];
    const out = applyBlanking(nodes, [], MANIFESTS);
    const data = out[0].data;
    expect(data.componentId).toBe(COMPONENT_ID);
    expect(data.componentVersion).toBe(2);
    expect(data.errorPolicy).toEqual({ onError: 'continue' });
    expect(data.apiKey).toBeUndefined(); // still blanked
  });

  it('fail-safe for an unknown componentId: secret-shaped strings still blanked, ordinary strings kept', () => {
    // No manifest for this componentId → the type gate cannot fire; the content
    // heuristic must still catch secret-shaped plaintext.
    const nodes: FlowNode[] = [
      {
        id: 'n1',
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: 'unknown.component', token: SLACK_TOKEN, apiKey: 'hunter2', label: 'just a label' },
      },
    ];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'apiKey')).toBeUndefined(); // by its name (svc-941-02)
    expect(field(out, 'n1', 'token')).toBeUndefined();
    expect(field(out, 'n1', 'label')).toBe('just a label');
  });

  it('does not mutate the input graph', () => {
    const nodes = [node('n1', { apiKey: SECRET_REF_UUID, channel: '#newhire' })];
    applyBlanking(nodes, [], MANIFESTS);
    expect(nodes[0].data.apiKey).toBe(SECRET_REF_UUID);
  });

  it('silently no-ops when blankedFields references a missing node or field', () => {
    const nodes = [node('n1', { channel: '#newhire' })];
    const out = applyBlanking(
      nodes,
      [
        { nodeId: 'missing', fieldName: 'whatever' },
        { nodeId: 'n1', fieldName: 'missing' },
      ],
      MANIFESTS,
    );
    expect(field(out, 'n1', 'channel')).toBe('#newhire');
  });

  it('handles non-string field values without throwing (kept unless manifest-locked)', () => {
    const nodes = [node('n1', { channel: '#ops', text: 'hi', flag: true, count: 3 })];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(field(out, 'n1', 'flag')).toBe(true);
    expect(field(out, 'n1', 'count')).toBe(3);
  });

  it('handles a node with empty data gracefully', () => {
    const nodes: FlowNode[] = [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: {} }];
    const out = applyBlanking(nodes, [], MANIFESTS);
    expect(out[0].data).toEqual({});
  });
});

// ── SVC-SEC-171: captured-run sample data must never cross an org boundary ───
describe('applyBlanking — captured-run sample data', () => {
  const authored = { label: 'Example', data: { name: 'Jane Example' }, source: VertexSampleSourceENUM.USER_PASTED };
  const captured = {
    label: 'From last run',
    data: { ssn: '123-45-6789', email: 'real.person@customer.example' },
    source: VertexSampleSourceENUM.CAPTURED_RUN,
    capturedFromRunId: SECRET_REF_UUID,
    capturedAt: '2026-07-20T10:00:00.000Z',
  };

  it('strips the captured sample and keeps the hand-authored one', () => {
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [authored, captured] })], [], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toEqual([authored]);
  });

  it('drops the key entirely when every sample was captured, restoring the manifest fallback', () => {
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [captured] })], [], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toBeUndefined();
  });

  it('leaves an all-hand-authored sample list untouched (the authoring aid still ships)', () => {
    const samples = [authored, authored];
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: samples })], [], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toEqual(samples);
  });

  it('honours an explicit opt-in to blank the sample field wholesale', () => {
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [authored] })], [{ nodeId: 'n1', fieldName: VERTEX_SAMPLE_OUTPUTS_KEY }], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toBeUndefined();
  });

  it('deletes the whole key when a hand-authored sample has a credential pasted into it', () => {
    const poisoned = { label: 'Example', data: { headers: { Authorization: `Bearer ${ANTHROPIC_KEY}` } }, source: VertexSampleSourceENUM.USER_PASTED };
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [poisoned] })], [], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toBeUndefined();
  });

  it('fails closed on a malformed (non-array) sample value', () => {
    const out = applyBlanking([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: { rogue: true } })], [], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toBeUndefined();
  });

  it('does not mutate the caller graph', () => {
    const samples = [authored, captured];
    const nodes = [node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: samples })];
    applyBlanking(nodes, [], MANIFESTS);
    expect(nodes[0].data?.[VERTEX_SAMPLE_OUTPUTS_KEY]).toHaveLength(2);
  });
});

// ── SVC-SEC-172: object/array-valued fields hide credentials ─────────────────
describe('applyBlanking — nested credentials in object/array-valued fields', () => {
  it('deletes a DATA-typed headers object carrying a bearer token (the reported leak)', () => {
    // http-request declares `headers` as Input.data(...), so the stored value is
    // an object the old string-only heuristic never looked inside.
    const out = applyBlanking([node('n1', { headers: { Authorization: `Bearer ${ANTHROPIC_KEY}` }, channel: '#ops' })], [], MANIFESTS);
    expect(field(out, 'n1', 'headers')).toBeUndefined();
    expect(field(out, 'n1', 'channel')).toBe('#ops');
  });

  it('deletes a credential nested deep inside a config object, and inside an array', () => {
    const out = applyBlanking([node('n1', { cfg: { auth: { nested: [{ apiKey: SLACK_TOKEN }] } }, rows: [{ token: ANTHROPIC_KEY }] })], [], MANIFESTS);
    expect(field(out, 'n1', 'cfg')).toBeUndefined();
    expect(field(out, 'n1', 'rows')).toBeUndefined();
  });

  it('keeps an ordinary {key,value} table config — the structural `key` column is not a credential', () => {
    const rows = [{ key: 'Content-Type', value: 'application/json' }];
    const out = applyBlanking([node('n1', { headers: rows })], [], MANIFESTS);
    expect(field(out, 'n1', 'headers')).toEqual(rows);
  });

  it('keeps an ordinary data-mapper config object', () => {
    const cfg = { mappings: [{ sourcePath: 'worker.legalName', targetPath: 'employee.name' }] };
    const out = applyBlanking([node('n1', { mapper: cfg })], [], MANIFESTS);
    expect(field(out, 'n1', 'mapper')).toEqual(cfg);
  });
});
