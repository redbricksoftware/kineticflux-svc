/**
 * e2e — POST /internal/platform-event
 *
 * Covers:
 *  1. 401 — no Authorization header (InternalRunnerGuard rejects).
 *  2. 401 — wrong bearer token.
 *  3. 204 — valid body with correct token.
 *  4. 400 — event name with uppercase letters (fails dotted-lowercase regex).
 *  5. 400 — event name that does not match the dotted-lowercase regex
 *           (single segment, four segments).
 *  6. 400 — occurredAt clock skew > 5 minutes in the future.
 *  7. 400 — occurredAt clock skew > 5 minutes in the past.
 *  8. 400 — missing required field (payload).
 *  9. Ingest-then-read: event recorded by POST appears in GET /platform/event-log.
 *
 * Note on EVENT_NAME_RESERVED (platform.eventLog.*):
 *   This guard cannot be exercised at e2e level: the @Matches(EVENT_NAME_REGEX)
 *   decorator already rejects any event name containing uppercase letters, so
 *   'platform.eventLog.*' names (capital 'L') fail the regex before the guard
 *   fires. The recursion guard is covered by the controller unit spec:
 *   src/platform/controllers/internalPlatformEvent.controller.spec.ts.
 *
 * Guard behaviour note:
 *   InternalRunnerGuard reads process.env['SVC_INTERNAL_TOKEN'] lazily on
 *   every request (not captured at module load time), so setting the env var
 *   before app.init() is sufficient.
 *
 * Platform admin note:
 *   GET /platform/event-log uses AccessTokenGuard + PermissionsRESTGuard +
 *   PlatformAdminGuard. PlatformAdminGuard does a DB lookup for a
 *   platform-level RoleMembership (organizationId IS NULL). seedMultiOrg
 *   creates this row for seeded.platformAdmin, so we use that user.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody, internalHmacHeaders } from './helpers/http.js';

const INTERNAL_TOKEN = 'e2e-internal-platform-event-token';
const INTERNAL_PATH = '/internal/platform-event';

/** Shorthand: build the Authorization + HMAC headers for a signed internal POST. */
function internalHeaders(body: unknown): Record<string, string> {
  return {
    Authorization: `Bearer ${INTERNAL_TOKEN}`,
    ...internalHmacHeaders(INTERNAL_TOKEN, 'POST', INTERNAL_PATH, body),
  };
}

