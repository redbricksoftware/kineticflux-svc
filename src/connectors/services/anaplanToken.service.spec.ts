import { AnaplanTokenService } from './anaplanToken.service.js';
import { BadRequestException } from '@nestjs/common';

/**
 * Build a minimal fetch Response stub carrying only the fields the service reads
 * (ok/status/json). The partial→Response cast lives here once (it is genuinely
 * narrowing, so it is NOT an unnecessary assertion); call sites stay cast-free,
 * and `json` returns an already-resolved promise so there is no needless `async`.
 */
function fetchJson(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

describe('AnaplanTokenService', () => {
  let service: AnaplanTokenService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    service = new AnaplanTokenService();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  it('mints a token on success (HTTP 200 with tokenInfo)', async () => {
    fetchSpy.mockResolvedValueOnce(fetchJson(200, { tokenInfo: { tokenValue: 'test-anaplan-token-abc123', expiresAt: Date.now() + 3_600_000 } }));

    const token = await service.mintToken('user@example.com', 'secret-password');
    expect(token).toBe('test-anaplan-token-abc123');
  });

  // ---------------------------------------------------------------------------
  // Auth failure (401)
  // ---------------------------------------------------------------------------

  it('throws BadRequestException with user-friendly message on 401', async () => {
    fetchSpy.mockResolvedValue(fetchJson(401, { status: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or password' } }));

    let caughtMessage = '';
    try {
      await service.mintToken('bad@user.com', 'wrongpass');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).toContain('credentials are invalid');
    // SECURITY: password must NOT appear in the error message
    expect(caughtMessage).not.toContain('wrongpass');
  });

  // ---------------------------------------------------------------------------
  // Non-401 error from Anaplan
  // ---------------------------------------------------------------------------

  it('throws BadRequestException on non-401 HTTP error (500)', async () => {
    fetchSpy.mockResolvedValue(fetchJson(500, { status: { code: 'INTERNAL_ERROR', message: 'Internal server error' } }));

    let caughtMessage = '';
    try {
      await service.mintToken('user@example.com', 'pass');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).toContain('500');
  });

  // ---------------------------------------------------------------------------
  // Network error
  // ---------------------------------------------------------------------------

  it('throws BadRequestException on network error (fetch throws)', async () => {
    fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));

    let caughtMessage = '';
    try {
      await service.mintToken('user@example.com', 'pass');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).toContain('Unable to reach Anaplan');
    expect(caughtMessage).not.toContain('pass');
  });

  // ---------------------------------------------------------------------------
  // Missing tokenValue in response
  // ---------------------------------------------------------------------------

  it('throws BadRequestException when tokenValue is missing in response', async () => {
    // tokenValue intentionally absent
    fetchSpy.mockResolvedValue(fetchJson(200, { tokenInfo: { expiresAt: Date.now() + 3_600_000 } }));

    let caughtMessage = '';
    try {
      await service.mintToken('user@example.com', 'pass');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).toContain('tokenValue');
  });

  // ---------------------------------------------------------------------------
  // SECURITY: password never appears in any thrown error message
  // ---------------------------------------------------------------------------

  it('never includes the password in error messages (401 path)', async () => {
    const sensitivePassword = 'super-secret-password-XYZ';

    fetchSpy.mockResolvedValue(fetchJson(401, { status: { message: 'Unauthorized' } }));

    let caughtMessage = '';
    try {
      await service.mintToken('user@example.com', sensitivePassword);
    } catch (err) {
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).not.toContain(sensitivePassword);
  });

  it('never includes the password in error messages (network path)', async () => {
    const sensitivePassword = 'super-secret-password-XYZ';

    fetchSpy.mockRejectedValue(new Error('Connection refused'));

    let caughtMessage = '';
    try {
      await service.mintToken('user@example.com', sensitivePassword);
    } catch (err) {
      caughtMessage = (err as BadRequestException).message;
    }

    expect(caughtMessage).not.toContain(sensitivePassword);
  });
});
