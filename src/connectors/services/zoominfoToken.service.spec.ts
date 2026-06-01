import { ZoominfoTokenService } from './zoominfoToken.service.js';
import { BadRequestException } from '@nestjs/common';
import { generateKeyPairSync } from 'node:crypto';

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

describe('ZoominfoTokenService', () => {
  let service: ZoominfoTokenService;
  let fetchSpy: jest.SpyInstance;

  const MOCK_USERNAME = 'user@example.com';
  const MOCK_CLIENT_ID = 'test-client-id-123';
  const MOCK_ACCESS_TOKEN = 'mock_zoominfo_access_jwt_abc123';
  // An invalid PEM body — makes node:crypto.createSign().sign() throw, exercising
  // the signing-failure branch.
  const BAD_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMOCK_KEY_MATERIAL\n-----END PRIVATE KEY-----';

  // A real throwaway RSA key so buildClientJwt actually signs — this lets the tests
  // reach (and assert on) the HTTP-classification branches instead of dying at the
  // signer. Generated once for the suite.
  let testPrivateKey: string;

  beforeAll(() => {
    testPrivateKey = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
  });

  beforeEach(() => {
    service = new ZoominfoTokenService();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('throws BadRequestException with a user-friendly message on signing failure (invalid PEM)', async () => {
      const err = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, BAD_PRIVATE_KEY).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toMatch(/failed to sign/i);
      // A bad key fails before any network call is made.
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws BadRequestException on 401 auth failure', async () => {
      fetchSpy.mockResolvedValue(fetchJson(401, { message: 'Invalid credentials' }));

      const err = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, testPrivateKey).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toMatch(/credentials are invalid/i);
    });

    it('throws BadRequestException on network error', async () => {
      fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));

      const err = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, testPrivateKey).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toMatch(/unable to reach/i);
    });

    it('throws BadRequestException when the response jwt field is missing', async () => {
      fetchSpy.mockResolvedValue(fetchJson(200, { status: 'success' })); // no jwt field

      const err = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, testPrivateKey).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).toMatch(/missing jwt field/i);
    });

    it('returns the access token on success', async () => {
      fetchSpy.mockResolvedValue(fetchJson(200, { jwt: MOCK_ACCESS_TOKEN }));

      const token = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, testPrivateKey);

      expect(token).toBe(MOCK_ACCESS_TOKEN);
    });

    it('never includes privateKey material in thrown error messages', async () => {
      // A recognisable marker embedded in an otherwise-invalid PEM: signing fails,
      // and the marker must NOT surface in the thrown message.
      const markedBadKey = '-----BEGIN PRIVATE KEY-----\nSECRET_KEY_MATERIAL\n-----END PRIVATE KEY-----';

      const err = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, markedBadKey).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as Error).message).not.toContain('SECRET_KEY_MATERIAL');
    });
  });
});
