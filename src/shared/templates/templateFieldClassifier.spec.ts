import { ComponentCategoryENUM, ComponentKindENUM, type ComponentManifestDTO, type FlowNode, InputTypeENUM, VERTEX_SAMPLE_OUTPUTS_KEY, VertexSampleSourceENUM } from '@kineticflux/shared-dto';
import { blankSecretFieldsForServe } from './templateFieldClassifier.js';

// ── Fixtures — REAL FLAT node shape ──────────────────────────────────────────
// A component's saved field value lives FLAT at `node.data[fieldName]` (sibling
// of `componentId`). `blankSecretFieldsForServe` is the serve/clone backstop:
// it must strip the SAME server-authoritative fields publish-time applyBlanking
// does — SECRET / SECRET_FILE / CONNECTOR_INSTANCE + content heuristic — with NO
// client opt-in, so a HISTORICAL template (published while the blanker was a
// no-op) is stripped when served AND when cloned/installed.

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

function node(id: string, data: Record<string, unknown>): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID, ...data } };
}

function field(out: FlowNode[], nodeId: string, fieldName: string): unknown {
  return out.find((n) => n.id === nodeId)?.data?.[fieldName];
}

const SECRET_REF_UUID = '018f4e2a-1b2c-7d3e-8f90-1a2b3c4d5e6f'; // canonical UUID — content heuristic EXEMPTS it
const ANTHROPIC_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
const SLACK_TOKEN = 'xoxb-1234567890abcdefghij';

describe('blankSecretFieldsForServe — serve/clone secret backstop (SVC-SEC-146)', () => {
  it('deletes a SECRET-typed field holding a bare secretRefId UUID (content-heuristic-exempt — only the manifest TYPE catches it)', () => {
    const nodes = [node('n1', { apiKey: SECRET_REF_UUID, channel: '#newhire' })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'apiKey')).toBeUndefined();
    expect(field(out, 'n1', 'channel')).toBe('#newhire');
  });

  it('deletes a plain text field that is named like a credential, and keeps ordinary keys and tokens (runner-202-01)', () => {
    const names = ['verifyToken', 'apiKey', 'pageToken', 'projectKey', 'issueKey', 'key'];
    const plain = { ...manifest(), componentId: 'x.trigger', inputs: names.map((name) => ({ type: InputTypeENUM.STRING, name, displayName: name })) } as ComponentManifestDTO;
    const nodes: FlowNode[] = [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'x.trigger', ...Object.fromEntries(names.map((n) => [n, 'mytoken1'])) } }];
    const [out] = blankSecretFieldsForServe(nodes, new Map([['x.trigger', plain]]));
    expect(Object.keys(out.data)).toEqual(['componentId', 'pageToken', 'projectKey', 'issueKey', 'key']);
    const expression: FlowNode[] = [{ ...nodes[0], data: { componentId: 'x.trigger', apiKey: '{{start.key}}', verifyToken: '' } }];
    expect(blankSecretFieldsForServe(expression, new Map([['x.trigger', plain]]))).toEqual(expression);
  });

  it('deletes a SECRET_FILE-typed field', () => {
    const nodes = [node('n1', { cert: '-----BEGIN CERTIFICATE-----' })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'cert')).toBeUndefined();
  });

  it('deletes a CONNECTOR_INSTANCE-typed field (org-specific binding, dangling cross-org)', () => {
    const nodes = [node('n1', { connectorInstanceId: SECRET_REF_UUID })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'connectorInstanceId')).toBeUndefined();
  });

  it('deletes a plain STRING field whose value LOOKS like a raw credential (content heuristic)', () => {
    const nodes = [node('n1', { text: ANTHROPIC_KEY })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'text')).toBeUndefined();
  });

  it('preserves a normal (non-secret, non-secret-shaped) config field', () => {
    const nodes = [node('n1', { channel: '#newhire', text: 'Welcome aboard!' })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'channel')).toBe('#newhire');
    expect(field(out, 'n1', 'text')).toBe('Welcome aboard!');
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
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    const data = out[0].data;
    expect(data.componentId).toBe(COMPONENT_ID);
    expect(data.componentVersion).toBe(2);
    expect(data.errorPolicy).toEqual({ onError: 'continue' });
    expect(data.apiKey).toBeUndefined();
  });

  it('fail-safe for an unknown componentId: secret-shaped strings still blanked, ordinary strings kept', () => {
    const nodes: FlowNode[] = [
      {
        id: 'n1',
        type: 'component',
        position: { x: 0, y: 0 },
        data: { componentId: 'unknown.component', token: SLACK_TOKEN, label: 'just a label' },
      },
    ];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'token')).toBeUndefined();
    expect(field(out, 'n1', 'label')).toBe('just a label');
  });

  it('does not mutate the input graph', () => {
    const nodes = [node('n1', { apiKey: SECRET_REF_UUID, channel: '#newhire' })];
    blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(nodes[0].data.apiKey).toBe(SECRET_REF_UUID);
  });

  it('returns the ORIGINAL node reference when nothing is blanked (no data:{} churn)', () => {
    // A secret-free node — incl. one with no `data` at all — must pass through
    // untouched so serve/clone callers keep their exact stored node shape.
    const plain = node('n1', { channel: '#ops' });
    const bare: FlowNode = { id: 'n2', type: 'component', position: { x: 0, y: 0 } } as FlowNode;
    const out = blankSecretFieldsForServe([plain, bare], MANIFESTS);
    expect(out[0]).toBe(plain);
    expect(out[1]).toBe(bare);
  });

  it('handles non-string field values without throwing (kept unless manifest-locked)', () => {
    const nodes = [node('n1', { channel: '#ops', text: 'hi', flag: true, count: 3 })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'flag')).toBe(true);
    expect(field(out, 'n1', 'count')).toBe(3);
  });
});

