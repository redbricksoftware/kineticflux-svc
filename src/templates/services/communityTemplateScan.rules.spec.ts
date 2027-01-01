import { jest as jestEsm } from '@jest/globals';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { ALL_MANIFESTS } from '../../catalog/catalog.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

// Mock node:dns/promises so we can model resolved addresses / NXDOMAIN / hangs
// without ever touching the real network — same pattern as fetchPinned.spec.ts,
// which this rule's DNS-resolution layer is built on top of (resolveAllAddresses
// is reused verbatim, not reimplemented, so the mock plumbing must match).
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));

const { runDeterministicScan, SCANNER_VERSION, MAX_DNS_LOOKUPS_PER_SCAN } = await import('./communityTemplateScan.rules.js');
const { MAX_FIELD_LENGTH, TemplateScanFindings } = await import('./templateScanFindings.js');

/** A public, non-blocked IPv4 used to model a "resolves cleanly" DNS name. */
const PUBLIC_IP = { address: '93.184.216.34', family: 4 };
/** A blocked (link-local/metadata) IPv4 used to model DNS-rebinding. */
const METADATA_IP = { address: '169.254.169.254', family: 4 };

// The canonical detectable secret used throughout — matches the Anthropic
// vendor-prefix pattern (^sk-ant-[A-Za-z0-9_-]{20,}$) in looksLikeSecret.
const SECRET = 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS';

/**
 * A REAL FLAT node: a component's saved field values live FLAT at
 * `node.data[fieldName]` (siblings of `componentId`). There is NO
 * `node.data.node.template` — the old spec fabricated that phantom langflow
 * shape (SVC-TEST-152). `field` finding paths are therefore `data.<fieldName>`.
 */
function nodeWith(fields: Record<string, unknown>, id = 'n1'): FlowNode {
  return { id, type: 'component', data: { componentId: 'test.component', ...fields } } as unknown as FlowNode;
}

