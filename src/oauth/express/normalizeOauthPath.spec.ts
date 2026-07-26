import express from 'express';
import request from 'supertest';
import { normalizeOauthPath } from './normalizeOauthPath.js';

describe('normalizeOauthPath', () => {
  it.each([
    ['/token', '/token'],
    ['/token/', '/token'],
    ['/Token', '/token'],
    ['/TOKEN/', '/token'],
    ['/ToKeN', '/token'],
    ['/token///', '/token'],
    ['//token', '/token'],
    ['/register', '/register'],
    ['/REGISTER/', '/register'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeOauthPath(input)).toBe(expected);
  });

  it('leaves genuinely different paths distinct — it must not collapse unrelated routes onto an OAuth key', () => {
    expect(normalizeOauthPath('/api/token')).toBe('/api/token');
    expect(normalizeOauthPath('/tokens')).toBe('/tokens');
    expect(normalizeOauthPath('/healthz')).toBe('/healthz');
  });

  it('does NOT percent-decode — svc never routes encoded spellings, and decoding here would invent a guarantee Express does not share', () => {
    // `/%74oken` 404s in Express (asserted below), so treating it as `/token`
    // would be this function claiming a normalization the router does not do —
    // the classic parser-differential setup.
    expect(normalizeOauthPath('/%74oken')).toBe('/%74oken');
  });

  it('maps root to the empty string, which no OAuth route table entry matches', () => {
    expect(normalizeOauthPath('/')).toBe('');
  });

  /**
   * The contract this module exists to satisfy: normalization must cover every
   * spelling the PINNED Express actually routes. If an Express upgrade starts
   * routing a spelling normalizeOauthPath does not fold (or stops routing one it
   * does), this test is the tripwire — the throttle's coverage is only as good as
   * the router's behaviour it is modelled on.
   */
  describe('matches the pinned Express router behaviour', () => {
    // `/token/.` is deliberately included: the HTTP client resolves it to
    // `/token/` before it is sent, so the SERVER never observes the dot segment.
    // That is exactly why the assertion below normalizes the OBSERVED `req.path`
    // rather than the requested string — the middleware only ever sees what the
    // server received, and testing the requested spelling would assert against a
    // path that never reaches svc.
    const ROUTED = ['/token', '/token/', '/Token', '/TOKEN/', '/ToKeN', '/token/.'];
    const NOT_ROUTED = ['//token', '/token//', '/%74oken'];

    function makeApp(observed: string[]) {
      const app = express();
      app.use((req, _res, next) => {
        observed.push(req.path);
        next();
      });
      app.post('/token', (_req, res) => res.status(200).json({ ok: true }));
      return app;
    }

    it.each(ROUTED)('%s reaches the /token handler, and the path svc observes normalizes to /token', async (path) => {
      const observed: string[] = [];
      expect((await request(makeApp(observed)).post(path).send({})).status).toBe(200);
      expect(normalizeOauthPath(observed[0])).toBe('/token');
    });

    it.each(NOT_ROUTED)('%s does NOT reach the handler (404) — no bypass to cover', async (path) => {
      expect((await request(makeApp([])).post(path).send({})).status).toBe(404);
    });
  });
});
