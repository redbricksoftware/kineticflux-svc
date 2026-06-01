import { ZoominfoTokenService } from './zoominfoToken.service.js';
import { BadRequestException } from '@nestjs/common';

describe('ZoominfoTokenService', () => {
  let service: ZoominfoTokenService;
  let fetchSpy: jest.SpyInstance;

  const MOCK_USERNAME = 'user@example.com';
  const MOCK_CLIENT_ID = 'test-client-id-123';
  const MOCK_PRIVATE_KEY =
    '-----BEGIN PRIVATE KEY-----\nMOCK_KEY_MATERIAL\n-----END PRIVATE KEY-----';
  const MOCK_ACCESS_TOKEN = 'mock_zoominfo_access_jwt_abc123';

  beforeEach(() => {
    service = new ZoominfoTokenService();
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('mintToken', () => {
    it('throws BadRequestException with user-friendly message on signing failure (invalid PEM)', async () => {
      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, MOCK_PRIVATE_KEY),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, MOCK_PRIVATE_KEY),
      ).rejects.toThrow(/failed to sign/i);
    });

    it('throws BadRequestException on 401 auth failure', async () => {
      // Simulate a valid signing by mocking fetch directly
      // (We can't create a real RSA key here easily, so we test after signing fails)
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Invalid credentials' }),
      } as unknown as Response);

      // Use a mock that bypasses the signing step
      const serviceSpy = jest
        .spyOn(service as unknown as { buildClientJwt: () => string }, 'buildClientJwt')
        .mockReturnValueOnce('mock.signed.jwt');

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(/credentials are invalid/i);

      serviceSpy.mockRestore();
    });

    it('throws BadRequestException on network error', async () => {
      const serviceSpy = jest
        .spyOn(service as unknown as { buildClientJwt: () => string }, 'buildClientJwt')
        .mockReturnValueOnce('mock.signed.jwt');

      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(/unable to reach/i);

      serviceSpy.mockRestore();
    });

    it('throws BadRequestException when response jwt field is missing', async () => {
      const serviceSpy = jest
        .spyOn(service as unknown as { buildClientJwt: () => string }, 'buildClientJwt')
        .mockReturnValue('mock.signed.jwt');

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'success' }), // no jwt field
      } as unknown as Response);

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key'),
      ).rejects.toThrow(/missing jwt field/i);

      serviceSpy.mockRestore();
    });

    it('returns access token on success', async () => {
      const serviceSpy = jest
        .spyOn(service as unknown as { buildClientJwt: () => string }, 'buildClientJwt')
        .mockReturnValueOnce('mock.signed.jwt');

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ jwt: MOCK_ACCESS_TOKEN }),
      } as unknown as Response);

      const token = await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, 'valid-looking-key');
      expect(token).toBe(MOCK_ACCESS_TOKEN);

      serviceSpy.mockRestore();
    });

    it('never includes privateKey material in thrown error messages', async () => {
      const realPrivateKey = '-----BEGIN PRIVATE KEY-----\nSECRET_KEY_MATERIAL\n-----END PRIVATE KEY-----';
      let thrown: Error | undefined;
      try {
        await service.mintToken(MOCK_USERNAME, MOCK_CLIENT_ID, realPrivateKey);
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown).toBeDefined();
      expect(thrown?.message).not.toContain('SECRET_KEY_MATERIAL');
    });
  });
});