// The backstop matters most for rows written BEFORE these fixes: a template
// published while captured samples still shipped must shed them on the way out
// and on the way into the installing org's flow.
describe('blankSecretFieldsForServe — captured samples + nested credentials (SVC-SEC-171/172)', () => {
  const authored = { label: 'Example', data: { name: 'Jane Example' }, source: VertexSampleSourceENUM.USER_PASTED };
  const captured = {
    label: 'From last run',
    data: { ssn: '123-45-6789' },
    source: VertexSampleSourceENUM.CAPTURED_RUN,
    capturedFromRunId: SECRET_REF_UUID,
    capturedAt: '2026-07-20T10:00:00.000Z',
  };

  it('strips captured samples from an already-stored template row, keeping the authored ones', () => {
    const out = blankSecretFieldsForServe([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [authored, captured] })], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toEqual([authored]);
  });

  it('drops the key when every stored sample was captured', () => {
    const out = blankSecretFieldsForServe([node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [captured] })], MANIFESTS);
    expect(field(out, 'n1', VERTEX_SAMPLE_OUTPUTS_KEY)).toBeUndefined();
  });

  it('deletes an object-valued field carrying a nested bearer token', () => {
    const out = blankSecretFieldsForServe([node('n1', { headers: { Authorization: `Bearer ${ANTHROPIC_KEY}` } })], MANIFESTS);
    expect(field(out, 'n1', 'headers')).toBeUndefined();
  });

  it('keeps an ordinary table config and returns the node by identity when nothing changes', () => {
    const nodes = [node('n1', { headers: [{ key: 'Accept', value: 'application/json' }] })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(out[0]).toBe(nodes[0]);
  });

  it('leaves an all-authored sample list untouched and returns the node by identity', () => {
    const nodes = [node('n1', { [VERTEX_SAMPLE_OUTPUTS_KEY]: [authored] })];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(out[0]).toBe(nodes[0]);
  });

  it('still catches a nested credential on a node whose componentId has no manifest', () => {
    const nodes: FlowNode[] = [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'unknown.component', cfg: { apiToken: SLACK_TOKEN } } }];
    const out = blankSecretFieldsForServe(nodes, MANIFESTS);
    expect(field(out, 'n1', 'cfg')).toBeUndefined();
  });
});