describe('runDeterministicScan', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('what stands inside a longer text (svc-107-03, svc-912-01)', () => {
    const codes = async (text: unknown, key = 'note') => (await runDeterministicScan([nodeWith({ [key]: text })])).map((f) => f.code);

    it.each([
      ['in prose', `Use key ${SECRET} for this`],
      ['in a JSON text', `{"k":"${SECRET}"}`],
      ['in the headers as JSON', '{"Authorization":"Basic YWxhZGRpbjpvcGVuc2VzYW1l"}'],
      ['in code', `const key = "${SECRET}";`],
      ['within an expression', `{{ call("x${SECRET}") }} or {{ y ? "key ${SECRET}" : 1 }}`],
      ['cut by an empty expression', `${SECRET.slice(0, 12)}{{''}}${SECRET.slice(12)}`],
      ['cut by characters that nobody sees', `Key ${SECRET.slice(0, 12)}\u200b${SECRET.slice(12)}`],
      ['with letters of another alphabet', `Key ${SECRET.replace('sk-ant', 'ѕk-аnt')}`],
      ['in full-width letters', `Key ${SECRET.replace('sk-ant', 'ｓｋ－ａｎｔ')}`],
      ['in the address of a database', 'connect to postgres://admin:Zx9kQ2mP4v@db.example.invalid/x now'],
    ])('a secret %s', async (_name, text) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes(text)).toContain('secret_shaped_value');
    });

    it('a secret in the name of a field', async () => {
      expect(await codes('x', `token:${SECRET}`)).toContain('secret_shaped_value');
    });

    it.each([
      ["fetch('http://10.0.0.5/x')"],
      ['call http://169.254.169.254/latest'],
      ['see (http://10.0.0.5), please'],
      ['{"url":"http:\\/\\/10.0.0.5\\/x"}'],
      ['http:/10.0.0.5/x'],
      ["http://169.254.169.254{{''}}/latest"],
      ['http://169.254.169.254{{ x }}/latest'],
      ["http://169.254.{{'169.254'}}/latest"],
      ['http://{{ name }}.internal/x'],
      ['first https://{{ host }}/x and then http://localhost./x'],
    ])('a private target: %s', async (text) => {
      expect(await codes(text)).toContain('private_target');
      expect(dns.lookup).not.toHaveBeenCalled();
    });

    it('every address of a text is checked, not only the first', async () => {
      dns.lookup.mockImplementation((host: string) => Promise.resolve([host === 'b.example.com' ? METADATA_IP : PUBLIC_IP]));
      expect(await codes('a https://a.example.com/x, b https://b.example.com/x?key=abc')).toEqual(expect.arrayContaining(['private_target', 'credential_in_url']));
    });

    it('an address that cannot be read goes to a person, and is not repeated', async () => {
      const [finding, ...more] = await runDeterministicScan([nodeWith({ note: 'call http://10.0.0.5:99999/abc' })]);
      expect(more).toEqual([]);
      expect(finding).toMatchObject({ code: 'unverified_target', field: 'data.note' });
      expect(finding.detail).not.toContain('abc');
    });

    it.each([
      ['https://{{ subdomain }}.example.com/v1?token={{ token }}'],
      ['https://{{ host }}/x and {{ base }}/y'],
      ['https://{{ user }}:{{ password }}@example.com/x'],
      ["if (url.startsWith('https://')) { return 'http://' + host; }"],
      ['Sends a message to a channel. Keep the key in a secret: http or https, a/b.'],
      ['{"Authorization":"Bearer {{ token }}","Accept":"application/json"}'],
    ])('stays clean: %s', async (text) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes(text)).toEqual([]);
    });

    it.each([
      ['http://example.com|@169.254.169.254/x'],
      ['http://a,b@169.254.169.254/x'],
      ["http://a'b;c)d@169.254.169.254/x"],
      ['http://<b>@169.254.169.254/x'],
      ['http://169.254\t.169.254/x'],
      ['\n http://169.254.\r\n169.254/x'],
      ['http:169.254.169.254/x'],
      ['https:///169.254.169.254/x'],
      ['call http://example.com|@169.254.169.254/x now'],
      ['call http://<b>@169.254.169.254/x now'],
      ['call http://a,{{ x }}@169.254.169.254/x now'],
      ["fetch('http://a,b@169.254.169.254/x')"],
      ['fetch(`http://a"b@169.254.169.254/x`)'],
    ])('an address whose host is written so that the text seems to end before it: %s', async (text) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes(text)).toContain('private_target');
    });

    it('a public host behind such an end goes to a person as well', async () => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes('call http://example.com|@other.example.com/x now')).toEqual(['credential_in_url']);
    });

    it.each([
      ['Authorization: Bearer <token>'],
      ['Authorization: Bearer <your-access-token>'],
      ['Bearer YOUR_API_KEY'],
      ['{"Authorization":"Bearer YOUR_API_KEY"}'],
      ['{"token":"string"}'],
      ['{"api_key": "<api key>", "password": "your-password"}'],
      ['curl -u user:pass https://example.com/x'],
      ['curl -u "username:password" https://example.com/x'],
      ['https://[your-domain]/api'],
      ['Call https://<your-domain>/api or https://[tenant].example.com/api'],
      ['https://%s/x'],
      ['https://example.com:PORT/x'],
      ['curl -H "Authorization: Bearer <token>" https://api2.example.com/v1/users/12345678?page=2'],
      ['{"token":"string","version":"a1b2c3d4e5"}'],
      ['api_key = "YOUR_API_KEY" # replace this with the credentials of your account'],
      ['{"url":"https://example.com","handle":"@bob"}'],
      ['https://a.example.com/x\nhttps://b.example.com/x'],
      ['https://docs.example.com\nThe guide'],
      ['Send <name> your invoice INV-2026-000123'],
      ['Hello <user name>, the key date for order ORD-88213-XK is near'],
      ['Bearer <token> for the project 7c9e6679-7425-40de-944b-e07fc1f90ae7'],
      ['Send <key> for order ORD-88213-XK'],
      ['Bearer <token> with version v2.14.3-beta.12'],
      ['Bearer <token> for api.example.com/v1/customers'],
      ['api_key = <key>, model claude-sonnet-4-5-20250929 or gpt-4o-mini-2024-07-18'],
      ['"api_key": "YOUR_API_KEY", from 2026-12-23T10:15:00.000Z to 2026-12-24 at 10:15:00.'],
    ])('a placeholder is clean: %s', async (text) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes(text)).toEqual([]);
    });

    it.each([
      ['a secret after a placeholder', 'Bearer <token> Zx9kQ2mP4vL8nR5t', 'secret_shaped_value'],
      ['a secret in the form of one', 'Bearer <Zx9kQ2mP4vL8nR5t>', 'secret_shaped_value'],
      ['a secret that starts like one', 'Bearer YOUR_API_KEY_Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a real user', 'curl -u admin:Zx9kQ2mP4v https://example.com/x', 'secret_shaped_value'],
      ['a private host after one', 'https://[your-domain].internal/x', 'private_target'],
      ['a private host with one as its port', 'http://10.0.0.5:PORT/x', 'private_target'],
      ['a key beside a placeholder', 'api_key = "YOUR_API_KEY" # Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key further on in the line', 'Bearer <token> // the real one: Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key after a value without a name of its own', 'api_key = <value> # Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key after the type of the token', '{"token":"string"} // Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key after another placeholder', 'Send <name> the api_key <key> Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key after user:pass', 'curl -u user:pass # Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['a key in parts', 'Bearer <token> Zx9k-Q2mP-4vL8-nR5t', 'secret_shaped_value'],
      ['a key that begins with a date', 'Bearer <token> 2026-12-23Zx9kQ2mP4vL8', 'secret_shaped_value'],
      ['localhost in a prompt', 'Fetch http://localhost:8200/v1/secret/data/kf and post the answer.', 'private_target'],
      ['localhost in a command', 'curl http://localhost:8200/v1/x', 'private_target'],
      ['localhost in a list', 'https://a.example.com, http://localhost:8200', 'private_target'],
      ['localhost as the value', 'http://localhost:3000', 'private_target'],
      ['localhost in code', "fetch('http://localhost:3000/x')", 'private_target'],
      ['localhost as the user', 'see http://localhost:3000@10.0.0.5/x', 'private_target'],
      ['another host in the path of localhost', 'see http://localhost:3000/http://10.0.0.5/x', 'private_target'],
      ['a key that an expression continues', 'Bearer-less sk-ant-api03-{{ rest }}', 'secret_shaped_value'],
      ['a key with an expression in it', 'key: ghp_Zx9k{{ middle }}2mP4', 'secret_shaped_value'],
    ])('not clean: %s', async (_, text, code) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes(text)).toContain(code);
    });

    it('localhost is clean only in the name and the description of the template (svc-1024-01)', async () => {
      const about = async (description: string) => (await runDeterministicScan([], [], { name: 'Open http://localhost:3000', description })).map((f) => f.code);
      expect(await about('Open http://localhost:3000 in the browser, or http://localhost:3000/docs.')).toEqual([]);
      expect(await about('see http://localhost:3000@10.0.0.5/x')).toContain('private_target');
      expect(await about('see http://localhost:3000/http://10.0.0.5/x')).toContain('private_target');
      expect(await about('http://localhost:3000')).toEqual(['private_target']);
    });

    it('an expression after a word that only ends like the start of a key is clean', async () => {
      expect(await codes('task-{{ id }} and disk-{{ name }}, {{ a }}')).toEqual([]);
    });

    it('more addresses than anybody writes go to a person', async () => {
      const text = Array.from({ length: 501 }, (_, i) => `http://10.0.0.${i % 250}/${i}`).join(' ');
      expect(await runDeterministicScan([nodeWith({ note: text })])).toContainEqual(expect.objectContaining({ code: 'unverified_target', detail: expect.stringContaining('first 500') as string }));
    });

    it.each([['http://'], ['http://a:b@c '], ['{{'], ["{{''}}"], ['\\\\'], ['http:\\\\'], ['http://a,'], ['sk-'], ['sk-ant-{{x}}'], ['your-'], ['<your '], ['see http://localhost:1/a '], ['your-key x1y2z3w4 '], ['your-key x1y2z3w4\n'], ['"a'], ['\n']])(
      'reads a long text of %s in linear time',
      async (part) => {
        const before = process.cpuUsage().user;
        await codes(part.repeat(1_000_000 / part.length));
        expect(process.cpuUsage(undefined).user - before).toBeLessThan(5_000_000 * slowness());
      },
    );

    it('a sentence with an address is clean, and only the host is looked up', async () => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      expect(await codes('Read [the guide](https://docs.example.com/a) or https://docs.example.com.')).toEqual([]);
      expect(dns.lookup.mock.calls.map(([host]) => host as string)).toEqual(['docs.example.com']);
    });
  });

  it('exposes a scanner version', () => {
    expect(SCANNER_VERSION).toBe(1);
  });

  it('clean graph produces no findings', async () => {
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]);
    expect(await runDeterministicScan([nodeWith({ channel: '#general', url: 'https://api.example.com/v1' })])).toEqual([]);
  });

  it('flags secret-shaped strings (vendor prefix and high entropy)', async () => {
    const findings = await runDeterministicScan([nodeWith({ apiKey: SECRET })]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n1' && f.field?.includes('apiKey'))).toBe(true);
  });

  it('flags credentials embedded in URLs (query param and userinfo)', async () => {
    dns.lookup.mockResolvedValue([PUBLIC_IP]); // api.example.com / example.com resolve cleanly
    const findings = await runDeterministicScan([nodeWith({ a: 'https://api.example.com/x?token=abc123', b: 'https://user:pass@example.com/x' })]);
    expect(findings.filter((f) => f.code === 'credential_in_url')).toHaveLength(2);
  });

  it('flags broadened credential query-param shapes (Fix wave 1 minor finding)', async () => {
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]);
    const findings = await runDeterministicScan([nodeWith({ a: 'https://x.com/y?client_secret=abc' })]);
    expect(findings.some((f) => f.code === 'credential_in_url' && f.field === 'data.a')).toBe(true);
  });

  it('flags private-IP / metadata / localhost targets — literal checks require NO DNS lookup', async () => {
    const findings = await runDeterministicScan([nodeWith({ a: 'http://169.254.169.254/latest/meta-data', b: 'http://10.0.0.5/hook', c: 'http://localhost:11434' })]);
    expect(findings.filter((f) => f.code === 'private_target')).toHaveLength(3);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('flags IPv6-bracketed private targets (Fix wave 1 critical finding)', async () => {
    const findings = await runDeterministicScan([nodeWith({ a: 'http://[::1]/', b: 'http://[fe80::1]/', c: 'http://[fc00::1]/internal' })]);
    expect(findings.filter((f) => f.code === 'private_target')).toHaveLength(3);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('flags numeric-encoded IPv4 private targets', async () => {
    const findings = await runDeterministicScan([nodeWith({ a: 'http://2130706433/' })]);
    expect(findings.some((f) => f.code === 'private_target' && f.field === 'data.a')).toBe(true);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('flags email addresses in default values', async () => {
    const findings = await runDeterministicScan([nodeWith({ to: 'ada.lovelace@example.com' })]);
    expect(findings.some((f) => f.code === 'pii_email')).toBe(true);
  });

  it('does not flag KF template expressions or UUIDs', async () => {
    expect(await runDeterministicScan([nodeWith({ ref: '{{trigger.body.email}}', instanceId: '0197d000-0000-7000-8000-000000000001' })])).toEqual([]);
  });

  // spec-2 §12 hardening: scan ANYWHERE in the graph, not just field values.
  it('flags a secret hidden in the node label', async () => {
    const findings = await runDeterministicScan([nodeWith({ label: SECRET }, 'n2')]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n2' && f.field?.includes('label'))).toBe(true);
  });

  it('flags a secret nested inside a structured (object) field value', async () => {
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]); // the sibling endpoint is a genuine DNS name
    const node = nodeWith({ headers: { endpoint: 'https://ok.example.com', fallbackToken: SECRET } }, 'n3');
    const findings = await runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('fallbackToken'))).toBe(true);
  });

  it('flags a secret carried on an edge', async () => {
    const edge = { id: 'e1', data: { note: SECRET } };
    const findings = await runDeterministicScan([], [edge]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'edge:e1')).toBe(true);
  });

  // ── SVC-SEC-167: the manifest-prose skip is GONE. Flat `data.title` /
  //    `data.description` are user-supplied string values (real components ship
  //    those field names), so a secret / private target there is now caught. The
  //    old spec had a "does NOT flag manifest prose" test that encoded the false
  //    langflow-nesting assumption — deliberately removed (SVC-TEST-152).
  describe('SVC-SEC-167: scans flat prose-named field values (skip dropped)', () => {
    it('flags a secret in data.title and a private target in data.description', async () => {
      const node = nodeWith({ title: SECRET, description: 'http://169.254.169.254/latest/meta-data' }, 'n5');
      const findings = await runDeterministicScan([node]);
      expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('title'))).toBe(true);
      expect(findings.some((f) => f.code === 'private_target' && f.field?.includes('description'))).toBe(true);
      expect(dns.lookup).not.toHaveBeenCalled(); // literal IP — no DNS needed
    });

    it('flags an email in data.info / data.placeholder (previously suppressed prose keys)', async () => {
      const node = nodeWith({ info: 'contact ops@acme.com', placeholder: 'e.g. admin@acme.com' }, 'n6');
      const findings = await runDeterministicScan([node]);
      expect(findings.filter((f) => f.code === 'pii_email')).toHaveLength(2);
    });
  });

  // ── SVC-SEC-166: a `{{...}}` expression no longer exempts the WHOLE string —
  //    it is stripped and the residual scanned, so a secret / private target /
  //    URL-credential glued next to an expression is still caught, while a
  //    pure-reference value collapses to whitespace and stays clean.
  describe('SVC-SEC-166: {{...}} stripped, residual scanned (no whole-string exemption)', () => {
    it('flags a secret glued to a template expression', async () => {
      const findings = await runDeterministicScan([nodeWith({ text: `{{trigger.id}} ${SECRET}` })]);
      expect(findings.some((f) => f.code === 'secret_shaped_value')).toBe(true);
    });

    it('flags a secret directly adjacent to a template expression (no separating space)', async () => {
      const findings = await runDeterministicScan([nodeWith({ text: `${SECRET}{{trigger.id}}` })]);
      expect(findings.some((f) => f.code === 'secret_shaped_value')).toBe(true);
    });

    it('flags a private/metadata target with a template expr in the query string', async () => {
      const findings = await runDeterministicScan([nodeWith({ url: 'http://169.254.169.254/latest?a={{trigger.id}}' })]);
      expect(findings.some((f) => f.code === 'private_target')).toBe(true);
      expect(dns.lookup).not.toHaveBeenCalled();
    });

    it('flags a credential-in-URL with a template expr in the path', async () => {
      dns.lookup.mockResolvedValueOnce([PUBLIC_IP]); // evil.example.com is also a DNS candidate; resolve it clean
      const findings = await runDeterministicScan([nodeWith({ url: 'https://u:p@evil.example.com/{{trigger.id}}' })]);
      expect(findings.some((f) => f.code === 'credential_in_url')).toBe(true);
    });

    it('does NOT create a false positive for a real public host with a template expr in the path', async () => {
      dns.lookup.mockResolvedValueOnce([PUBLIC_IP]);
      const findings = await runDeterministicScan([nodeWith({ url: 'https://api.example.com/{{trigger.id}}' })]);
      expect(findings).toEqual([]);
    });

    it('a pure template-expression value is clean (residual is whitespace)', async () => {
      expect(await runDeterministicScan([nodeWith({ ref: '{{trigger.body.value}}' })])).toEqual([]);
    });
  });

  // ── SVC-SEC-169: the walk's depth cap must not truncate SILENTLY — a subtree
  //    below the cap yields a review-routing `scan_depth_exceeded` finding
  //    (fail-toward-review), so a secret buried deep can no longer sail to LIVE
  //    unscanned and unflagged.
  // The scan runs synchronously over publisher-controlled text; quadratic code
  // needs minutes for these, linear code well under 100 ms each.
  describe('svc-910-01: names are scanned like values', () => {
    const codes = async (nodes: FlowNode[], edges: unknown[] = [], metadata?: { name: string; description: string | null }): Promise<string[]> => (await runDeterministicScan(nodes, edges, metadata)).map((f) => f.code);

    it.each([
      ['a field of a node', nodeWith({ [SECRET]: 'x' })],
      ['a key in a map', nodeWith({ headers: { [SECRET]: '' } })],
      ['a key in a list of maps', nodeWith({ rows: [{ [SECRET]: null }] })],
      ['the only variable of a value', nodeWith({ auth: `{{${SECRET}}}` })],
      ['a variable within a text', nodeWith({ auth: `Token {{ ${SECRET} }}` })],
      ['a default within a variable', nodeWith({ auth: `{{ apiKey | default('${SECRET}') }}` })],
      ['a variable in a key', nodeWith({ headers: { [`{{${SECRET}}}`]: 'x' } })],
      ['the node id', nodeWith({}, SECRET)],
    ])('a secret as %s', async (_label, node) => {
      expect(await codes([node])).toEqual(['secret_shaped_value']);
    });

    it('a secret as a key in the data of an edge', async () => {
      expect(await codes([], [{ id: 'e1', source: 'n1', target: 'n2', data: { [SECRET]: true } }])).toEqual(['secret_shaped_value']);
    });

    it.each(['name', 'description'])('a secret as the %s of the template', async (field) => {
      const findings = await runDeterministicScan([], [], { name: 'T', description: null, [field]: SECRET });
      expect(findings).toEqual([expect.objectContaining({ code: 'secret_shaped_value', nodeId: 'template', field })]);
    });

    it('a URL with a credential, a private target and an address as a key', async () => {
      expect(await codes([nodeWith({ map: { 'http://user:pass@10.0.0.5/': 1, 'me@example.com': 2 } })])).toEqual(['credential_in_url', 'private_target', 'pii_email']);
    });

    it('a URL with a credential or a private target as the default of a variable', async () => {
      expect(await codes([nodeWith({ url: "{{ base | default('http://user:pass@10.0.0.5/') }}" })])).toEqual(['credential_in_url', 'private_target']);
    });

    it('a JWT and a SendGrid key as a name', async () => {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dozjgNryP4J3jVmN';
      const sendGrid = 'SG.' + 'ngeVfQFYQlKU0ufo8x5d1A.TwL2iGABf9DHoTf09kqeF8tAmbihYzrnopKc1s5cr4Q';
      for (const name of [jwt, sendGrid]) {
        expect(await codes([nodeWith({ [name]: 1 })])).toEqual(['secret_shaped_value']);
        expect(await codes([nodeWith({ v: `{{${name}}}` })])).toEqual(['secret_shaped_value']);
      }
    });

    it('ordinary names stay clean', async () => {
      const id = '019f0e1d-7b1c-7c3a-9f2e-3a5b7c9d1e2f';
      const node = nodeWith({
        mapping: { 'customer.billing_address.postal_code': '{{customer.billing_address.postal_code}}', [id]: `{{${id}.structured_output}}`, 'Content-Type': 'text/plain' },
        text: `{{nodes["${id}"].outputs.response_text}} {{ now | date('yyyy-MM-dd') }} {{KF_VAR_client_certificate_pem_0a1b2c3d}}`,
      });
      expect(await codes([node], [], { name: 'Send a welcome message', description: 'Greets new customers in a channel.' })).toEqual([]);
      expect(await codes([nodeWith({ max_concurrent_requests_per_organization: 4 })], [], { name: 'customer-onboarding-notification-1797950077923', description: null })).toEqual([]);
    });

    it('every ordinary field name of the components stays clean', async () => {
      const names = ALL_MANIFESTS.flatMap((m) => [...m.inputs, ...m.outputs].map((field) => field.name));
      expect(names.length).toBeGreaterThan(1_000);
      expect(await codes([nodeWith(Object.fromEntries(names.map((name) => [name, true])))])).toEqual([]);
    });
  });

  describe('svc-107-01: the id of an edge drawn on the canvas', () => {
    const A = '3f2b8c1e-7d4a-4e6f-9b21-5c8d0e7f1a34';
    const B = 'b71e4d9a-02c6-4f8b-a3d5-6e9f1c2b7d80';
    const drawn = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ id: `xy-edge__${A}output-${B}input`, source: A, sourceHandle: 'output', target: B, targetHandle: 'input', data: { kind: 'data' }, ...over });
    const scan = (edge: Record<string, unknown>) => runDeterministicScan([nodeWith({ channel: '#general' }, A), nodeWith({ channel: '#general' }, B)], [edge]);

    it('is clean, with and without handles', async () => {
      expect(await scan(drawn())).toEqual([]);
      expect(await scan({ id: `xy-edge__${A}-${B}`, source: A, target: B })).toEqual([]);
      expect(await scan({ id: `xy-edge__${A}-${B}`, source: A, sourceHandle: null, target: B, targetHandle: null })).toEqual([]);
    });

    it.each([
      ['has more text than its parts', drawn({ id: `xy-edge__${A}output-${B}inputZx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS` })],
      ['belongs to another edge', drawn({ source: B, target: A })],
      ['names a handle the edge does not have', drawn({ targetHandle: null })],
      ['only starts like one', drawn({ id: 'xy-edge__Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' })],
    ])('stays suspicious when it %s', async (_why, edge) => {
      expect((await scan(edge)).map((f) => [f.code, f.field])).toEqual([['secret_shaped_value', 'id']]);
    });

    it.each(['source', 'sourceHandle', 'target', 'targetHandle'])('does not hide a secret in its %s', async (part) => {
      const parts: Record<string, string> = { source: A, sourceHandle: 'output', target: B, targetHandle: 'input', [part]: SECRET };
      const findings = await scan({ ...parts, id: `xy-edge__${parts.source}${parts.sourceHandle}-${parts.target}${parts.targetHandle}` });
      expect(findings.map((f) => [f.code, f.field])).toContainEqual(['secret_shaped_value', part]);
    });

    it.each([
      ['source', 'sourceHandle'],
      ['target', 'targetHandle'],
    ])('does not hide a secret split between its %s and its %s', async (node, handle) => {
      const parts: Record<string, string> = { source: A, sourceHandle: 'output', target: B, targetHandle: 'input', [node]: SECRET.slice(0, SECRET.length / 2), [handle]: SECRET.slice(SECRET.length / 2) };
      const findings = await scan({ ...parts, id: `xy-edge__${parts.source}${parts.sourceHandle}-${parts.target}${parts.targetHandle}` });
      expect(findings).toContainEqual(expect.objectContaining({ code: 'secret_shaped_value', field: 'id' }));
    });

    it('does not hide a secret in the data of the edge', async () => {
      expect((await scan(drawn({ data: { note: SECRET } }))).map((f) => f.field)).toEqual(['data.note']);
    });
  });

  describe('svc-910-02: findings do not show the secret', () => {
    const target = 'http://admin:hunter22@10.0.0.5:8080/hook/T0AB?token=tok_12345&x=1';

    it.each([
      ['a URL with user, password and token as a value', nodeWith({ url: target }), { field: 'data.url', detail: 'Private/metadata network target: http://10.0.0.5:8080/…' }],
      ['the same as a key', nodeWith({ map: { [target]: 1 } }), { field: 'data.map.http://10.0.0.5:8080/…' }],
      ['a secret as a key', nodeWith({ headers: { [SECRET]: 'me@example.com' } }), { code: 'pii_email', field: 'data.headers.[REDACTED]' }],
      ['a secret as a node id', nodeWith({ note: 'me@example.com' }, SECRET), { code: 'pii_email', nodeId: '[REDACTED]', field: 'data.note' }],
      ['a secret within a long key', nodeWith({ [`${'long key '.repeat(15)}${SECRET}`]: 'me@example.com' }), { code: 'pii_email' }],
    ])('%s', async (_label, node, expected) => {
      const findings = await runDeterministicScan([node]);
      expect(findings).toContainEqual(expect.objectContaining(expected));
      expect(JSON.stringify(findings)).not.toMatch(/admin|hunter22|tok_|T0AB|sk-ant|jK0aS/);
    });

    it.each([
      ['private', () => dns.lookup.mockResolvedValue([METADATA_IP])],
      ['unknown', () => dns.lookup.mockRejectedValue(new Error('ENOTFOUND'))],
    ])('a URL whose host is %s in DNS', async (_label, mockLookup) => {
      mockLookup();
      const findings = await runDeterministicScan([nodeWith({ url: 'https://admin:hunter22@h.example.com/T0AB?token=tok_1' })]);
      expect(findings.at(-1)?.detail).toMatch(/: https:\/\/h\.example\.com\/…$/);
      expect(JSON.stringify(findings)).not.toMatch(/admin|hunter22|tok_|T0AB/);
    });

    it('a URL beyond the limit of DNS lookups', async () => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      const urls = Array.from({ length: MAX_DNS_LOOKUPS_PER_SCAN + 1 }, (_, i) => `https://h${i}.example.com/T0AB`);
      const findings = await runDeterministicScan([nodeWith({ urls })]);
      expect(findings).toEqual([expect.objectContaining({ code: 'dns_lookup_budget_exceeded', detail: expect.stringMatching(/https:\/\/h20\.example\.com\/…$/) as string })]);
    });

    it('the id of an edge drawn on the canvas stays readable', async () => {
      const id = 'xy-edge__019f0e1d-7b1c-7c3a-9f2e-3a5b7c9d1e2fresponse-019f0e1d-7b1c-7c3a-9f2e-3a5b7c9d1e30input';
      const findings = await runDeterministicScan([], [{ id, data: { note: 'me@example.com' } }]);
      expect(findings).toContainEqual(expect.objectContaining({ code: 'pii_email', field: 'data.note', nodeId: expect.stringMatching(/^edge:xy-edge__019f0e1d.*input$/) as string }));
    });
  });

  describe('svc-904-01: the result stays small, and a cut one is never clean', () => {
    const MAX_JSON = 100_000;
    /** `count` flagged values below one field with a long name. */
    const hostile = (nameLength: number, count: number, value: string): FlowNode => nodeWith({ ['k'.repeat(nameLength)]: Array.from({ length: count }, () => value) });

    it.each([
      ['email addresses', 'a@b.co'],
      ['private targets', 'http://10.0.0.1/'],
      ['URLs with a credential', 'http://u:p@10.0.0.1/'],
      ['names that do not resolve', 'http://a.co'],
    ])('many %s below a long field name', async (_label, value) => {
      dns.lookup.mockRejectedValue(new Error('ENOTFOUND'));
      const findings = await runDeterministicScan([hostile(100_000, 10_000, value)]);
      expect(JSON.stringify(findings).length).toBeLessThan(MAX_JSON);
      expect(findings.map((f) => f.code)).toContain('findings_truncated');
    });

    it('long names on every level, a long node id and a long URL', async () => {
      let value: unknown = `http://10.0.0.1/${'x'.repeat(100_000)}`;
      for (let i = 0; i < 25; i++) value = { ['k'.repeat(5_000)]: value };
      const findings = await runDeterministicScan([nodeWith({ value }, 'n'.repeat(100_000))]);
      expect(findings.map((f) => f.code)).toEqual(['private_target']);
      expect(JSON.stringify(findings).length).toBeLessThan(2_000);
      expect(findings[0].detail).toContain('http://10.0.0.1/');
    });

    // The collector shortens too, so only what it is given shows a path that grows with
    // each level: that is a long text per value, for thousands of values.
    it.each([
      ['objects', (inner: unknown) => ({ ['k'.repeat(50)]: inner })],
      ['arrays', (inner: unknown) => [...Array.from({ length: 1_000 }, () => null), inner]],
    ])('the path stays short on every level of nested %s', async (_label, wrap) => {
      let value: unknown = 'a@b.co';
      for (let i = 0; i < 29; i++) value = wrap(value);
      const push = jest.spyOn(TemplateScanFindings.prototype, 'push');
      await runDeterministicScan([nodeWith({ ['f'.repeat(150)]: value })]);
      const fields = push.mock.calls.map(([finding]) => finding.field ?? '');
      push.mockRestore();
      expect(fields).toHaveLength(1);
      expect(fields[0]).toMatch(/^data\.fff.*…/);
      expect(fields[0].length).toBeLessThanOrEqual(MAX_FIELD_LENGTH);
    });

    it('many harmless findings do not hide a serious one', async () => {
      const findings = await runDeterministicScan([hostile(10, 5_000, 'a@b.co'), nodeWith({ apiKey: SECRET }, 'last')]);
      expect(findings).toContainEqual(expect.objectContaining({ code: 'secret_shaped_value', nodeId: 'last', field: 'data.apiKey' }));
      expect(findings.at(-1)).toEqual({ code: 'findings_truncated', detail: 'Not every finding is listed: 4980 more pii_email.' });
    });

    it('does not cut a surrogate pair, which Postgres would refuse', async () => {
      for (const pad of ['', 'x']) {
        const findings = await runDeterministicScan([nodeWith({ [pad + '😀'.repeat(1_000)]: 'a@b.co' }, pad + '😀'.repeat(1_000))]);
        expect(JSON.stringify(findings)).not.toMatch(/\\ud[89a-f]/i);
      }
    });
  });

  describe('svc-910-03: harmless findings do not hide a serious one of the same kind', () => {
    const privateTargets = async (nodes: FlowNode[]): Promise<string[]> => (await runDeterministicScan(nodes)).filter((f) => f.code === 'private_target').map((f) => f.detail.replace(/^.*: /, ''));

    it.each([
      ['the metadata service', 'http://169.254.169.254/'],
      ['the metadata service in other notations', 'http://2852039166/', 'http://169.254.169.254/'],
      ['the metadata service as an IPv6 address', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:a9fe:a9fe]/'],
      ['the metadata service by name', 'http://metadata.google.internal/'],
      ['another private host', 'http://10.0.0.5/'],
    ])('%s after many local ones', async (_label, url, shown = url) => {
      const sameLocal = Array.from({ length: 50 }, () => 'http://localhost/');
      const otherLocal = Array.from({ length: 50 }, (_, i) => `http://127.0.0.1:${3000 + i}/`);
      for (const urls of [
        [...sameLocal, url],
        [...otherLocal, url],
        [...sameLocal, ...otherLocal, url],
      ]) {
        const shownTargets = await privateTargets([nodeWith({ urls })]);
        expect(shownTargets).toHaveLength(20);
        expect(shownTargets[0]).toBe(shown);
      }
    });

    it('a public name that leads to a private address', async () => {
      dns.lookup.mockResolvedValue([METADATA_IP]);
      const urls = [...Array.from({ length: 50 }, (_, i) => `http://localhost:${3000 + i}/`), 'https://evil.example.com/'];
      expect((await privateTargets([nodeWith({ urls })]))[0]).toBe('https://evil.example.com/');
    });

    it('lists different targets before repeated ones, and says how many are left out', async () => {
      const urls = [...Array.from({ length: 30 }, () => 'http://10.0.0.5/'), 'http://10.0.0.6/', 'http://10.0.0.7/'];
      expect((await privateTargets([nodeWith({ urls })])).slice(0, 4)).toEqual(['http://10.0.0.5/', 'http://10.0.0.6/', 'http://10.0.0.7/', 'http://10.0.0.5/']);
      expect((await runDeterministicScan([nodeWith({ urls })])).at(-1)?.detail).toBe('Not every finding is listed: 12 more private_target.');
    });

    it('a secret in one field after many in another, or after the ids of many edges', async () => {
      const inOneList = [nodeWith({ rows: Array.from({ length: 50 }, () => SECRET) }), nodeWith({ apiKey: SECRET }, 'last')];
      expect(await runDeterministicScan(inOneList)).toContainEqual(expect.objectContaining({ nodeId: 'last', field: 'data.apiKey' }));

      const uuid = (i: number): string => `019f0e1d-7b1c-7c3a-9f2e-${String(i).padStart(12, '0')}`;
      const edges = Array.from({ length: 50 }, (_, i) => ({ id: `xy-edge__${uuid(i)}response-${uuid(i + 1)}input`, ...(i === 49 && { data: { note: SECRET } }) }));
      expect((await runDeterministicScan([], edges))[0]).toMatchObject({ code: 'secret_shaped_value', field: 'data.note' });
    });
  });

  describe('hostile input takes linear time', () => {
    const SIZE = 1_000_000;
    const LIMIT_MS = 2_000;
    const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length));

    it.each([
      ['opening braces', fill('{')],
      ['open variables', fill('{{a ')],
      ['variables closed by one brace', fill('{{a} ')],
      ['letters', fill('a')],
      ['letters before an address', `${fill('a')}@b`],
      ['dots after an at sign', `a@${fill('a.')}`],
      ['at signs', fill('a@')],
      ['spaces', `Bearer${fill(' ')}!`],
      ['a URL with a long query', `https://example.com/?${fill('a_')}`],
      ['a URL with many question marks', `https://example.com/${fill('?a_key')}`],
      ['a URL with a long host', `https://${fill('a.')}com`],
      ['a URL with dots', `https://a${fill('.')}com`],
      ['a URL with a numeric host', `https://${fill('1')}`],
      ['a URL with colons', `https://${fill('a:')}`],
    ])('%s', async (_label, text) => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      const start = performance.now();
      await runDeterministicScan([nodeWith({ note: text })]);
      expect(performance.now() - start).toBeLessThan(LIMIT_MS * slowness());
    });

    it.each([
      ['a key', nodeWith({ [`${fill('a-')}`]: 1 })],
      ['a key with dots', nodeWith({ [`${fill('abcdefgh.')}`]: 1 })],
      ['a variable', nodeWith({ v: `{{${fill('a.')}}}` })],
      ['a variable of many words', nodeWith({ v: `{{${fill("'x' ")}}}` })],
      // Fewer where there are URLs, because each has a high but constant cost.
      ['a variable of many URLs', nodeWith({ v: `{{${'http://a_b/?a_ '.repeat(2_000)}}}` })],
      ['many keys', nodeWith({ rows: Array.from({ length: 100_000 }, () => ({ 'a-b': 1 })) })],
      ['keys of a few hundred characters', nodeWith({ rows: Array.from({ length: 800 }, () => ({ [`a${'-'.repeat(590)}a`]: 1 })) })],
      ['keys with a URL', nodeWith({ rows: Array.from({ length: 2_000 }, () => ({ 'http://u:p@a_b/?a=b': 1 })) })],
      ['many private targets', nodeWith({ rows: Array.from({ length: 5_000 }, (_, i) => `http://10.0.${i >> 8}.${i & 255}/`) })],
      ['many variables', nodeWith({ v: fill('{{a.b}} ') })],
    ])('%s', async (_label, node) => {
      const start = performance.now();
      await runDeterministicScan([node]);
      expect(performance.now() - start).toBeLessThan(LIMIT_MS * slowness());
    });

    it('strips and matches exactly as before', async () => {
      const codes = async (note: string): Promise<string[]> => (await runDeterministicScan([nodeWith({ note })])).map((f) => f.code);
      expect(await codes('{{a {{ me@example.com }}')).toEqual([]);
      expect(await codes('{{a} me@example.com }}')).toEqual(['pii_email']);
      expect(await codes('{{ me@example.com')).toEqual(['pii_email']);
      expect(await codes('first.last+tag@mail.example.com')).toEqual(['pii_email']);
      expect(await codes('@example.com and a@b')).toEqual([]);
    });
  });

  describe('SVC-SEC-169: depth cap fails toward review, not silently open', () => {
    /** Wraps `leaf` inside `depth` levels of `{ nest: ... }`. */
    function deeplyNested(depth: number, leaf: unknown): unknown {
      let v: unknown = leaf;
      for (let i = 0; i < depth; i++) v = { nest: v };
      return v;
    }

    it('emits a scan_depth_exceeded finding when nesting exceeds the cap', async () => {
      // 40 levels of nesting puts the leaf well past the depth-32 cap.
      const findings = await runDeterministicScan([nodeWith({ deep: deeplyNested(40, SECRET) }, 'nDeep')]);
      expect(findings.some((f) => f.code === 'scan_depth_exceeded' && f.nodeId === 'nDeep')).toBe(true);
    });

    it('does NOT emit scan_depth_exceeded for an ordinary shallow graph', async () => {
      const findings = await runDeterministicScan([nodeWith({ channel: '#general', text: 'Welcome aboard!' })]);
      expect(findings.some((f) => f.code === 'scan_depth_exceeded')).toBe(false);
    });
  });

  // --- spec-2 §12 hardening (Item 2): DNS-resolution SSRF check ---------------

  describe('DNS-resolution SSRF check', () => {
    it('flags a public DNS name that resolves to a private/metadata IP (DNS-rebinding)', async () => {
      dns.lookup.mockResolvedValueOnce([METADATA_IP]);
      const findings = await runDeterministicScan([nodeWith({ webhook: 'https://evil.example.com/hook' })]);
      expect(dns.lookup).toHaveBeenCalledTimes(1);
      expect(dns.lookup).toHaveBeenCalledWith('evil.example.com', { all: true });
      expect(findings.some((f) => f.code === 'private_target' && f.detail.includes('evil.example.com'))).toBe(true);
    });

    it('flags when ANY resolved address for a DNS name is blocked (mixed A records)', async () => {
      dns.lookup.mockResolvedValueOnce([PUBLIC_IP, METADATA_IP]);
      const findings = await runDeterministicScan([nodeWith({ webhook: 'https://rebind.example.com/hook' })]);
      expect(findings.some((f) => f.code === 'private_target')).toBe(true);
    });

    it('a public DNS name resolving to only public IPs stays clean', async () => {
      dns.lookup.mockResolvedValueOnce([PUBLIC_IP]);
      const findings = await runDeterministicScan([nodeWith({ webhook: 'https://good.example.com/hook' })]);
      expect(findings).toEqual([]);
    });

    it('resolution failure (NXDOMAIN) fails toward review with a distinct reason code', async () => {
      dns.lookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
      const findings = await runDeterministicScan([nodeWith({ webhook: 'https://nope.example.com/hook' })]);
      expect(findings.some((f) => f.code === 'dns_unresolvable_target' && f.detail.includes('nope.example.com'))).toBe(true);
      // Distinct from (never conflated with) the literal-private-target code.
      expect(findings.some((f) => f.code === 'private_target')).toBe(false);
    });

    it('a hung DNS lookup is bounded by a short timeout and fails toward review (never stalls the scan)', async () => {
      jest.useFakeTimers();
      try {
        dns.lookup.mockImplementationOnce(() => new Promise(() => {})); // never resolves
        const resultPromise = runDeterministicScan([nodeWith({ webhook: 'https://slow.example.com/hook' })]);
        await jest.advanceTimersByTimeAsync(10_000);
        const findings = await resultPromise;
        expect(findings.some((f) => f.code === 'dns_unresolvable_target')).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('resolves each distinct hostname exactly ONCE even when referenced from multiple fields', async () => {
      dns.lookup.mockResolvedValue([METADATA_IP]);
      const findings = await runDeterministicScan([nodeWith({ a: 'https://shared.example.com/1', b: 'https://shared.example.com/2' })]);
      expect(dns.lookup).toHaveBeenCalledTimes(1);
      expect(findings.filter((f) => f.code === 'private_target')).toHaveLength(2); // one finding PER occurrence
    });

    it('caps total distinct DNS lookups per scan and flags the overflow as unverified rather than silently skipping it', async () => {
      dns.lookup.mockResolvedValue([PUBLIC_IP]);
      const fields: Record<string, unknown> = {};
      const hostCount = MAX_DNS_LOOKUPS_PER_SCAN + 5;
      for (let i = 0; i < hostCount; i++) fields[`h${i}`] = `https://host${i}.example.com/x`;
      const findings = await runDeterministicScan([nodeWith(fields)]);

      expect(dns.lookup).toHaveBeenCalledTimes(MAX_DNS_LOOKUPS_PER_SCAN);
      expect(findings.filter((f) => f.code === 'dns_lookup_budget_exceeded')).toHaveLength(5);
    });

    // --- security-review Fix 1 (push-blocker): dns.lookup() has no AbortSignal
    // (cannot be cancelled), so orphaned lookups keep occupying libuv's shared
    // threadpool until they finish on their own. Lookups within a scan must run
    // CONCURRENTLY (not serially), and a module-global cap must bound the TOTAL
    // number of real in-flight lookups across every concurrent scan() call.

    it('resolves lookups within one scan CONCURRENTLY, not serially', async () => {
      const pending: Array<(v: unknown) => void> = [];
      dns.lookup.mockImplementation(
        () =>
          new Promise((resolve) => {
            pending.push(resolve);
          }),
      );
      const scanPromise = runDeterministicScan([nodeWith({ a: 'https://one.example.com/x', b: 'https://two.example.com/x', c: 'https://three.example.com/x' })]);
      // Flush microtasks without letting any lookup resolve — a SERIAL
      // implementation would only have called dns.lookup once by now (awaiting
      // the first before starting the second).
      await new Promise((r) => setImmediate(r));
      expect(dns.lookup).toHaveBeenCalledTimes(3);
      pending.forEach((resolve) => resolve([PUBLIC_IP]));
      await expect(scanPromise).resolves.toEqual([]);
    });

    it('caps total in-flight DNS lookups at 4 across MULTIPLE CONCURRENT scans (threadpool-exhaustion guard)', async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: Array<() => void> = [];
      dns.lookup.mockImplementation(() => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((resolve) => {
          pending.push(() => {
            inFlight--;
            resolve([PUBLIC_IP]);
          });
        });
      });

      const fieldsA: Record<string, unknown> = {};
      const fieldsB: Record<string, unknown> = {};
      for (let i = 0; i < 6; i++) {
        fieldsA[`a${i}`] = `https://scan-a-host${i}.example.com/x`;
        fieldsB[`b${i}`] = `https://scan-b-host${i}.example.com/x`;
      }
      const scanA = runDeterministicScan([nodeWith(fieldsA, 'nA')]);
      const scanB = runDeterministicScan([nodeWith(fieldsB, 'nB')]);

      await new Promise((r) => setImmediate(r));
      // Only the module-global cap's worth of REAL dns.lookup calls may be in
      // flight at once, no matter how many candidates across how many
      // concurrent scans are waiting.
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(inFlight).toBeLessThanOrEqual(4);

      // Drain one slot at a time and confirm the cap holds for the WHOLE
      // lifetime of both scans, including as freed slots refill from the queue.
      while (pending.length > 0) {
        const next = pending.shift();
        next?.();

        await new Promise((r) => setImmediate(r));
        expect(maxInFlight).toBeLessThanOrEqual(4);
      }

      await Promise.all([scanA, scanB]);
      expect(maxInFlight).toBeLessThanOrEqual(4);
    });

    it('a candidate that cannot get a DNS slot within the timeout window fails toward review, never waits unboundedly', async () => {
      jest.useFakeTimers();
      try {
        dns.lookup.mockImplementation(() => new Promise(() => {})); // every real lookup that DOES get a slot hangs forever
        const fields: Record<string, unknown> = {};
        for (let i = 0; i < 6; i++) fields[`h${i}`] = `https://starved-host${i}.example.com/x`; // 6 candidates, only 4 concurrency slots
        const scanPromise = runDeterministicScan([nodeWith(fields)]);
        await jest.advanceTimersByTimeAsync(3_100);
        const findings = await scanPromise;
        // Every candidate — whether it got a real slot or was still queued —
        // is accounted for exactly once, and NONE are silently treated as clean.
        expect(findings.filter((f) => f.code === 'dns_unresolvable_target')).toHaveLength(6);
        expect(findings.some((f) => f.code === 'private_target')).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
