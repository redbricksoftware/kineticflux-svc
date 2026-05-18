import { Test } from '@nestjs/testing';
import { CredentialTestService } from './credentialTest.service';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

jest.mock('@kineticflux/runner/dist/connectors/adp', () => ({
  adpTestCredentials: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { adpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/adp');

describe('CredentialTestService', () => {
  let svc: CredentialTestService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = await Test.createTestingModule({ providers: [CredentialTestService] }).compile();
    svc = m.get(CredentialTestService);
  });

  it('returns VERIFIED + durationMs when the adapter returns ok', async () => {
    adpTestCredentials.mockResolvedValue({ ok: true });
    const result = await svc.run('adp', { clientId: 'x' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.reason).toBeUndefined();
  });

  it('returns FAILED + reason when adapter returns ok=false', async () => {
    adpTestCredentials.mockResolvedValue({ ok: false, reason: 'invalid_client' });
    const result = await svc.run('adp', {});
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('invalid_client');
  });

  it('throws MethodNotAllowed for vendor without a registered adapter', async () => {
    await expect(svc.run('unknown-vendor', {})).rejects.toThrow(/no test adapter/i);
  });
});
