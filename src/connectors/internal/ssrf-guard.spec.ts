import { isBlockedSsrfHostname, SSRF_BLOCKED_PATTERNS } from './ssrf-guard.js';

describe('isBlockedSsrfHostname', () => {
  const orig = process.env.NODE_ENV;
  afterAll(() => {
    process.env.NODE_ENV = orig;
  });

  describe('NODE_ENV !== production (dev/test/staging-without-prod-flag)', () => {
    it('returns false for ANY hostname so local dev can hit loopback / metadata / RFC-1918', () => {
      process.env.NODE_ENV = 'development';
      expect(isBlockedSsrfHostname('localhost')).toBe(false);
      expect(isBlockedSsrfHostname('127.0.0.1')).toBe(false);
      expect(isBlockedSsrfHostname('169.254.169.254')).toBe(false);
      expect(isBlockedSsrfHostname('10.0.0.1')).toBe(false);
      expect(isBlockedSsrfHostname('192.168.1.1')).toBe(false);
    });

    it('also returns false when NODE_ENV is unset (default for npm start:dev)', () => {
      delete process.env.NODE_ENV;
      expect(isBlockedSsrfHostname('127.0.0.1')).toBe(false);
    });
  });

  describe('NODE_ENV === production', () => {
    beforeAll(() => {
      process.env.NODE_ENV = 'production';
    });

    it('blocks the literal "localhost" (case-insensitive)', () => {
      expect(isBlockedSsrfHostname('localhost')).toBe(true);
      expect(isBlockedSsrfHostname('LOCALHOST')).toBe(true);
    });

    it('blocks IPv4 loopback (127.0.0.0/8)', () => {
      expect(isBlockedSsrfHostname('127.0.0.1')).toBe(true);
      expect(isBlockedSsrfHostname('127.255.255.254')).toBe(true);
    });

    it('blocks IPv4 link-local (169.254.0.0/16) — AWS/GCP/Azure metadata range', () => {
      expect(isBlockedSsrfHostname('169.254.169.254')).toBe(true);
      expect(isBlockedSsrfHostname('169.254.0.1')).toBe(true);
    });

    it('blocks RFC-1918 private IPv4 ranges (10.x, 172.16-31.x, 192.168.x)', () => {
      expect(isBlockedSsrfHostname('10.0.0.1')).toBe(true);
      expect(isBlockedSsrfHostname('10.255.255.254')).toBe(true);
      expect(isBlockedSsrfHostname('172.16.0.1')).toBe(true);
      expect(isBlockedSsrfHostname('172.20.0.5')).toBe(true);
      expect(isBlockedSsrfHostname('172.31.255.254')).toBe(true);
      expect(isBlockedSsrfHostname('192.168.0.1')).toBe(true);
      expect(isBlockedSsrfHostname('192.168.255.254')).toBe(true);
    });

    it('does NOT block 172.x outside the 16-31 sub-range', () => {
      expect(isBlockedSsrfHostname('172.15.0.1')).toBe(false);
      expect(isBlockedSsrfHostname('172.32.0.1')).toBe(false);
    });

    it('blocks IPv4 0.0.0.0/8', () => {
      expect(isBlockedSsrfHostname('0.0.0.0')).toBe(true);
      expect(isBlockedSsrfHostname('0.1.2.3')).toBe(true);
    });

    it('blocks IPv6 loopback (::1, with or without brackets)', () => {
      expect(isBlockedSsrfHostname('::1')).toBe(true);
      expect(isBlockedSsrfHostname('[::1]')).toBe(true);
    });

    it('blocks IPv6 link-local fe80::/10', () => {
      expect(isBlockedSsrfHostname('fe80::1')).toBe(true);
      expect(isBlockedSsrfHostname('[fe80::1]')).toBe(true);
      expect(isBlockedSsrfHostname('FE80::ABCD')).toBe(true);
    });

    it('blocks IPv6 ULA fc00::/7', () => {
      expect(isBlockedSsrfHostname('fc00::1')).toBe(true);
      expect(isBlockedSsrfHostname('fd12::1')).toBe(true);
    });

    it('blocks .internal hostname suffix (AWS internal DNS)', () => {
      expect(isBlockedSsrfHostname('svc.internal')).toBe(true);
      expect(isBlockedSsrfHostname('ip-10-0-0-1.us-west-2.compute.internal')).toBe(true);
    });

    it('blocks .local hostname suffix (mDNS / Bonjour)', () => {
      expect(isBlockedSsrfHostname('printer.local')).toBe(true);
    });

    it('allows public hostnames (does not over-match)', () => {
      expect(isBlockedSsrfHostname('api.openai.com')).toBe(false);
      expect(isBlockedSsrfHostname('api.anthropic.com')).toBe(false);
      expect(isBlockedSsrfHostname('ollama.example.com')).toBe(false);
      expect(isBlockedSsrfHostname('8.8.8.8')).toBe(false);
      expect(isBlockedSsrfHostname('1.2.3.4')).toBe(false);
    });
  });
});

describe('SSRF_BLOCKED_PATTERNS export (regression — list is the contract)', () => {
  it('exposes the underlying pattern list for documentation/audit', () => {
    expect(SSRF_BLOCKED_PATTERNS.length).toBeGreaterThanOrEqual(10);
    expect(SSRF_BLOCKED_PATTERNS.every((p) => p instanceof RegExp)).toBe(true);
  });
});
