import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { QuickbooksTokenService } from './quickbooksToken.service.js';

const MOCK_CLIENT_ID = 'testclientid12345678';
const MOCK_CLIENT_SECRET = 'testsecretvalue12345678';
const MOCK_REFRESH_TOKEN = 'refreshtoken12345678';
const MOCK_ACCESS_TOKEN = 'mock_qbo_access_token_abc123';

type FetchStubResponse = Pick<Response, 'ok' | 'status'> & { json: () => Promise<unknown> };
function stubResponse(r: FetchStubResponse): Response {
  return r as unknown as Response;
}

describe('QuickbooksTokenService', () => {
  let service: QuickbooksTokenService;
  let fetchSpy: jest.SpyInstance<Promise<Response>, Parameters<typeof fetch>>;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [QuickbooksTokenService],
    }).compile();

    service = module.get<QuickbooksTokenService>(QuickbooksTokenService);
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('refresh', () => {
    it('returns the new access/refresh tokens on success', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ access_token: MOCK_ACCESS_TOKEN, refresh_token: 'new-refresh', expires_in: 3600 }),
        }),
      );

      const result = await service.refresh({ clientId: MOCK_CLIENT_ID, clientSecret: MOCK_CLIENT_SECRET, refreshToken: MOCK_REFRESH_TOKEN });

      expect(result.accessToken).toBe(MOCK_ACCESS_TOKEN);
      expect(result.refreshToken).toBe('new-refresh');
    });

    // SVC-QUAL-006: the client-facing message must never contain the vendor's
    // error_description — even when it echoes the submitted secret/refreshToken.
    it('throws a generic reconnect-required message on 401 — no vendor error_description leaked', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: 'invalid_grant', error_description: `refresh_token ${MOCK_REFRESH_TOKEN} is revoked` }),
        }),
      );

      const err = await service.refresh({ clientId: MOCK_CLIENT_ID, clientSecret: MOCK_CLIENT_SECRET, refreshToken: MOCK_REFRESH_TOKEN }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      const message = (err as BadRequestException).message;
      expect(message).toMatch(/re-authorized/i);
      expect(message).not.toContain(MOCK_REFRESH_TOKEN);
      expect(message).not.toContain('invalid_grant');
    });

    it('throws a generic message on 5xx — no vendor error_description leaked', async () => {
      fetchSpy.mockResolvedValueOnce(
        stubResponse({
          ok: false,
          status: 503,
          json: () => Promise.resolve({ error: 'server_error', error_description: `client_secret ${MOCK_CLIENT_SECRET} rejected` }),
        }),
      );

      const err = await service.refresh({ clientId: MOCK_CLIENT_ID, clientSecret: MOCK_CLIENT_SECRET, refreshToken: MOCK_REFRESH_TOKEN }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableException);
      const message = (err as ServiceUnavailableException).message;
      expect(message).not.toContain(MOCK_CLIENT_SECRET);
      expect(message).not.toContain('server_error');
    });

    it('throws on network error', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(service.refresh({ clientId: MOCK_CLIENT_ID, clientSecret: MOCK_CLIENT_SECRET, refreshToken: MOCK_REFRESH_TOKEN })).rejects.toThrow(/unable to reach/i);
    });
  });
});
