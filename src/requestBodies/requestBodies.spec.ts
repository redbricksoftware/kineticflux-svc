import { once } from 'node:events';
import type { Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import { jest } from '@jest/globals';
import { HttpException, Logger, type ArgumentsHost } from '@nestjs/common';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { GlobalExceptionFilter } from '../exception.filter.js';
import { KNOWN_CALLER_BODY_LIMIT, OUTSIDER_BODY_LIMIT, TOKEN_SVC_BODY_LIMIT, WEBHOOK_BODY_LIMIT } from './bodyRoutes.js';
import type { Caller } from './callers.js';
import { OUTSIDER_BODIES_PER_MIN, requestBodies, type RequestBodyOptions } from './requestBodies.js';

const FORM = 'application/x-www-form-urlencoded';
const user: Caller = { kind: 'user', id: 'u1' };
const worker: Caller = { kind: 'machine', id: 'internal', isUnlimited: true };
const KNOWN: Record<string, Caller> = { 'Bearer user': user, 'Bearer user2': { ...user, id: 'u2' }, 'Bearer worker': worker };
const callerOf = (req: Request): Promise<Caller | null> => Promise.resolve(KNOWN[req.headers.authorization ?? ''] ?? null);

type Seen = { body?: unknown; rawBody?: Buffer };

function makeApp(options: RequestBodyOptions = {}, handler?: (req: Request, res: Response) => void): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(requestBodies({ callerOf, ...options }));
  app.use((req, res) => {
    if (handler) return handler(req, res);
    const { body, rawBody } = req as Seen;
    res.json({ body: Buffer.isBuffer(body) ? 'bytes' : (body ?? null), raw: rawBody ? rawBody.toString('utf8').slice(0, 100) : null });
  });
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    new GlobalExceptionFilter().catch(err, { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ArgumentsHost);
  });
  return app;
}

const jsonOf = (bytes: number): string => `["${'x'.repeat(bytes - 4)}"]`;
const post = (app: express.Express | Server, path: string, body: string | Buffer, headers: Record<string, string> = {}): request.Test =>
  request(app)
    .post(path)
    .set({ 'Content-Type': 'application/json', ...headers })
    .serialize((x: unknown) => x as string)
    .send(body);

