import { Test } from '@nestjs/testing';
import { CredentialTestService } from './credentialTest.service';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

jest.mock('@kineticflux/runner/dist/connectors/adp', () => ({
  adpTestCredentials: jest.fn(),
}));
jest.mock('@kineticflux/runner/dist/connectors/s3', () => ({
  s3TestCredentials: jest.fn(),
}));
jest.mock('@kineticflux/runner/dist/connectors/sftp', () => ({
  sftpTestCredentials: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { adpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/adp');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { s3TestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/s3');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sftpTestCredentials } = jest.requireMock('@kineticflux/runner/dist/connectors/sftp');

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

  it('routes s3 vendor to s3TestCredentials and returns VERIFIED on ok', async () => {
    s3TestCredentials.mockResolvedValue({ ok: true });
    const result = await svc.run('s3', { accessKeyId: 'x', secretAccessKey: 'y', region: 'us-east-1', bucket: 'b' });
    expect(s3TestCredentials).toHaveBeenCalledWith({ accessKeyId: 'x', secretAccessKey: 'y', region: 'us-east-1', bucket: 'b' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
  });

  it('routes s3 vendor to s3TestCredentials and returns FAILED on error', async () => {
    s3TestCredentials.mockResolvedValue({ ok: false, reason: 'Forbidden: Access Denied' });
    const result = await svc.run('s3', {});
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('Forbidden: Access Denied');
  });

  it('routes sftp vendor to sftpTestCredentials and returns VERIFIED on ok', async () => {
    sftpTestCredentials.mockResolvedValue({ ok: true });
    const result = await svc.run('sftp', { host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'secret' });
    expect(sftpTestCredentials).toHaveBeenCalledWith({ host: 'sftp.example.com', username: 'user', authMode: 'password', password: 'secret' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
  });

  it('routes sftp vendor to sftpTestCredentials and returns FAILED on error', async () => {
    sftpTestCredentials.mockResolvedValue({ ok: false, reason: 'AuthError: Authentication failed' });
    const result = await svc.run('sftp', {});
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('AuthError: Authentication failed');
  });
});
