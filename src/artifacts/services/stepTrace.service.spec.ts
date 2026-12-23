import { Readable, Writable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { omittedTraceLine, STEP_TRACE_MAX_LINE_CHARS } from '../artifact.constants.js';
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

  function build(body: () => Readable, limits: { firstByteMs?: number; idleMs?: number; leastMs?: number; longestMs?: number } = {}, bytes = 0, row: object = {}) {
    const query = { select: () => query, where: () => query, andWhere: () => query, getOne: () => Promise.resolve({ organizationId: ORG, flowRunId: RUN, expiresAt: null, ...row }) };
    const send = jest.fn((_command: unknown, _options: { abortSignal: AbortSignal }) => Promise.resolve({ Body: body(), ContentLength: bytes }));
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
      await build(() => Readable.from(pieces)).service.send(ORG, RUN, 'u', never(), () => to);
      expect(got()).toBe([JSON.stringify({ vertexId: 'v', ts: 1, block: { type: 'tool_use', toolInput: { password: '[REDACTED]' } } }), text('[REDACTED]'), text('grüße 🙈')].join('\n'));
    }
  });

  it('hides them in the last line too, which has no line break in stored files', async () => {
    const { to, text: got } = reader();
    await build(() => Readable.from([Buffer.from(text(`sk-ant-api03-${'A'.repeat(92)}`))])).service.send(ORG, RUN, 'u', never(), () => to);
    expect(got()).toBe(text('[REDACTED]'));
  });

  it('puts a line in the place of one that it cannot read, passes nothing of it on, and goes on', async () => {
    const broken = '{"block":{"password":"x"';
    for (const [file, wanted] of [
      [`${broken}\n${text('y')}\n${broken}`, [omittedTraceLine('unreadable'), text('y'), omittedTraceLine('unreadable')]],
      [broken, [omittedTraceLine('unreadable')]],
    ] as const) {
      const { to, text: got } = reader();
      await build(() => Readable.from([Buffer.from(file)])).service.send(ORG, RUN, 'u', never(), () => to);
      expect(got()).toBe(wanted.join('\n'));
    }
  });

  it('keeps no line in memory that is too long, and puts another in its place', async () => {
    const piece = Buffer.alloc(1024 * 1024, 'x');
    // More than a string can hold, so keeping it would fail.
    const long = Array.from({ length: 513 }, () => piece);
    const just = 'z'.repeat(STEP_TRACE_MAX_LINE_CHARS);
    const cut = omittedTraceLine('too long');
    for (const [file, wanted] of [
      [
        [Buffer.from(`${text('a')}\n`), ...long, Buffer.from(`"}\n${text('b')}\n`), ...long],
        [text('a'), cut, text('b'), cut],
      ],
      [[Buffer.from(`${just}\n${just}x\n`)], [just, cut, '']],
    ] as const) {
      const { to, text: got } = reader();
      await build(() => Readable.from(file)).service.send(ORG, RUN, 'u', never(), () => to);
      expect(got() === wanted.join('\n')).toBe(true);
    }
  });

  it('gives an empty file as an empty answer', async () => {
    const { to, text: got } = reader();
    await build(() => Readable.from([])).service.send(ORG, RUN, 'u', never(), () => to);
    expect([got(), to.writableFinished]).toEqual(['', true]);
  });

  it('asks for the key as svc writes it, for ids in capitals too', async () => {
    const { service, send } = build(() => Readable.from([]));
    await service.send(ORG.toUpperCase(), RUN.toUpperCase(), 'u', never(), () => reader().to);
    expect(send.mock.calls[0][0]).toMatchObject({ input: { Key: `step-traces/${ORG}/${RUN}/steps.jsonl` } });
  });

  it('asks for the object that the row names, if svc wrote it (svc-1014-01)', async () => {
    const checksum = 'a'.repeat(64);
    const own = `step-traces/${ORG}/${RUN}/${checksum}.jsonl`;
    for (const [bucketKey, wanted] of [
      [own, own],
      ['step-traces/of/another.jsonl', `step-traces/${ORG}/${RUN}/steps.jsonl`],
    ]) {
      const { service, send } = build(() => Readable.from([]), {}, 0, { checksum, destinationRef: { bucketKey } });
      await service.send(ORG, RUN, 'u', never(), () => reader().to);
      expect(send.mock.calls[0][0]).toMatchObject({ input: { Key: wanted } });
    }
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
    await build(() => store, { idleMs: 200 }).service.send(ORG, RUN, 'u', never(), () => to);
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
    await build(() => Readable.from(slow()), { firstByteMs: 150, idleMs: 150, longestMs: 600 }).service.send(ORG, RUN, 'u', never(), () => to);
    expect(Date.now() - from).toBeGreaterThan(550);
    expect(got().split('\n').length).toBeGreaterThan(5);
    expect(to.destroyed).toBe(true);
  });

  it('ends for a reader who takes less than the least speed, however evenly, and gives a large file more time', async () => {
    const slow = async function* () {
      for (let i = 0; ; i++) {
        await new Promise((r) => setTimeout(r, 30));
        yield Buffer.from(`${text(String(i))}\n`);
      }
    };
    for (const [bytes, least] of [
      [0, 200],
      [64 * 500, 500],
    ]) {
      const from = Date.now();
      await build(() => Readable.from(slow()), { leastMs: 200 }, bytes).service.send(ORG, RUN, 'u', never(), () => reader().to);
      const took = Date.now() - from;
      expect(took).toBeGreaterThan(least - 20);
      expect(took).toBeLessThan(least + 250);
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('too slowly'));
    }
  });

  it('gives a person one place for a run: the last to open it has it', async () => {
    let silent = false;
    const { service } = build(() => (silent ? new Readable({ read: () => undefined }) : Readable.from([Buffer.from(`${text('x')}\n`)])));
    const gone = new AbortController();
    const open = (organization: string, run: string, user: string) => {
      const to = stuck();
      return { to, ended: service.send(organization, run, user, gone.signal, () => to) };
    };
    const first = open(ORG, RUN, 'u');
    await new Promise((r) => setTimeout(r, 20));
    const others = [open(ORG, RUN, 'v'), open(ORG, RUN.replace('2', '3'), 'u')];
    // Two at the same moment, of which one stays.
    const again = [open(ORG.toUpperCase(), RUN.toUpperCase(), 'u'), open(ORG, RUN, 'u')];
    const ends = Promise.allSettled(again.map((o) => o.ended));
    await first.ended;
    expect(first.to.destroyed).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect((service as unknown as { reads: Map<string, number> }).reads.get(ORG)).toBe(3);
    expect(others.map((o) => o.to.destroyed)).toEqual([false, false]);

    // One who still waits for the first byte is told.
    silent = true;
    const waiting = open(ORG, RUN.replace('2', '4'), 'u').ended;
    await new Promise((r) => setTimeout(r, 20));
    silent = false;
    const last = open(ORG, RUN.replace('2', '4'), 'u');
    await expect(waiting).rejects.toMatchObject({ status: 429, response: { code: 'STEP_TRACE_BUSY' } });
    gone.abort();
    await Promise.all([...others, last].map((o) => o.ended));
    expect((await ends).map((e) => e.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((service as unknown as { open: Map<string, unknown> }).open.size).toBe(0);
  });

  it('is a 502 when the first byte does not come', async () => {
    const begin = jest.fn();
    const store = new Readable({ read: () => undefined });
    await expect(build(() => store, { firstByteMs: 50 }).service.send(ORG, RUN, 'u', never(), begin)).rejects.toMatchObject({ status: 502 });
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
        running.push(service.send(organization, RUN, `u${running.length}`, gone.signal, () => (begun(), stuck())).catch(refused));
      });
    };
    const busy = (status: number) => ({ status, response: { code: 'STEP_TRACE_BUSY', retryAfterSeconds: 30 } });
    for (let i = 0; i < READS_AT_ONCE.organization; i++) await hold(org(0));
    await expect(hold(org(0))).rejects.toMatchObject(busy(429));
    const capitals = '0000000a-1111-4111-8111-111111111111';
    for (let i = 0; i < READS_AT_ONCE.organization; i++) await hold(i % 2 ? capitals : capitals.toUpperCase());
    await expect(hold(capitals)).rejects.toMatchObject(busy(429));
    for (let i = 2 * READS_AT_ONCE.organization; i < READS_AT_ONCE.all; i++) await hold(org(i));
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