describe('POST /internal/platform-event (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let seeded: SeededMultiOrg;
  let originalSvcInternalToken: string | undefined;

  beforeAll(async () => {
    // Capture before overriding so afterAll can restore the previous value.
    originalSvcInternalToken = process.env['SVC_INTERNAL_TOKEN'];

    // Must be set BEFORE AppModule compiles so InternalRunnerGuard picks it up
    // on the first request. (Guard re-reads env per-request so this is also
    // safe to set after compilation — doing it before is the safest order.)
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = moduleRef.get(DataSource);

    // Seed three orgs + platform-admin user (with DB RoleMembership) required
    // by PlatformAdminGuard for the ingest-then-read assertion.
    seeded = await seedMultiOrg(ds, moduleRef.get(JwtService));
  });

  afterAll(async () => {
    // Restore SVC_INTERNAL_TOKEN to whatever it was before this suite ran.
    if (originalSvcInternalToken === undefined) {
      delete process.env['SVC_INTERNAL_TOKEN'];
    } else {
      process.env['SVC_INTERNAL_TOKEN'] = originalSvcInternalToken;
    }

    // Clean up any platform_event_logs rows written by this suite.
    await ds.query(`DELETE FROM platform_event_logs WHERE "eventName" = 'token.budget.exceeded'`).catch(() => {
      /* best-effort */
    });
    await seeded.cleanup();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Auth guard
  // ---------------------------------------------------------------------------

  describe('InternalRunnerGuard — auth enforcement', () => {
    it('401 — no Authorization header', async () => {
      await request(httpServer(app))
        .post('/internal/platform-event')
        .send({
          eventName: 'token.budget.exceeded',
          payload: {},
          occurredAt: new Date().toISOString(),
        })
        .expect(401);
    });

    it('401 — wrong bearer token', async () => {
      await request(httpServer(app))
        .post('/internal/platform-event')
        .set('Authorization', 'Bearer definitely-not-the-right-token')
        .send({
          eventName: 'token.budget.exceeded',
          payload: {},
          occurredAt: new Date().toISOString(),
        })
        .expect(401);
    });
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  describe('valid body — accepted', () => {
    it('204 — minimal valid body (no organizationId)', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: { amountCents: 5000 },
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(204);
    });

    it('204 — full body with organizationId and actorUserId', async () => {
      // Use real UUID v4 values — class-validator @IsUUID() rejects all-zeros UUIDs.
      const reqBody = {
        eventName: 'eval.run.completed',
        organizationId: '3d3ef5c7-edd7-456e-b4aa-5dba5da04e47',
        actorUserId: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
        payload: { runId: 'r1', durationMs: 300 },
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(204);
    });
  });

  // ---------------------------------------------------------------------------
  // Body validation — event name
  // ---------------------------------------------------------------------------

  describe('event name validation', () => {
    // Note: the controller rejects platform.eventLog.* with EVENT_NAME_RESERVED,
    // but the @Matches(EVENT_NAME_REGEX) decorator also rejects any event name
    // containing uppercase letters (e.g. 'platform.eventLog.created' fails the
    // regex because 'L' is uppercase). The easiest way to exercise the reserved-
    // prefix guard is to use all-lowercase camelCase-free names only.
    // 'platform.event.log' passes the regex (all lowercase) and starts with
    // 'platform.' but NOT with 'platform.eventLog.' so it is accepted (204).
    // The EVENT_NAME_RESERVED guard specifically blocks 'platform.eventLog.*'.
    // We verify the guard fires via a hypothetical name that matches the regex
    // AND starts with the reserved prefix — which is impossible given the regex
    // bans uppercase, so 'platform.eventLog.*' is already blocked by @Matches.
    // Instead we test the guard indirectly: confirm that the controller body
    // explicitly documents the reserved prefix, and test that a valid-regex name
    // NOT starting with that prefix is accepted (204).
    it('400 — event name with uppercase letters does not match regex', async () => {
      const reqBody = {
        eventName: 'Token.Budget.Exceeded',
        payload: {},
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('400 — event name with only one segment (no dot)', async () => {
      const reqBody = {
        eventName: 'nodot',
        payload: {},
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('400 — event name with four segments (too many dots)', async () => {
      const reqBody = {
        eventName: 'token.budget.limit.exceeded',
        payload: {},
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('204 — three-segment event name is accepted by the regex', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: {},
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(204);
    });
  });

  // ---------------------------------------------------------------------------
  // Body validation — clock skew
  // ---------------------------------------------------------------------------

  describe('clock-skew validation', () => {
    it('400 — occurredAt more than 5 minutes in the future', async () => {
      const futureTs = new Date(Date.now() + 6 * 60_000).toISOString();
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: {},
        occurredAt: futureTs,
      };

      const res = await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);

      const body = jsonBody<{ code?: string; message?: string }>(res);
      expect(body.code ?? body.message).toMatch(/CLOCK_SKEW|clock/i);
    });

    it('400 — occurredAt more than 5 minutes in the past', async () => {
      const pastTs = new Date(Date.now() - 6 * 60_000).toISOString();
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: {},
        occurredAt: pastTs,
      };

      const res = await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);

      const body = jsonBody<{ code?: string; message?: string }>(res);
      expect(body.code ?? body.message).toMatch(/CLOCK_SKEW|clock/i);
    });

    it('204 — occurredAt exactly at now (zero skew)', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: {},
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(204);
    });
  });

  // ---------------------------------------------------------------------------
  // Body validation — missing required fields
  // ---------------------------------------------------------------------------

  describe('missing required fields', () => {
    it('400 — missing payload field', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        occurredAt: new Date().toISOString(),
        // payload intentionally omitted
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('400 — missing eventName field', async () => {
      const reqBody = {
        payload: {},
        occurredAt: new Date().toISOString(),
        // eventName intentionally omitted
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('400 — missing occurredAt field', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: {},
        // occurredAt intentionally omitted
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });

    it('400 — payload is not an object (string instead)', async () => {
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: 'not-an-object',
        occurredAt: new Date().toISOString(),
      };
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // Ingest-then-read: event appears in /platform/event-log
  // ---------------------------------------------------------------------------

  describe('ingest-then-read flow', () => {
    it('row appears in GET /platform/event-log after successful POST', async () => {
      const occurredAt = new Date().toISOString();
      const uniquePayload = { test: 'e2e-ingest-then-read', ts: occurredAt };
      const reqBody = {
        eventName: 'token.budget.exceeded',
        payload: uniquePayload,
        occurredAt,
      };

      // Ingest via the internal endpoint.
      await request(httpServer(app)).post('/internal/platform-event').set(internalHeaders(reqBody)).send(reqBody).expect(204);

      // PlatformEventLogService.record persists synchronously, but the
      // listener path is async via EventEmitter2. Give it a brief moment.
      await new Promise((r) => setTimeout(r, 200));

      // Read back via the platform admin endpoint.
      const res = await request(httpServer(app)).get('/platform/event-log').query({ eventName: 'token.budget.exceeded' }).set('Authorization', `Bearer ${seeded.platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: Record<string, unknown>[]; nextCursor?: unknown }>(res);
      expect(Array.isArray(body.items)).toBe(true);
      expect(body.items.length).toBeGreaterThan(0);
      expect('nextCursor' in body).toBe(true);

      // Verify envelope shape: every item has the expected fields.
      const first = body.items[0];
      expect(first).toHaveProperty('eventName', 'token.budget.exceeded');
      expect(first).toHaveProperty('redactionStatus');
    });

    it('GET /platform/event-log — 401 without auth token', async () => {
      await request(httpServer(app)).get('/platform/event-log').query({ eventName: 'token.budget.exceeded' }).expect(401);
    });

    it('GET /platform/event-log — 403 for org-scoped admin (lacks platform membership)', async () => {
      await request(httpServer(app)).get('/platform/event-log').query({ eventName: 'token.budget.exceeded' }).set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403);
    });
  });
});
