import { INestApplication, ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { GlobalExceptionFilter } from '../../exception.filter.js';
import { AdpProxyService } from './adpProxy.service.js';
import { ConnectorInstanceInternalController } from './connectorInstanceInternal.controller.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** svc-028-02: by this header the runner knows whether it may send a write again. */
describe('X-KF-Adp-Reached', () => {
  let app: INestApplication;
  const executeForRun = jest.fn<Promise<unknown>, Parameters<AdpProxyService['executeForRun']>>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ConnectorInstanceInternalController],
      providers: [
        { provide: ConnectorInstanceInternalService, useValue: {} },
        { provide: AdpProxyService, useValue: { executeForRun } },
      ],
    })
      .overrideGuard(InternalRunnerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });
  afterAll(() => app.close());

  const post = () =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .post(`/internal/connector-instances/${ID}/adp-request`)
      .set('X-KF-Run-Id', ID)
      .send({ method: 'POST', path: '/x' });

  it('is `no` on an error from before the call to ADP, whatever the error is', async () => {
    executeForRun.mockRejectedValueOnce(new ServiceUnavailableException('no connection'));
    await post().expect(503).expect('X-KF-Adp-Reached', 'no');
    executeForRun.mockRejectedValueOnce(new Error('something else'));
    await post().expect(500).expect('X-KF-Adp-Reached', 'no');
  });

  it('is `maybe` once ADP may have the call, on an error and on an answer', async () => {
    executeForRun.mockImplementationOnce((_id, _run, _spec, onReached) => {
      onReached?.(true);
      return Promise.reject(new Error('afterwards'));
    });
    await post().expect(500).expect('X-KF-Adp-Reached', 'maybe');
    executeForRun.mockImplementationOnce((_id, _run, _spec, onReached) => {
      onReached?.(true);
      return Promise.resolve({ statusCode: 200, body: {} });
    });
    await post().expect(201).expect('X-KF-Adp-Reached', 'maybe');
  });
});
