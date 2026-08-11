import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { ConnectorInstanceInternalController } from './connectorInstanceInternal.controller.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from './credentials/envelope.js';
import { AdpProxyService } from './adpProxy.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

/** Minimal stub for AdpProxyService — the controller just delegates to it. */
const ADP_PROXY_STUB = {
  executeForRun: jest.fn().mockResolvedValue({ statusCode: 200, body: {} }),
};

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RUN_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

const S3_ENVELOPE: ResolvedConnectorCredentialsEnvelope = {
  authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
  creds: {
    accessKeyId: 'AKIA123',
    secretAccessKey: 'secret456',
    region: 'us-east-1',
    bucket: 'my-kf-artifacts',
  },
};

const SFTP_ENVELOPE: ResolvedConnectorCredentialsEnvelope = {
  authType: ConnectorAuthTypeENUM.SFTP,
  creds: {
    host: 'sftp.example.com',
    username: 'svc',
    authMode: 'password',
    hostKeyFingerprint: null,
    password: 'hunter2',
  },
};

function buildModule(resolveResult: unknown) {
  const forRun = jest.fn().mockResolvedValue(resolveResult);
  return {
    forRun,
    mod: Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            // The controller binds to the run's org via this method.
            resolveCredentialsEnvelopeForRun: forRun,
            resolveCredentialsEnvelope: jest.fn(),
          },
        },
        {
          provide: AdpProxyService,
          useValue: ADP_PROXY_STUB,
        },
        // InternalRunnerGuard requires Redis for nonce replay protection.
        // Unit tests stub it out — replay protection is tested in the guard's own spec.
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
      ],
    }).compile(),
  };
}

describe('ConnectorInstanceInternalController', () => {
  it('controller is defined', async () => {
    const { mod } = buildModule(S3_ENVELOPE);
    const controller = (await mod).get(ConnectorInstanceInternalController);
    expect(controller).toBeDefined();
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards: unknown = Reflect.getMetadata('__guards__', ConnectorInstanceInternalController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('binds the credential lookup to the run named in X-KF-Run-Id (G2)', async () => {
    const { forRun, mod } = buildModule(S3_ENVELOPE);
    const controller = (await mod).get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID, RUN_ID);

    expect(result.authType).toBe('S3_ACCESS_KEY');
    expect(forRun).toHaveBeenCalledWith(INSTANCE_ID, RUN_ID);
  });

  it('rejects the request when the X-KF-Run-Id header is MISSING (fail closed — no unscoped lookup)', async () => {
    const { forRun, mod } = buildModule(S3_ENVELOPE);
    const controller = (await mod).get(ConnectorInstanceInternalController);

    await expect(controller.resolveCredentials(INSTANCE_ID, undefined)).rejects.toBeInstanceOf(BadRequestException);
    // Crucially, the service was never consulted — no lookup happened at all.
    expect(forRun).not.toHaveBeenCalled();
  });

  it('rejects the request when X-KF-Run-Id is not a UUID', async () => {
    const { forRun, mod } = buildModule(S3_ENVELOPE);
    const controller = (await mod).get(ConnectorInstanceInternalController);

    await expect(controller.resolveCredentials(INSTANCE_ID, 'not-a-uuid')).rejects.toBeInstanceOf(BadRequestException);
    expect(forRun).not.toHaveBeenCalled();
  });

  it('propagates the optional endpoint inside creds', async () => {
    const withEndpoint: ResolvedConnectorCredentialsEnvelope = {
      authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
      creds: { ...S3_ENVELOPE.creds, endpoint: 'https://minio.example.com' },
    };
    const { mod } = buildModule(withEndpoint);
    const controller = (await mod).get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID, RUN_ID);

    expect(result.authType).toBe('S3_ACCESS_KEY');
    expect((result.creds as { endpoint?: string }).endpoint).toBe('https://minio.example.com');
  });

  it('returns an SFTP envelope when the instance is SFTP', async () => {
    const { mod } = buildModule(SFTP_ENVELOPE);
    const controller = (await mod).get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID, RUN_ID);

    expect(result.authType).toBe('SFTP');
    expect(result.creds).toMatchObject({
      host: 'sftp.example.com',
      username: 'svc',
      authMode: 'password',
      hostKeyFingerprint: null,
    });
  });

  it('propagates NotFoundException from service (run or instance not found)', async () => {
    const mod = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveCredentialsEnvelopeForRun: jest.fn().mockRejectedValue(new NotFoundException(`ConnectorInstance ${INSTANCE_ID} not found`)),
          },
        },
        { provide: AdpProxyService, useValue: ADP_PROXY_STUB },
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
      ],
    }).compile();

    const controller = mod.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID, RUN_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('propagates BadRequestException from service (unsupported authType)', async () => {
    const mod = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveCredentialsEnvelopeForRun: jest.fn().mockRejectedValue(new BadRequestException(`Credential resolution is not supported for connector authType='API_KEY'`)),
          },
        },
        { provide: AdpProxyService, useValue: ADP_PROXY_STUB },
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
      ],
    }).compile();

    const controller = mod.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID, RUN_ID)).rejects.toBeInstanceOf(BadRequestException);
  });
});
