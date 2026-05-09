import { ssrfFetch, AllowedHostsViolationError, BlockedIpError } from './ssrfGuard';

describe('ssrfGuard', () => {
  describe('scheme validation', () => {
    it('rejects file:// urls', async () => {
      await expect(
        ssrfFetch('file:///etc/passwd', { allowedHosts: ['localhost'] }),
      ).rejects.toThrow(/scheme/i);
    });
    it('rejects gopher:// urls', async () => {
      await expect(
        ssrfFetch('gopher://x', { allowedHosts: ['localhost'] }),
      ).rejects.toThrow(/scheme/i);
    });
    it('accepts http and https', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('https://api.example.com/x', {
        allowedHosts: ['api.example.com'],
        fetchImpl: fakeFetch,
        resolveFn: async () => '203.0.113.10', // TEST-NET-3, RFC 5737 — documentation range
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
  });

  describe('hostname allowlist', () => {
    it('rejects hosts not in the allowlist', async () => {
      await expect(
        ssrfFetch('https://evil.com/', { allowedHosts: ['api.example.com'] }),
      ).rejects.toThrow(AllowedHostsViolationError);
    });
    it('matches subdomain wildcards', async () => {
      const fakeFetch = jest.fn().mockResolvedValue(new Response('ok'));
      await ssrfFetch('https://api.example.com/x', {
        allowedHosts: ['*.example.com'],
        fetchImpl: fakeFetch,
        resolveFn: async () => '203.0.113.10',
      });
      expect(fakeFetch).toHaveBeenCalled();
    });
    it('does not match wildcard against the bare apex', async () => {
      await expect(
        ssrfFetch('https://example.com/', { allowedHosts: ['*.example.com'] }),
      ).rejects.toThrow(AllowedHostsViolationError);
    });
  });

  describe('private-IP denylist (rule 5 — supersedes allowlist)', () => {
    it('rejects 10.0.0.1 even when "10.0.0.1" is in the allowlist', async () => {
      await expect(
        ssrfFetch('https://10.0.0.1/', { allowedHosts: ['10.0.0.1'] }),
      ).rejects.toThrow(BlockedIpError);
    });
    it('rejects 169.254.169.254 (cloud metadata) regardless of allowlist', async () => {
      await expect(
        ssrfFetch('https://169.254.169.254/latest/', { allowedHosts: ['169.254.169.254'] }),
      ).rejects.toThrow(BlockedIpError);
    });
    it('rejects 192.168.1.1 even when allowlist contains it', async () => {
      await expect(
        ssrfFetch('https://192.168.1.1/', { allowedHosts: ['192.168.1.1'] }),
      ).rejects.toThrow(BlockedIpError);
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
      await expect(
        ssrfFetch('http://[::1]:11434/', { allowedHosts: ['::1'] }),
      ).rejects.toThrow(BlockedIpError);
    });
  });

  describe('RFC 6598 / shared address space denylist (100.64.0.0/10)', () => {
    it('rejects 100.64.0.1 (AWS NAT hairpin range) even when allowlisted', async () => {
      await expect(
        ssrfFetch('https://100.64.0.1/', { allowedHosts: ['100.64.0.1'] }),
      ).rejects.toThrow(BlockedIpError);
    });
    it('rejects 100.127.255.255 (top of shared range) even when allowlisted', async () => {
      await expect(
        ssrfFetch('https://100.127.255.255/', { allowedHosts: ['100.127.255.255'] }),
      ).rejects.toThrow(BlockedIpError);
    });
    it('does NOT block 100.128.0.1 (just outside shared range)', async () => {
      // This IP is a public unicast address; the test should fail at the allowlist
      // stage (not in the IP denylist), so the error type is AllowedHostsViolationError.
      await expect(
        ssrfFetch('https://100.128.0.1/', { allowedHosts: [] }),
      ).rejects.toThrow(AllowedHostsViolationError);
    });
  });

  describe('redirect-following is disabled', () => {
    it('does not follow HTTP redirects (redirect: manual)', async () => {
      const redirectFetch = jest.fn().mockResolvedValue(
        new Response(null, { status: 302, headers: { Location: 'http://evil.internal/' } }),
      );
      // The response is returned as-is; it is NOT followed. The caller receives the 302.
      const res = await ssrfFetch('https://api.example.com/', {
        allowedHosts: ['api.example.com'],
        fetchImpl: redirectFetch,
        resolveFn: async () => '203.0.113.10',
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
});
