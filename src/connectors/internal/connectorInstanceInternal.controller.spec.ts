import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard';
import { ConnectorInstanceInternalController } from './connectorInstanceInternal.controller';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service';

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const BASE_CREDS = {
  accessKeyId: 'AKIA123',
  secretAccessKey: 'secret456',
  region: 'us-east-1',
  bucket: 'my-kf-artifacts',
};

function buildModule(resolveResult: unknown) {
  return Test.createTestingModule({
    controllers: [ConnectorInstanceInternalController],
    providers: [
      {
        provide: ConnectorInstanceInternalService,
        useValue: { resolveS3Credentials: jest.fn().mockResolvedValue(resolveResult) },
      },
    ],
  }).compile();
}

describe('ConnectorInstanceInternalController', () => {
  it('controller is defined', async () => {
    const module = await buildModule(BASE_CREDS);
    const controller = module.get(ConnectorInstanceInternalController);
    expect(controller).toBeDefined();
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards = Reflect.getMetadata('__guards__', ConnectorInstanceInternalController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('resolveCredentials delegates to service and returns full shape', async () => {
    const module = await buildModule(BASE_CREDS);
    const controller = module.get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID);

    expect(result).toMatchObject(BASE_CREDS);
    expect(result.endpoint).toBeUndefined();
  });

  it('resolveCredentials returns endpoint when present', async () => {
    const withEndpoint = { ...BASE_CREDS, endpoint: 'https://minio.example.com' };
    const module = await buildModule(withEndpoint);
    const controller = module.get(ConnectorInstanceInternalController);
    const result = await controller.resolveCredentials(INSTANCE_ID);

    expect(result.endpoint).toBe('https://minio.example.com');
  });

  it('propagates NotFoundException from service', async () => {
    const module = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveS3Credentials: jest.fn().mockRejectedValue(
              new NotFoundException(`ConnectorInstance ${INSTANCE_ID} not found`),
            ),
          },
        },
      ],
    }).compile();

    const controller = module.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('propagates BadRequestException from service (non-S3 vendor)', async () => {
    const module = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        {
          provide: ConnectorInstanceInternalService,
          useValue: {
            resolveS3Credentials: jest.fn().mockRejectedValue(
              new BadRequestException(`Credential resolution is only supported for S3 connector instances`),
            ),
          },
        },
      ],
    }).compile();

    const controller = module.get(ConnectorInstanceInternalController);
    await expect(controller.resolveCredentials(INSTANCE_ID)).rejects.toBeInstanceOf(BadRequestException);
  });
});