describe('requestBodies', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  describe('what a handler gets', () => {
    const app = makeApp();
    const JSON_BODY = '{ "a":  1 }';

    it('parsed JSON, and no copy of the bytes where nothing is signed', async () => {
      expect((await post(app, '/flows', JSON_BODY).expect(200)).body).toEqual({ body: { a: 1 }, raw: null });
    });

    it.each(['/webhooks/f/t', '/webhooks/stripe', '/triggers/github/events/x', '/triggers/zendesk/events/x', '/triggers/slack/events', '/Webhooks/f/t/'])('only the bytes of a webhook, unparsed (%s)', async (path) => {
      expect((await post(app, path, JSON_BODY).expect(200)).body).toEqual({ body: 'bytes', raw: JSON_BODY });
    });

    it.each(['/internal/x', '/webhooks/token-svc/o/alert'])('both where the bytes are signed and the body is used (%s)', async (path) => {
      expect((await post(app, path, JSON_BODY).expect(200)).body).toEqual({ body: { a: 1 }, raw: JSON_BODY });
    });

    it('the form that GitHub sends, as it was sent, and no form elsewhere (svc-027-03)', async () => {
      const type = { 'Content-Type': FORM };
      expect((await post(app, '/triggers/github/events/x', 'payload=%7B%7D', type)).body).toEqual({ body: 'bytes', raw: 'payload=%7B%7D' });
      expect((await post(app, '/flows', 'a=1', type)).body).toEqual({ body: null, raw: null });
    });

    it.each(['/token', '/Token/', '/register', '/revoke', '/authorize'])('the fields of an OAuth form (%s)', async (path) => {
      expect((await post(app, path, 'a=1&b=x%20y', { 'Content-Type': FORM })).body).toEqual({ body: { a: '1', b: 'x y' }, raw: null });
    });

    it('compressed bodies and other charsets', async () => {
      expect((await post(app, '/flows', gzipSync('{"a":1}'), { 'Content-Encoding': 'gzip' })).body).toMatchObject({ body: { a: 1 } });
      expect((await post(app, '/flows', Buffer.from('{"a":"\u00e4"}', 'utf16le'), { 'Content-Type': 'application/json; charset=utf-16le' })).body).toMatchObject({ body: { a: '\u00e4' } });
    });

    it('an empty body, and none', async () => {
      expect((await request(app).post('/flows').set('Content-Type', 'application/json').expect(200)).body).toEqual({ body: {}, raw: null });
      expect((await request(app).get('/flows').expect(200)).body).toEqual({ body: null, raw: null });
    });

    it('nothing of JSON that is broken', async () => {
      expect((await post(app, '/flows', '{"a":').expect(400)).body).toMatchObject({ statusCode: 400 });
    });
  });

  describe('sizes', () => {
    let app: Server;
    beforeAll(async () => {
      app = makeApp().listen(0, '127.0.0.1');
      await once(app, 'listening');
    });
    afterAll(() => new Promise((r) => app.close(r)));
    const status = async (path: string, bytes: number, authorization?: string) => (await post(app, path, jsonOf(bytes), authorization ? { Authorization: authorization } : {})).status;

    it('a few KB from somebody unknown, 1 MB from a known caller, 2 MB for a webhook', async () => {
      expect([await status('/auth/login', OUTSIDER_BODY_LIMIT), await status('/auth/login', OUTSIDER_BODY_LIMIT + 1)]).toEqual([200, 413]);
      expect([await status('/flows', KNOWN_CALLER_BODY_LIMIT, 'Bearer user'), await status('/flows', KNOWN_CALLER_BODY_LIMIT + 1, 'Bearer user')]).toEqual([200, 413]);
      expect([await status('/webhooks/f/t', WEBHOOK_BODY_LIMIT), await status('/webhooks/f/t', WEBHOOK_BODY_LIMIT + 1)]).toEqual([200, 413]);
      expect([await status('/webhooks/token-svc/o/billing', TOKEN_SVC_BODY_LIMIT), await status('/webhooks/token-svc/o/billing', TOKEN_SVC_BODY_LIMIT + 1)]).toEqual([200, 413]);
    });

    it('few values from somebody unknown, many from a user, and as many as fit from a runner', async () => {
      const list = (bytes: number): string => `[${'{},'.repeat(bytes / 3 - 2)}{}]`;
      const refused = await post(app, '/auth/login', list(12_000)).expect(413);
      expect((refused.body as { message: string }).message).toBe('Request body has too many values.');
      await post(app, '/auth/login', gzipSync(list(12_000)), { 'Content-Encoding': 'gzip' }).expect(413);
      await post(app, '/webhooks/token-svc/o/alert', list(240_000)).expect(413);
      const known = { Authorization: 'Bearer user' };
      await post(app, '/flows', list(900_000), known).expect(413);
      await post(app, '/flows', list(140_000), known).expect(200);
      await post(app, '/flows', `[${'1,'.repeat(450_000)}1]`, known).expect(200);
      await post(app, '/internal/runs/x/terminal', list(900_000), { Authorization: 'Bearer worker' }).expect(200);
      const bill = { breakdownByModel: Array.from({ length: 1000 }, () => ({ llm: 'anthropic', model: 'claude-opus-5-6', inputTokens: '123456789', outputTokens: '123456789', cacheWriteTokens: '0', cacheReadTokens: '123456', costCents: '1234.5678' })) };
      await post(app, '/webhooks/token-svc/o/billing', JSON.stringify(bill)).expect(200);
    });

    it('counts the values of UTF-16 as well, and takes no other charset than that and UTF-8', async () => {
      const send = (charset: string, body: Buffer) => post(app, '/flows', body, { Authorization: 'Bearer user', 'Content-Type': `application/json; charset=${charset}` });
      const lists = '[],'.repeat(100_000);
      await send('utf-16le', Buffer.from(`["\u2261",${lists}0]`, 'utf16le')).expect(413);
      await send('utf-16be', Buffer.from(`["\u2261",${lists}0]`, 'utf16le').swap16()).expect(413);
      await send('utf-7', Buffer.from('["+ACI-"]')).expect(415);
      await send('utf-16be', Buffer.from('["\u2261"]', 'utf16le').swap16()).expect(200);
      await send('UTF-8', Buffer.from('["\u2261"]')).expect(200);
    });

    it('leaves the answer to the guard when the token is not valid any more', async () => {
      const seen = await post(app, '/flows', jsonOf(100_000), { Authorization: 'Bearer expired' }).expect(200);
      expect(seen.body).toEqual({ body: null, raw: null });
    });

    it('counts what comes out of a compressed body, not what goes in', async () => {
      const bomb = gzipSync(jsonOf(5_000_000));
      expect(bomb.length).toBeLessThan(OUTSIDER_BODY_LIMIT);
      await post(app, '/auth/login', bomb, { 'Content-Encoding': 'gzip' }).expect(413);
      await post(app, '/webhooks/f/t', bomb, { 'Content-Encoding': 'gzip' }).expect(413);
    });

    it('tells the limit in the form of the other errors', async () => {
      const { body } = (await post(app, '/auth/login', jsonOf(20_000)).expect(413)) as { body: unknown };
      expect(body).toMatchObject({ statusCode: 413, message: 'Request body is too large. The limit is 16 KB.' });
    });
  });

  describe('on the wire', () => {
    let server: Server;
    let sockets: Socket[];
    let read: number;

    const listen = async (options: RequestBodyOptions, handler?: (req: Request, res: Response) => void) => {
      const app = makeApp(options, (req, res) => {
        read++;
        if (handler) handler(req, res);
        else res.json({ ok: true });
      });
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
    };
    /** Sends the head and a part of the body. */
    const open = (path: string, length: number | null, part: string, from = '10.0.0.1', authorization?: string) => {
      const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
      sockets.push(socket);
      const state = { socket, answer: '', closed: false };
      socket.on('data', (d) => (state.answer += d.toString()));
      socket.on('close', () => (state.closed = true)).on('error', () => {});
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nX-Forwarded-For: ${from}\r\n${authorization ? `Authorization: ${authorization}\r\n` : ''}${length === null ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`}\r\n\r\n${part}`,
      );
      return state;
    };
    const until = async (ok: () => boolean, ms = 8_000) => {
      for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error('did not happen');
    };

    beforeEach(() => {
      sockets = [];
      read = 0;
    });
    afterEach(async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });

    it('answers 413 to a declared size without waiting for the body', async () => {
      await listen({});
      const big = open('/auth/login', 1_000_000, '{');
      await until(() => big.answer.includes('413'));
      expect(read).toBe(0);
    });

    it('answers 413 as soon as a body of no declared size is too large, and does not wait for its end', async () => {
      await listen({});
      const body = 'x'.repeat(OUTSIDER_BODY_LIMIT + 1);
      const endless = open('/auth/login', null, `${body.length.toString(16)}\r\n${body}\r\n`);
      await until(() => endless.answer.includes('413'));
      expect(read).toBe(0);
    });

    it('takes only a few refused bodies at a time, and lets the others and small ones not wait for them', async () => {
      await listen({});
      const refused = Array.from({ length: 60 }, (_, i) => open('/auth/login', 1_000_000, 'x'.repeat(200_000), `10.1.0.${i}`));
      await until(() => refused.filter((r) => r.answer.includes('413')).length >= 32);
      await new Promise((r) => setTimeout(r, 300));
      expect(refused.filter((r) => r.answer !== '')).toHaveLength(32);
      await post(server, '/anything', 'text', { 'Content-Type': 'text/plain' }).expect(200);
      await post(server, '/auth/login', '{"a":1}').expect(200);
      await until(() => refused.every((r) => r.answer.includes('413') && r.closed), 15_000);
    }, 30_000);

    it('closes the connections of an address at once when many of its refused bodies wait already', async () => {
      await listen({});
      const refused = Array.from({ length: 50 }, () => open('/auth/login', 1_000_000, 'x'.repeat(200_000)));
      await until(() => refused.filter((r) => r.closed).length >= 18, 3_000);
      expect(refused.filter((r) => r.closed)).toHaveLength(18);
      const other = open('/auth/login', 1_000_000, '{', '10.0.0.2');
      await until(() => other.answer.includes('413'));
      expect(other.closed).toBe(false);
    }, 15_000);

    it('waits for the answer of a guard before it closes the connection of a body that nobody read', async () => {
      await listen({}, (_req, res) => void setTimeout(() => res.status(401).end(), 300));
      const expired = open('/flows', 100_000, '{', '10.0.0.1', 'Bearer expired');
      await until(() => expired.answer.includes('401'));
      const { socket } = open('/flows', 100_000, '{', '10.0.0.1', 'Bearer expired\r\nConnection: close');
      let answer = '';
      socket.on('data', (d) => (answer += d.toString()));
      await once(socket, 'close');
      expect(answer).toContain('401');
    }, 20_000);

    it('answers 408 to a body that does not arrive, and closes the connection', async () => {
      await listen({ arrivesWithinMs: 100 });
      const slow = open('/auth/login', 100, '{');
      await until(() => slow.answer.includes('408'));
      await until(() => slow.closed);
    }, 15_000);

    it('gives a known sender more time for a large body', async () => {
      await listen({ arrivesWithinMs: 100 });
      const body = jsonOf(32 * 1024);
      const slow = open('/flows', body.length, body.slice(0, 1000), '10.0.0.1', 'Bearer user');
      await new Promise((r) => setTimeout(r, 500));
      slow.socket.write(body.slice(1000));
      await until(() => slow.answer.includes('200 OK'));
    });

    it('keeps serving everybody while slow webhook bodies of many addresses hold all the room', async () => {
      await listen({ budgetMb: 16 });
      const most = `["${'x'.repeat(WEBHOOK_BODY_LIMIT - 100)}`;
      const flood = Array.from({ length: 40 }, (_, i) => open('/webhooks/f/t', WEBHOOK_BODY_LIMIT, most, `10.0.1.${i}`));
      await new Promise((r) => setTimeout(r, 500));
      const took = async (path: string, bytes: number, headers: Record<string, string>) => {
        const from = Date.now();
        await post(server, path, jsonOf(bytes), headers).expect(200);
        return Date.now() - from;
      };
      expect(await took('/auth/login', 200, {})).toBeLessThan(1_000);
      expect(await took('/flows', 900_000, { Authorization: 'Bearer user' })).toBeLessThan(1_000);
      expect(await took('/internal/x', 900_000, { Authorization: 'Bearer worker' })).toBeLessThan(1_000);
      // Those with the most give way to an ordinary webhook.
      expect(await took('/webhooks/f/t', 20_000, { 'X-Forwarded-For': '10.9.9.9' })).toBeLessThan(1_000);
      await until(() => flood.some((f) => f.answer.includes('503')), 2_000);
    }, 20_000);

    it('lets a slow webhook give way to another of the same address', async () => {
      await listen({ budgetMb: 16 });
      const slow = open('/webhooks/f/t', WEBHOOK_BODY_LIMIT, '[');
      const from = Date.now();
      await post(server, '/webhooks/f/t', jsonOf(WEBHOOK_BODY_LIMIT), { 'X-Forwarded-For': '10.0.0.1' }).expect(200);
      expect(Date.now() - from).toBeLessThan(4_000);
      await until(() => slow.answer.includes('503'));
    }, 15_000);

    it('keeps the room of users, agents and runners apart', async () => {
      const agents = (req: Request) => (/^agent/.test(req.headers.authorization ?? '') ? Promise.resolve<Caller>({ kind: 'machine', id: req.headers.authorization! }) : callerOf(req));
      const held: Response[] = [];
      await listen({ budgetMb: 16, callerOf: agents }, (req, res) => void (/^agent/.test(req.headers.authorization!) ? held.push(res) : res.json({})));
      const body = jsonOf(KNOWN_CALLER_BODY_LIMIT);
      for (let i = 0; i < 3; i++) open('/agent/runs', body.length, body, '10.0.0.1', `agent ${i}`);
      await until(() => held.length === 2);
      const others = ['Bearer user', 'Bearer user2', 'Bearer worker', 'Bearer worker'].map((Authorization) => post(server, '/x', body, { Authorization }).then((res) => res.status));
      expect(await Promise.all(others)).toEqual([200, 200, 200, 200]);
      expect(held).toHaveLength(2);
    });

    it('gives webhooks that are parsed before their signature is checked a small part of the room, apart from logins', async () => {
      await listen({ budgetMb: 16 });
      const path = '/webhooks/token-svc/o/alert';
      for (let i = 0; i < 2; i++) open(path, TOKEN_SVC_BODY_LIMIT, '[');
      await new Promise((r) => setTimeout(r, 100));
      const third = open(path, 9, '{"a": 12}');
      await new Promise((r) => setTimeout(r, 700));
      expect(third.answer).toBe('');
      const same = { 'X-Forwarded-For': '10.0.0.1' };
      expect((await post(server, '/webhooks/f/t', jsonOf(300_000), same)).status).toBe(200);
      expect((await post(server, '/auth/login', '{"a":1}', same)).status).toBe(200);
      await until(() => third.answer.includes('200 OK'));
    }, 15_000);

    it('does not read ahead while a body waits for room', async () => {
      let answer: Response | undefined;
      await listen({ budgetMb: 16 }, (_req, res) => {
        if (answer) res.json({});
        else answer = res;
      });
      const body = jsonOf(1_000_000);
      const headers = { Authorization: 'Bearer user' };
      const first = open('/flows', body.length, body, '10.0.0.1', 'Bearer user');
      await until(() => read === 1);
      const second = post(server, '/flows', body, headers);
      const done = second.then((r) => r.status);
      const other = await post(server, '/flows', body, { Authorization: 'Bearer user2' });
      expect([other.status, read]).toEqual([200, 2]);
      answer!.json({});
      expect(await done).toBe(200);
      await until(() => first.answer.includes('200 OK'));
    });

    describe('when users have all of their room', () => {
      const answers: Response[] = [];
      let connections: Socket[];
      beforeEach(async () => {
        answers.length = 0;
        connections = [];
        const users = (req: Request) => Promise.resolve<Caller>({ kind: 'user', id: req.headers.authorization! });
        await listen({ budgetMb: 16, callerOf: users }, (req, res) => void (req.headers.authorization === 'late' ? res.json({}) : answers.push(res)));
        server.on('connection', (socket: Socket) => connections.push(socket));
        // Room for some KB is left.
        const body = jsonOf(KNOWN_CALLER_BODY_LIMIT - 4096);
        for (let i = 0; i < 4; i++) open('/flows', body.length, body, '10.0.0.1', `user ${i}`);
        await until(() => answers.length === 4);
      });

      it('lets a compressed body wait for room for what comes out of it', async () => {
        let status = 0;
        const small = gzipSync(jsonOf(900_000));
        const late = post(server, '/flows', small, { Authorization: 'late', 'Content-Encoding': 'gzip' }).then((res) => (status = res.status));
        await new Promise((r) => setTimeout(r, 500));
        expect([small.length < 10_000, status]).toEqual([true, 0]);
        for (const res of answers) res.json({});
        expect(await late).toBe(200);
      });

      it('leaves a body on the network that waits', async () => {
        const body = jsonOf(KNOWN_CALLER_BODY_LIMIT);
        const late = open('/flows', body.length, body, '10.0.0.1', 'late');
        await new Promise((r) => setTimeout(r, 500));
        expect(connections[4].bytesRead).toBeLessThan(300_000);
        for (const res of answers) res.json({});
        await until(() => late.answer.includes('200 OK'));
      });
    });

    it('gives the room back although the handler goes on for long', async () => {
      const waiting: Response[] = [];
      await listen({ budgetMb: 16, arrivesWithinMs: 100, usedWithinMs: 100 }, (_req, res) => void waiting.push(res));
      const send = () => open('/webhooks/f/t', WEBHOOK_BODY_LIMIT, jsonOf(WEBHOOK_BODY_LIMIT));
      send();
      await until(() => waiting.length === 1);
      send();
      await until(() => waiting.length === 2, 2_000);
    });

    it('gives the room back when the sender leaves before it is known who it is', async () => {
      const slowly = async (req: Request) => (await new Promise((r) => setTimeout(r, 200)), callerOf(req));
      await listen({ budgetMb: 16, callerOf: slowly });
      const gone = open('/flows', KNOWN_CALLER_BODY_LIMIT, '["', '10.0.0.1', 'Bearer user');
      await new Promise((r) => setTimeout(r, 100));
      gone.socket.destroy();
      await new Promise((r) => setTimeout(r, 200));
      const from = Date.now();
      await post(server, '/flows', jsonOf(1_000_000), { Authorization: 'Bearer user' }).expect(200);
      expect(Date.now() - from).toBeLessThan(1_000);
    });

    it('gives the room back when the sender leaves', async () => {
      await listen({ budgetMb: 16 });
      for (let round = 0; round < 3; round++) {
        const gone = open('/flows', KNOWN_CALLER_BODY_LIMIT, '["', '10.0.0.1', 'Bearer user');
        await new Promise((r) => setTimeout(r, 50));
        gone.socket.destroy();
      }
      const from = Date.now();
      await post(server, '/flows', jsonOf(1_000_000), { Authorization: 'Bearer user' }).expect(200);
      expect(Date.now() - from).toBeLessThan(1_000);
    });
  });

  describe('counting', () => {
    it('counts the bodies of an address without a token, and not those of known callers', async () => {
      const app = makeApp();
      const from = (address: string, authorization = '') => post(app, '/auth/login', '{}', { 'X-Forwarded-For': address, Authorization: authorization });
      for (let i = 0; i < OUTSIDER_BODIES_PER_MIN; i++) await from('10.0.0.1').expect(200);
      const refused = await from('10.0.0.1').expect(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      await from('10.0.0.2').expect(200);
      await from('10.0.0.1', 'Bearer user').expect(200);
    }, 30_000);

    it('asks for the limit of webhooks before it reads one', async () => {
      const countWebhook = jest.fn<(req: Request) => Promise<void>>().mockRejectedValue(new HttpException({ error: 'too_many_requests', retryAfterSeconds: 60 }, 429));
      const app = makeApp({ countWebhook });
      const { headers } = await post(app, '/webhooks/f/t', '{}').expect(429);
      expect(headers['retry-after']).toBe('60');
      await post(app, '/auth/login', '{}').expect(200);
      await post(app, '/webhooks/stripe', '{}').expect(200);
      expect(countWebhook).toHaveBeenCalledTimes(1);
    });
  });
});
