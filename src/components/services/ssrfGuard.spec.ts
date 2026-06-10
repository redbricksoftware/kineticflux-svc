import { ssrfFetch, AllowedHostsViolationError, BlockedIpError } from './ssrfGuard.js';

describe('ssrfGuard', () => {
  describe('scheme validation', () => {
    it('rejects file:// urls', async () => {
      await expect(ssrfFetch('file:///etc/passwd', { allowedHosts: ['localhost'] })).rejects.toThrow(/scheme/i);
    });
    it('rejects gopher:// urls', async () => {
      await expect(ssrfFetch('gopher://x', { allowedHosts: ['localhost'] })).rejects.toThrow(/scheme/i);
    });
    it('accepts http and https', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('https://api.example.com/x', {
        allowedHosts: ['api.example.com'],
        fetchImpl: fakeFetch,
        resolveFn: () => Promise.resolve('8.8.8.8'), // 8.8.8.8 — public unicast (Google DNS), not in any blocked range
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
  });

  describe('hostname allowlist', () => {
    it('rejects hosts not in the allowlist', async () => {
      await expect(ssrfFetch('https://evil.com/', { allowedHosts: ['api.example.com'] })).rejects.toThrow(AllowedHostsViolationError);
    });
    it('matches subdomain wildcards', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('https://api.example.com/x', {
        allowedHosts: ['*.example.com'],
        fetchImpl: fakeFetch,
        resolveFn: () => Promise.resolve('8.8.8.8'),
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
    it('does not match wildcard against the bare apex', async () => {
      await expect(ssrfFetch('https://example.com/', { allowedHosts: ['*.example.com'] })).rejects.toThrow(AllowedHostsViolationError);
    });
  });

  describe('private-IP denylist (rule 5 — supersedes allowlist)', () => {
    it('rejects 10.0.0.1 even when "10.0.0.1" is in the allowlist', async () => {
      await expect(ssrfFetch('https://10.0.0.1/', { allowedHosts: ['10.0.0.1'] })).rejects.toThrow(BlockedIpError);
    });
    it('rejects 169.254.169.254 (cloud metadata) regardless of allowlist', async () => {
      await expect(ssrfFetch('https://169.254.169.254/latest/', { allowedHosts: ['169.254.169.254'] })).rejects.toThrow(BlockedIpError);
    });
    it('rejects 192.168.1.1 even when allowlist contains it', async () => {
      await expect(ssrfFetch('https://192.168.1.1/', { allowedHosts: ['192.168.1.1'] })).rejects.toThrow(BlockedIpError);
    });
    it('allows 127.0.0.1 when allowlist explicitly contains "127.0.0.1"', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('http://127.0.0.1:11434/api/tags', {
        allowedHosts: ['127.0.0.1'],
        fetchImpl: fakeFetch,
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
    it('allows localhost when allowlist explicitly contains "localhost"', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('http://localhost:11434/api/tags', {
        allowedHosts: ['localhost'],
        fetchImpl: fakeFetch,
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
  });

  describe('timeout and size cap', () => {
    it('aborts after the configured timeout', async () => {
      const slowFetch = jest.fn().mockImplementation(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }),
      );
      const promise = ssrfFetch('http://localhost/', {
        allowedHosts: ['localhost'],
        fetchImpl: slowFetch,
        timeoutMs: 50,
      });
      await expect(promise).rejects.toThrow(/abort/i);
    });

    it('aborts and throws when response body exceeds maxBytes', async () => {
      const big1 = new Uint8Array(80);
      const big2 = new Uint8Array(80);
      const fakeFetch = jest.fn().mockResolvedValue(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(big1);
              controller.enqueue(big2);
              controller.close();
            },
          }),
        ),
      );
      await expect(
        ssrfFetch('http://localhost/', {
          allowedHosts: ['localhost'],
          fetchImpl: fakeFetch,
          maxBytes: 100,
        }),
      ).rejects.toThrow(/exceeded.*100/i);
    });
  });

  // -------------------------------------------------------------------------
  // Security additions beyond the task spec snippet
  // -------------------------------------------------------------------------

  describe('IPv6 loopback denylist', () => {
    it('rejects [::1] (IPv6 loopback) even when allowlist contains "::1"', async () => {
      await expect(ssrfFetch('http://[::1]:11434/', { allowedHosts: ['::1'] })).rejects.toThrow(BlockedIpError);
    });
  });

  describe('RFC 6598 / shared address space denylist (100.64.0.0/10)', () => {
    it('rejects 100.64.0.1 (AWS NAT hairpin range) even when allowlisted', async () => {
      await expect(ssrfFetch('https://100.64.0.1/', { allowedHosts: ['100.64.0.1'] })).rejects.toThrow(BlockedIpError);
    });
    it('rejects 100.127.255.255 (top of shared range) even when allowlisted', async () => {
      await expect(ssrfFetch('https://100.127.255.255/', { allowedHosts: ['100.127.255.255'] })).rejects.toThrow(BlockedIpError);
    });
    it('does NOT block 100.128.0.1 (just outside shared range)', async () => {
      // This IP is a public unicast address; the test should fail at the allowlist
      // stage (not in the IP denylist), so the error type is AllowedHostsViolationError.
      await expect(ssrfFetch('https://100.128.0.1/', { allowedHosts: [] })).rejects.toThrow(AllowedHostsViolationError);
    });
  });

  describe('redirect-following is disabled', () => {
    it('does not follow HTTP redirects (redirect: manual)', async () => {
      const redirectFetch = jest.fn().mockResolvedValue(new Response(null, { status: 302, headers: { Location: 'http://evil.internal/' } }));
      // The response is returned as-is; it is NOT followed. The caller receives the 302.
      const res = await ssrfFetch('https://api.example.com/', {
        allowedHosts: ['api.example.com'],
        fetchImpl: redirectFetch,
        resolveFn: () => Promise.resolve('8.8.8.8'),
      });
      expect(res.status).toBe(302);
      expect(redirectFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('always-blocked hostnames', () => {
    it('rejects metadata.google.internal regardless of allowlist', async () => {
      await expect(
        ssrfFetch('http://metadata.google.internal/', {
          allowedHosts: ['metadata.google.internal'],
        }),
      ).rejects.toThrow(BlockedIpError);
    });
  });

  describe('IPv4-mapped IPv6 denylist (svc-10-F1 follow-up)', () => {
    // The URL API normalizes IPv4-mapped IPv6 literals to compressed hex form:
    //   ::ffff:169.254.169.254 → ::ffff:a9fe:a9fe
    //   ::ffff:10.0.0.1        → ::ffff:a00:1
    //   ::ffff:127.0.0.1       → ::ffff:7f00:1
    // Before the shared-dto isBlockedIp swap, the local regex-based checker missed
    // these because it only matched plain string patterns, not IPv4-mapped addresses.
    // The allowlist entries below use the URL-normalized forms so the test correctly
    // exercises the IP denylist rather than failing at the allowlist check.
    it('rejects ::ffff:169.254.169.254 (IPv4-mapped cloud metadata) even when allowlisted', async () => {
      await expect(
        ssrfFetch('https://[::ffff:169.254.169.254]/', {
          // URL normalizes to ::ffff:a9fe:a9fe — must be allowlisted to reach the IP check
          allowedHosts: ['::ffff:a9fe:a9fe'],
          fetchImpl: jest.fn(),
        }),
      ).rejects.toThrow(BlockedIpError);
    });

    it('rejects ::ffff:10.0.0.1 (IPv4-mapped RFC-1918) even when allowlisted', async () => {
      await expect(
        ssrfFetch('https://[::ffff:10.0.0.1]/', {
          // URL normalizes to ::ffff:a00:1
          allowedHosts: ['::ffff:a00:1'],
          fetchImpl: jest.fn(),
        }),
      ).rejects.toThrow(BlockedIpError);
    });

    it('rejects ::ffff:127.0.0.1 (IPv4-mapped loopback) even when localhost is allowlisted', async () => {
      await expect(
        ssrfFetch('https://[::ffff:127.0.0.1]/', {
          // URL normalizes to ::ffff:7f00:1; loopback allowlist ('127.0.0.1','localhost')
          // must NOT be bypassed by the IPv4-mapped form
          allowedHosts: ['::ffff:7f00:1', '127.0.0.1', 'localhost'],
          fetchImpl: jest.fn(),
        }),
      ).rejects.toThrow(BlockedIpError);
    });
  });
});
