import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';
import { ConnectorInstanceInternalController } from './connectorInstanceInternal.controller';
import {
  ConnectorInstanceInternalService,
  type ResolvedConnectorCredentialsEnvelope,
} from './connectorInstanceInternal.service';

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const S3_ENVELOPE: ResolvedConnectorCredentialsEnvelope = {
  authType: 'S3_ACCESS_KEY',
  creds: {
    accessKeyId: 'AKIA123',
    secretAccessKey: 'secret456',
    region: 'us-east-1',
    bucket: 'my-kf-artifacts',
  },
};

const SFTP_ENVELOPE: ResolvedConnectorCredentialsEnvelope = {
  authType: 'SFTP' as ResolvedConnectorCredentialsEnvelope['authType'],
  creds: {
    host: 'sftp.example.com',
    username: 'svc',
    authMode: 'password',
    hostKeyFingerprint: null,
    password: 'hunter2',
  },
};

function buildModule(resolveResult: unknown) {
  return Test.createTestingModule({
    controllers: [ConnectorInstanceInternalController],
    providers: [
      {
        provide: ConnectorInstanceInternalService,
        useValue: {
          resolveCredentialsEnvelope: jest.fn().mockResolvedValue(resolveResult),
        },
      },
    ],
  }).compile();
}

describe('ConnectorInstanceInternalController', () => {
  it('controller is defined', async () => {
    const module = await buildModule(S3_ENVELOPE);
    const controller = module.get(ConnectorInstanceInternalController);
    expect(controller).toBeDefined();
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards = Reflect.getMetadata('__guards__', ConnectorInstanceInternalController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('resolveCredentials returns the S3 envelope when the instance is S3', async () => {
    const module = await buildModule(S3_ENVELOPE);
    const controller = module.get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID);

    expect(result.authType).toBe('S3_ACCESS_KEY');
    expect(result.creds).toMatchObject({
      accessKeyId: 'AKIA123',
      secretAccessKey: 'secret456',
      region: 'us-east-1',
      bucket: 'my-kf-artifacts',
    });
  });

  it('resolveCredentials propagates the optional endpoint inside creds', async () => {
    const withEndpoint: ResolvedConnectorCredentialsEnvelope = {
      authType: 'S3_ACCESS_KEY',
      creds: { ...S3_ENVELOPE.creds, endpoint: 'https://minio.example.com' } as ResolvedConnectorCredentialsEnvelope['creds'],
    };
    const module = await buildModule(withEndpoint);
    const controller = module.get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID);

    expect(result.authType).toBe('S3_ACCESS_KEY');
    expect((result.creds as { endpoint?: string }).endpoint).toBe('https://minio.example.com');
  });

  it('resolveCredentials returns an SFTP envelope when the instance is SFTP', async () => {
    const module = await buildModule(SFTP_ENVELOPE);
    const controller = module.get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID);

    expect(result.authType).toBe('SFTP');
    expect(result.creds).toMatchObject({
      host: 'sftp.example.com',
      username: 'svc',
      authMode: 'password',
      hostKeyFingerprint: null,
    });
  });

  it('propagates NotFoundException from service', async () => {
    const module = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveCredentialsEnvelope: jest.fn().mockRejectedValue(new NotFoundException(`ConnectorInstance ${INSTANCE_ID} not found`)),
          },
        },
      ],
    }).compile();

    const controller = module.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('propagates BadRequestException from service (unsupported authType)', async () => {
    const module = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveCredentialsEnvelope: jest.fn().mockRejectedValue(
              new BadRequestException(`Credential resolution is not supported for connector authType='API_KEY'`),
            ),
          },
        },
      ],
    }).compile();

    const controller = module.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
  });
});
