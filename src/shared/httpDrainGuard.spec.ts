/** Real sockets through a real Nest app: what is under test is how long `app.close()` takes. */
import { get, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, Post, Res, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { HttpDrainGuard, HTTP_DRAIN_MS } from './httpDrainGuard.js';
import { ShutdownCoordinator } from './shutdownCoordinator.js';

let finishPost: () => void;

@Controller()
class StreamsController {
  @Get('live')
  live(@Res() res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('event: hello\n\n');
  }

  @Post('turn')
  turn(@Res() res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('event: start\n\n');
    finishPost = () => res.end('event: done\n\n');
  }
}

/** Resolves on the first byte, so the request is known to be in flight. */
function open(app: INestApplication, method: 'GET' | 'POST', path: string): Promise<{ body: Promise<string> }> {
  const { port } = (app.getHttpServer() as { address(): AddressInfo }).address();
  return new Promise((resolve, reject) => {
    const onResponse = (res: IncomingMessage): void => {
      let text = '';
      const body = new Promise<string>((done) => {
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString();
          resolve({ body });
        });
        res.on('error', () => undefined);
        res.on('close', () => done(text));
      });
    };
    const opts = { port, path, host: '127.0.0.1' };
    if (method === 'GET') get(opts, onResponse).on('error', reject);
    else
      request({ ...opts, method }, onResponse)
        .on('error', reject)
        .end();
  });
}

describe('HttpDrainGuard', () => {
  let app: INestApplication;
  let coordinator: ShutdownCoordinator;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [StreamsController], providers: [HttpDrainGuard, ShutdownCoordinator] }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    coordinator = app.get(ShutdownCoordinator);
  });

  it('an open live stream does not hold app.close() open', async () => {
    const stream = await open(app, 'GET', '/live');
    const startedAt = Date.now();
    await app.close();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(await stream.body).toBe('event: hello\n\n');
  });

  it('a live stream stays up until the consumers feeding it have drained', async () => {
    let drained: () => void = () => undefined;
    coordinator.register({ label: 'c', phase: 'consumer', close: () => new Promise<void>((resolve) => (drained = resolve)), force: () => undefined });
    const stream = await open(app, 'GET', '/live');
    let ended = false;
    void stream.body.then(() => (ended = true));

    const closing = app.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ended).toBe(false);

    drained();
    await closing;
    await stream.body;
  });

  it('a POST that streams its answer is left to finish', async () => {
    const turn = await open(app, 'POST', '/turn');
    const closing = app.close();
    await new Promise((resolve) => setTimeout(resolve, 600));
    finishPost();
    await closing;
    expect(await turn.body).toBe('event: start\n\nevent: done\n\n');
  });

  it(
    'a request that never finishes is dropped at the deadline',
    async () => {
      const turn = await open(app, 'POST', '/turn');
      const startedAt = Date.now();
      await app.close();
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(HTTP_DRAIN_MS - 100);
      expect(elapsedMs).toBeLessThan(HTTP_DRAIN_MS + 2_000);
      expect(await turn.body).toBe('event: start\n\n');
    },
    HTTP_DRAIN_MS + 10_000,
  );
});
