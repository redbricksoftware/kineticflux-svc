import { runDeterministicScan, SCANNER_VERSION } from './communityTemplateScan.rules.js';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';

/** Minimal node in the shape templateBlanking walks: node.data.node.template.<field>.value */
function nodeWith(fields: Record<string, unknown>, id = 'n1'): FlowNode {
  const template: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) template[k] = { value: v, _input_type: 'StrInput' };
  return { id, data: { node: { template } } } as unknown as FlowNode;
}

describe('runDeterministicScan', () => {
  it('exposes a scanner version', () => {
    expect(SCANNER_VERSION).toBe(1);
  });

  it('clean graph produces no findings', () => {
    expect(runDeterministicScan([nodeWith({ channel: '#general', url: 'https://api.example.com/v1' })])).toEqual([]);
  });

  it('flags secret-shaped strings (vendor prefix and high entropy)', () => {
    const findings = runDeterministicScan([nodeWith({ apiKey: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' })]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n1' && f.field?.includes('apiKey'))).toBe(true);
  });

  it('flags credentials embedded in URLs (query param and userinfo)', () => {
    const findings = runDeterministicScan([nodeWith({ a: 'https://api.example.com/x?token=abc123', b: 'https://user:pass@example.com/x' })]);
    expect(findings.filter((f) => f.code === 'credential_in_url')).toHaveLength(2);
  });

  it('flags broadened credential query-param shapes (Fix wave 1 minor finding)', () => {
    const findings = runDeterministicScan([nodeWith({ a: 'https://x.com/y?client_secret=abc' })]);
    expect(findings.some((f) => f.code === 'credential_in_url' && f.field?.includes('.a.'))).toBe(true);
  });

  it('flags private-IP / metadata / localhost targets', () => {
    const findings = runDeterministicScan([nodeWith({ a: 'http://169.254.169.254/latest/meta-data', b: 'http://10.0.0.5/hook', c: 'http://localhost:11434' })]);
    expect(findings.filter((f) => f.code === 'private_target')).toHaveLength(3);
  });

  it('flags IPv6-bracketed private targets (Fix wave 1 critical finding)', () => {
    const findings = runDeterministicScan([nodeWith({ a: 'http://[::1]/', b: 'http://[fe80::1]/', c: 'http://[fc00::1]/internal' })]);
    expect(findings.filter((f) => f.code === 'private_target')).toHaveLength(3);
  });

  it('flags numeric-encoded IPv4 private targets', () => {
    const findings = runDeterministicScan([nodeWith({ a: 'http://2130706433/' })]);
    expect(findings.some((f) => f.code === 'private_target' && f.field?.includes('.a.'))).toBe(true);
  });

  it('flags email addresses in default values', () => {
    const findings = runDeterministicScan([nodeWith({ to: 'ada.lovelace@example.com' })]);
    expect(findings.some((f) => f.code === 'pii_email')).toBe(true);
  });

  it('does not flag KF template expressions or UUIDs', () => {
    expect(runDeterministicScan([nodeWith({ ref: '{{trigger.body.email}}', id: '0197d000-0000-7000-8000-000000000001' })])).toEqual([]);
  });

  // spec-2 §12 hardening: scan ANYWHERE in the graph, not just template[field].value.
  it('flags a secret hidden in the node label (outside template)', () => {
    const node = { id: 'n2', data: { label: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS', node: { template: {} } } } as unknown as FlowNode;
    const findings = runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n2' && f.field?.includes('label'))).toBe(true);
  });

  it("flags a secret in a field's non-`value` sub-key", () => {
    const node = { id: 'n3', data: { node: { template: { url: { value: 'https://ok.example.com', fallback: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' } } } } } as unknown as FlowNode;
    const findings = runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('fallback'))).toBe(true);
  });

  it('flags a secret carried on an edge', () => {
    const edge = { id: 'e1', data: { note: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' } };
    const findings = runDeterministicScan([], [edge]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'edge:e1')).toBe(true);
  });

  it('flags a secret in a field whose NAME collides with a manifest-prose key (title/description)', () => {
    // Regression guard: many connectors declare inputs literally named `title`
    // or `description`. The prose skip must gate on the value TYPE (string) not
    // the key name, so a field OBJECT named `title` is still descended into and
    // its `.value` scanned. (A bare key-name skip silently re-hid these.)
    const node = {
      id: 'n5',
      data: {
        node: {
          template: {
            title: { value: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS', display_name: 'Title', _input_type: 'StrInput' },
            description: { value: 'http://169.254.169.254/latest/meta-data', _input_type: 'StrInput' },
          },
        },
      },
    } as unknown as FlowNode;
    const findings = runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('title'))).toBe(true);
    expect(findings.some((f) => f.code === 'private_target' && f.field?.includes('description'))).toBe(true);
  });

  it('does NOT flag developer-authored manifest prose (info/display_name/description)', () => {
    // A real saved graph embeds the component manifest; its prose commonly holds
    // example emails/URLs. Scanning it would flood PENDING_REVIEW and defeat the
    // clean→LIVE fast path, so MANIFEST_PROSE_KEYS are skipped.
    const node = {
      id: 'n4',
      data: {
        node: {
          display_name: 'HTTP Request',
          description: 'Calls an API, e.g. https://api.example.com — contact ops@example.com for help.',
          template: {
            url: {
              value: 'https://public.example.com/v1',
              info: 'Try http://10.0.0.1/internal or email admin@example.com',
              display_name: 'URL',
            },
          },
        },
      },
    } as unknown as FlowNode;
    expect(runDeterministicScan([node])).toEqual([]);
  });
});
