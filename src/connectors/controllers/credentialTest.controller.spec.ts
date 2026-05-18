import { Test } from '@nestjs/testing';
import { CredentialTestController } from './credentialTest.controller';
import { CredentialTestService } from '../services/credentialTest.service';
import { CredentialTestStatusENUM } from '@kineticflux/shared-dto';

describe('CredentialTestController', () => {
  let ctl: CredentialTestController;
  const svc = { run: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    const m = await Test.createTestingModule({
      controllers: [CredentialTestController],
      providers: [{ provide: CredentialTestService, useValue: svc }],
    }).compile();
    ctl = m.get(CredentialTestController);
  });

  it('forwards (vendor, fields) to the service and returns the result', async () => {
    svc.run.mockResolvedValue({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 11 });
    const result = await ctl.test('org-1', 'adp', { fields: { clientId: 'x' } });
    expect(svc.run).toHaveBeenCalledWith('adp', { clientId: 'x' });
    expect(result.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(result.durationMs).toBe(11);
  });

  it('returns FAILED + reason when the service reports failure', async () => {
    svc.run.mockResolvedValue({ status: CredentialTestStatusENUM.FAILED, durationMs: 5, reason: 'invalid_client' });
    const result = await ctl.test('org-1', 'adp', { fields: {} });
    expect(result.status).toBe(CredentialTestStatusENUM.FAILED);
    expect(result.reason).toBe('invalid_client');
  });
});
