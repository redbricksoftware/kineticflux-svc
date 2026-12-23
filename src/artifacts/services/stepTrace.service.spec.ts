import { Readable, Writable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { READS_AT_ONCE, StepTraceService } from './stepTrace.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const RUN = '22222222-2222-4222-8222-222222222222';
const org = (n: number) => ORG.replace(/^1{8}/, String(n).padStart(8, '0'));

/** What a client in capitals, a slow one or a hanging store makes of it. The way through HTTP is in test/step-trace.e2e-spec.ts. */
describe('StepTraceService (web-928-06)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  function build(body: () => Readable, limits: { firstByteMs?: number; idleMs?: number; longestMs?: number } = {}) {
    const query = { select: () => query, where: () => query, andWhere: () => query, getOne: () => Promise.resolve({ organizationId: ORG, flowRunId: RUN, expiresAt: null }) };
    const send = jest.fn((_command: unknown, _options: { abortSignal: AbortSignal }) => Promise.resolve({ Body: body() }));
    const repo = { createQueryBuilder: () => query } as never;
    const service = new StepTraceService(repo, repo, { bucketForReaders: () => ({ s3: { send }, bucket: 'b' }) } as never);
    Object.assign(service, limits);
    return { service, send };
  }
  const reader = () => {
    let text = '';
    const to = new Writable({ write: (chunk: Buffer, _e, done) => ((text += chunk.toString()), done()) });
    return { to, text: () => text };
  };
  /** Takes the first piece and then nothing. */
  const stuck = () => new Writable({ highWaterMark: 1, write: () => undefined });
  const never = () => new AbortController().signal;
  const text = (text: string) => JSON.stringify({ vertexId: 'v', ts: 1, block: { type: 'text', text } });

  it('hides the credentials in files that were stored with them, wherever the pieces are cut', async () => {
    const lines = [JSON.stringify({ vertexId: 'v', ts: 1, block: { type: 'tool_use', toolInput: { password: 'by-name' } } }), text(`sk-ant-api03-${'A'.repeat(92)}`), text('grüße 🙈')];
    const file = Buffer.from(lines.join('\n'));
    for (const size of [1, 7, 100, file.length]) {
      const { to, text: got } = reader();
      const pieces = Array.from({ length: Math.ceil(file.length / size) }, (_, i) => file.subarray(i * size, (i + 1) * size));
      await build(() => Readable.from(pieces)).service.send(ORG, RUN, never(), () => to);
      expect(got()).toBe([JSON.stringify({ vertexId: 'v', ts: 1, block: { type: 'tool_use', toolInput: { password: '[REDACTED]' } } }), text('[REDACTED]'), text('grüße 🙈')].join('\n'));
    }
  });

  it('breaks off, and passes nothing on, at a line that it cannot read', async () => {
    const { to, text: got } = reader();
    await build(() => Readable.from([Buffer.from('{"block":{"password":"x"\n')])).service.send(ORG, RUN, never(), () => to);
    expect([got(), to.destroyed]).toEqual(['', true]);
  });

  it('gives an empty file as an empty answer', async () => {
    const { to, text: got } = reader();
    await build(() => Readable.from([])).service.send(ORG, RUN, never(), () => to);
    expect([got(), to.writableFinished]).toEqual(['', true]);
  });

  it('asks for the key as svc writes it, for ids in capitals too', async () => {
    const { service, send } = build(() => Readable.from([]));
    await service.send(ORG.toUpperCase(), RUN.toUpperCase(), never(), () => reader().to);
    expect(send.mock.calls[0][0]).toMatchObject({ input: { Key: `step-traces/${ORG}/${RUN}/steps.jsonl` } });
  });

  it('reads no further than the reader takes, and ends when nothing moves', async () => {
    let read = 0;
    const store = new Readable({
      read() {
        read++;
        this.push(Buffer.from(`${text('x'.repeat(60_000))}\n`));
      },
    });
    const to = stuck();
    await build(() => store, { idleMs: 200 }).service.send(ORG, RUN, never(), () => to);
    expect(read).toBeLessThan(10);
    expect([store.destroyed, to.destroyed]).toEqual([true, true]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/broke off.*nothing moved for 200 ms/));
  });

  it('does not end for a reader or a store that is slow but goes on, before the longest time', async () => {
    const slow = async function* () {
      for (let i = 0; ; i++) {
        await new Promise((r) => setTimeout(r, 60));
        yield Buffer.from(`${text(String(i))}\n`);
      }
    };
    const { to, text: got } = reader();
    const from = Date.now();
    await build(() => Readable.from(slow()), { firstByteMs: 150, idleMs: 150, longestMs: 600 }).service.send(ORG, RUN, never(), () => to);
    expect(Date.now() - from).toBeGreaterThan(550);
    expect(got().split('\n').length).toBeGreaterThan(5);
    expect(to.destroyed).toBe(true);
  });

  it('is a 502 when the first byte does not come', async () => {
    const begin = jest.fn();
    const store = new Readable({ read: () => undefined });
    await expect(build(() => store, { firstByteMs: 50 }).service.send(ORG, RUN, never(), begin)).rejects.toMatchObject({ status: 502 });
    expect(begin).not.toHaveBeenCalled();
    expect(store.destroyed).toBe(true);
  });

  it('sends only so many at once for an organization, and in all, and tells when to come back', async () => {
    const { service } = build(() => Readable.from([Buffer.from(`${text('x')}\n`)]));
    const left: AbortController[] = [];
    const running: Array<Promise<void>> = [];
    const hold = async (organization: string) => {
      const gone = new AbortController();
      left.push(gone);
      await new Promise<void>((begun, refused) => {
        running.push(service.send(organization, RUN, gone.signal, () => (begun(), stuck())).catch(refused));
      });
    };
    const busy = (status: number) => ({ status, response: { code: 'STEP_TRACE_BUSY', retryAfterSeconds: 30 } });
    for (let i = 0; i < READS_AT_ONCE.organization; i++) await hold(org(0));
    await expect(hold(org(0))).rejects.toMatchObject(busy(429));
    for (let i = READS_AT_ONCE.organization; i < READS_AT_ONCE.all; i++) await hold(org(i));
    await expect(hold(org(99))).rejects.toMatchObject(busy(503));
    // Each that ends, however it ends, makes room.
    left[0].abort();
    await running[0];
    await hold(org(0));
    left.forEach((l) => l.abort());
    await Promise.allSettled(running);
    expect((service as unknown as { reads: Map<string, number> }).reads.size).toBe(0);
  });
});
