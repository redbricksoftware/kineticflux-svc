import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { S3ArtifactStore } from './s3-artifact-store.service.js';

/** The consumer of the run events waits for an upload, and with it every later event of every organization. (svc-1013-01) */
describe('S3ArtifactStore.upload against a server', () => {
  let server: Server;
  let answer: RequestListener;
  let store: S3ArtifactStore;
  let requests: number;
  const before = { ...process.env };

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests++;
      answer(req, res);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    Object.assign(process.env, { KF_S3_BUCKET: 'b', KF_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, KF_S3_ACCESS_KEY_ID: 'x', KF_S3_SECRET_ACCESS_KEY: 'x' });
    store = new S3ArtifactStore();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  beforeEach(() => (requests = 0));
  afterAll(() => {
    process.env = before;
    store.onModuleDestroy();
    server.closeAllConnections();
    server.close();
  });

  const upload = async (bytes: number, withinMs: number) => {
    const from = Date.now();
    const result = await store.upload({ organizationId: 'o', flowRunId: 'r', key: 'k', body: Buffer.alloc(bytes, 'x'), mimeType: 'text/plain', withinMs }).then(
      () => 'stored',
      (err: Error) => err.message,
    );
    return { result, took: Date.now() - from };
  };

  it.each([
    ['takes the request and never answers', 100],
    // The client first asks whether it may send so much.
    ['never takes a large body', 3 * 1024 * 1024],
  ])('ends in time when the server %s', async (_what, bytes) => {
    answer = () => undefined;
    server.on('checkContinue', answer);
    const { result, took } = await upload(bytes, 1_000);
    server.off('checkContinue', answer);
    expect(result).toBe('the upload did not end in time');
    expect(took).toBeLessThan(2_000);
  });

  it('ends in time when the answer begins and then trickles', async () => {
    answer = (req, res) => {
      req.resume();
      res.writeHead(200);
      const timer = setInterval(() => res.write(' '), 50);
      res.on('close', () => clearInterval(timer));
    };
    const { result, took } = await upload(100, 1_000);
    expect(result).toBe('the upload did not end in time');
    expect(took).toBeLessThan(2_000);
  });

  it('tries once more within the time when one request hangs', async () => {
    answer = (req, res) => {
      if (requests > 1) req.resume().on('end', () => res.end());
    };
    expect((await upload(100, 2_000)).result).toBe('stored');
    expect(requests).toBe(2);
  });
});
