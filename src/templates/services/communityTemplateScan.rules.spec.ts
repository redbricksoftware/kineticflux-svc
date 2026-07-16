import { jest as jestEsm } from '@jest/globals';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';

// Mock node:dns/promises so we can model resolved addresses / NXDOMAIN / hangs
// without ever touching the real network — same pattern as fetchPinned.spec.ts,
// which this rule's DNS-resolution layer is built on top of (resolveAllAddresses
// is reused verbatim, not reimplemented, so the mock plumbing must match).
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));

const { runDeterministicScan, SCANNER_VERSION, MAX_DNS_LOOKUPS_PER_SCAN } = await import('./communityTemplateScan.rules.js');

/** A public, non-blocked IPv4 used to model a "resolves cleanly" DNS name. */
const PUBLIC_IP = { address: '93.184.216.34', family: 4 };
/** A blocked (link-local/metadata) IPv4 used to model DNS-rebinding. */
const METADATA_IP = { address: '169.254.169.254', family: 4 };

/** Minimal node in the shape templateBlanking walks: node.data.node.template.<field>.value */
function nodeWith(fields: Record<string, unknown>, id = 'n1'): FlowNode {
  const template: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) template[k] = { value: v, _input_type: 'StrInput' };
  return { id, data: { node: { template } } } as unknown as FlowNode;
}

describe('runDeterministicScan', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('exposes a scanner version', () => {
    expect(SCANNER_VERSION).toBe(1);
  });

  it('clean graph produces no findings', async () => {
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]);
    expect(await runDeterministicScan([nodeWith({ channel: '#general', url: 'https://api.example.com/v1' })])).toEqual([]);
  });

  it('flags secret-shaped strings (vendor prefix and high entropy)', async () => {
    const findings = await runDeterministicScan([nodeWith({ apiKey: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' })]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n1' && f.field?.includes('apiKey'))).toBe(true);
  });

  it('flags credentials embedded in URLs (query param and userinfo)', async () => {
    const findings = await runDeterministicScan([nodeWith({ a: 'https://api.example.com/x?token=abc123', b: 'https://user:pass@example.com/x' })]);
    expect(findings.filter((f) => f.code === 'credential_in_url')).toHaveLength(2);
  });

  it('flags broadened credential query-param shapes (Fix wave 1 minor finding)', async () => {
    const findings = await runDeterministicScan([nodeWith({ a: 'https://x.com/y?client_secret=abc' })]);
    expect(findings.some((f) => f.code === 'credential_in_url' && f.field?.includes('.a.'))).toBe(true);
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
    expect(findings.some((f) => f.code === 'private_target' && f.field?.includes('.a.'))).toBe(true);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('flags email addresses in default values', async () => {
    const findings = await runDeterministicScan([nodeWith({ to: 'ada.lovelace@example.com' })]);
    expect(findings.some((f) => f.code === 'pii_email')).toBe(true);
  });

  it('does not flag KF template expressions or UUIDs', async () => {
    expect(await runDeterministicScan([nodeWith({ ref: '{{trigger.body.email}}', id: '0197d000-0000-7000-8000-000000000001' })])).toEqual([]);
  });

  // spec-2 §12 hardening: scan ANYWHERE in the graph, not just template[field].value.
  it('flags a secret hidden in the node label (outside template)', async () => {
    const node = { id: 'n2', data: { label: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS', node: { template: {} } } } as unknown as FlowNode;
    const findings = await runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'n2' && f.field?.includes('label'))).toBe(true);
  });

  it("flags a secret in a field's non-`value` sub-key", async () => {
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]); // the sibling `url.value` is a genuine DNS name
    const node = { id: 'n3', data: { node: { template: { url: { value: 'https://ok.example.com', fallback: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' } } } } } as unknown as FlowNode;
    const findings = await runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('fallback'))).toBe(true);
  });

  it('flags a secret carried on an edge', async () => {
    const edge = { id: 'e1', data: { note: 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS' } };
    const findings = await runDeterministicScan([], [edge]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.nodeId === 'edge:e1')).toBe(true);
  });

  it('flags a secret in a field whose NAME collides with a manifest-prose key (title/description)', async () => {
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
    const findings = await runDeterministicScan([node]);
    expect(findings.some((f) => f.code === 'secret_shaped_value' && f.field?.includes('title'))).toBe(true);
    expect(findings.some((f) => f.code === 'private_target' && f.field?.includes('description'))).toBe(true);
    expect(dns.lookup).not.toHaveBeenCalled(); // literal IP — no DNS needed
  });

  it('does NOT flag developer-authored manifest prose (info/display_name/description)', async () => {
    // A real saved graph embeds the component manifest; its prose commonly holds
    // example emails/URLs. Scanning it would flood PENDING_REVIEW and defeat the
    // clean→LIVE fast path, so MANIFEST_PROSE_KEYS are skipped.
    dns.lookup.mockResolvedValueOnce([PUBLIC_IP]); // template.url.value is a genuine, scanned DNS name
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
    expect(await runDeterministicScan([node])).toEqual([]);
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
        // eslint-disable-next-line no-await-in-loop -- draining a queue that grows as slots refill; sequential drain is the point of the assertion.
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
