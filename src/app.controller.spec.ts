import { Test, TestingModule } from '@nestjs/testing';
import type { Response } from 'express';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { ReadinessService, type ReadinessReport } from './platform/health/services/readiness.service.js';

/**
 * `SkipThrottle()` writes one metadata key PER named throttler:
 * `THROTTLER_SKIP + name` (throttler.decorator.js `setThrottlerMetadata`), and
 * THROTTLER_SKIP itself is not re-exported from the package root — its
 * `exports` map is a closed list — so the composed key is spelled out here.
 */
const THROTTLER_SKIP_DEFAULT = 'THROTTLER:SKIPdefault';

function makeRes(): Response & { status: jest.Mock } {
  const res = { status: jest.fn() } as unknown as Response & { status: jest.Mock };
  res.status.mockReturnValue(res);
  return res;
}

const READY: ReadinessReport = {
  status: 'ready',
  bootComplete: true,
  checkedAt: '2026-08-18T00:00:00.000Z',
  reasons: [],
  degraded: [],
  dependencies: {},
};

describe('AppController', () => {
  let appController: AppController;
  const readiness = { check: jest.fn() };

  beforeEach(async () => {
    readiness.check.mockReset();
    readiness.check.mockResolvedValue(READY);
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService, { provide: ReadinessService, useValue: readiness }],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  it('is exempt from the Redis-backed global throttler (RES-SVC-4)', () => {
    // ThrottlerGuard is APP_GUARD #1 and runs BEFORE the auth guard, so
    // `@Public()` does not cover it. Without this exemption every probe awaits a
    // Redis command, and a Redis outage fails liveness on every pod at once.
    expect(Reflect.getMetadata(THROTTLER_SKIP_DEFAULT, AppController)).toBe(true);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });
  });

  describe('health', () => {
    it('returns { status: "ok" }', () => {
      expect(appController.health()).toEqual({ status: 'ok' });
    });

    it('reflects no dependency — liveness must never consult one', () => {
      // The whole point of the liveness/readiness split: a dependency-aware
      // liveness probe turns a Redis or Postgres blip into a restart storm.
      expect(appController.health()).toEqual({ status: 'ok' });
      expect(readiness.check).not.toHaveBeenCalled();
    });
  });

  describe('health/ready', () => {
    it('answers 200 with the report when ready', async () => {
      const res = makeRes();
      await expect(appController.ready(res)).resolves.toEqual(READY);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('answers 503 carrying per-dependency detail when not ready', async () => {
      const notReady: ReadinessReport = {
        ...READY,
        status: 'not_ready',
        reasons: ['Postgres (primary) is down: ECONNREFUSED'],
        dependencies: {
          'postgres-primary': { status: 'down', displayName: 'Postgres (primary)', critical: true, lastCheckAt: null, lastErrorSummary: 'ECONNREFUSED' },
        },
      };
      readiness.check.mockResolvedValue(notReady);
      const res = makeRes();

      const body = await appController.ready(res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(body.reasons).toHaveLength(1);
      expect(body.dependencies['postgres-primary'].status).toBe('down');
    });
  });
});
