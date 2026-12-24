import { BadRequestException, INestApplication, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { json } from 'express';
import request from 'supertest';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { GlobalExceptionFilter } from '../../exception.filter.js';
import { AdpProxyService } from './adpProxy.service.js';
import { adpNotReachedMiddleware, AdpRefusedError } from './adpReached.js';
import { ConnectorInstanceInternalController } from './connectorInstanceInternal.controller.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';

const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** svc-028-02: by this header the runner knows whether it may send a write again. */
describe('X-KF-Adp-Reached', () => {
  let app: INestApplication;
  let refuse: boolean;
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
      .useValue({ canActivate: () => !refuse })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    // As in main.ts.
    app.use(adpNotReachedMiddleware());
    app.use(json({ limit: '1kb' }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });
  beforeEach(() => {
    refuse = false;
  });
  afterAll(() => app.close());

  const post = (body: object | string = { method: 'POST', path: '/x' }, id = ID, runId = ID) =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .post(`/internal/connector-instances/${id}/adp-request`)
      .set('X-KF-Run-Id', runId)
      .set('Content-Type', 'application/json')
      .send(body);

  // The runner takes an answer without the header as "may have been done". (svc-936-01)
  it('is `no` on every refusal of svc itself', async () => {
    await post({ method: 'POST', path: 'no slash' }).expect(400).expect('X-KF-Adp-Reached', 'no');
    await post(undefined, 'no-uuid').expect(400).expect('X-KF-Adp-Reached', 'no');
    await post(undefined, ID, 'no-uuid').expect(400).expect('X-KF-Adp-Reached', 'no');
    await post('{"method":').expect(400).expect('X-KF-Adp-Reached', 'no');
    await post({ method: 'POST', path: '/x', body: 'x'.repeat(2000) })
      .expect(413)
      .expect('X-KF-Adp-Reached', 'no');
    refuse = true;
    await post().expect(403).expect('X-KF-Adp-Reached', 'no');
    expect(executeForRun).not.toHaveBeenCalled();
  });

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

  it('X-KF-Adp-Refused says what a person has to correct, and is not there otherwise (runner-031-02)', async () => {
    await post({ method: 'POST', path: 'no slash' }).expect(400).expect('X-KF-Adp-Refused', 'request');
    await post({ method: 'HEAD', path: '/x' }).expect(400).expect('X-KF-Adp-Refused', 'request');
    for (const refusal of ['credentials', 'disabled', 'request'] as const) {
      executeForRun.mockRejectedValueOnce(new AdpRefusedError(refusal, 'why'));
      await post().expect(400).expect('X-KF-Adp-Refused', refusal);
    }
    executeForRun.mockRejectedValueOnce(new BadRequestException('something in svc'));
    executeForRun.mockRejectedValueOnce(new ServiceUnavailableException('ADP is away'));
    executeForRun.mockResolvedValueOnce({ statusCode: 200, body: {} });
    for (const answer of [await post(undefined, 'no-uuid'), await post(), await post(), await post()]) expect(answer.headers).not.toHaveProperty('x-kf-adp-refused');
  });
});
