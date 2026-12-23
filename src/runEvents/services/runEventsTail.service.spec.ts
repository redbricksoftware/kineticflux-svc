import type { Redis } from 'ioredis';
import { RUN_EVENTS_STREAM_KEY } from '../runEvents.constants.js';
import { isLaterStreamId, MAX_WAITING_EVENTS, RunEventsTailService, toRunEventFrame } from './runEventsTail.service.js';

const built = (id: string, runId: string): [string, string[]] => [id, ['event', JSON.stringify({ type: 'vertex-built', runId })]];

/** A stream whose blocking read answers when `add` is called, as Redis does. */
function fakeStream() {
  let answer: ((r: unknown) => void) | undefined;
  const redis = {
    xread: jest.fn((..._args: unknown[]) => new Promise((resolve) => (answer = resolve))),
    xrevrange: jest.fn().mockResolvedValue([built('5-0', 'old')]),
  };
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return {
    redis,
    tail: new RunEventsTailService(redis as unknown as Redis),
    flush,
    add: async (...entries: Array<[string, string[]]>) => {
      await flush();
      answer?.(entries.length ? [[RUN_EVENTS_STREAM_KEY, entries]] : null);
      await flush();
    },
  };
}

it('an event that is too large for the viewers is shortened here, too (runner-255-01)', () => {
  const event = JSON.stringify({ type: 'log', runId: 'r', level: 'info', message: 'x'.repeat(5_000_000), ts: 1 });
  const { frame, type } = toRunEventFrame(['1-0', ['event', event]], () => true)!;
  expect(type).toBe('log');
  expect(frame).toContain(`"shortened":{"originalBytes":${event.length}}`);
  expect(frame.length).toBeLessThan(1_000);
});

/** One reader of the stream for all browser streams of the process (svc-091-01). */
describe('RunEventsTailService', () => {
  it('reads once for all viewers, and gives each the events of its run', async () => {
    const { tail, redis, add } = fakeStream();
    const [a1, a2, b] = [tail.watch('a'), tail.watch('a'), tail.watch('b')];
    await add(built('6-0', 'a'), built('7-0', 'b'), ['8-0', ['event', 'not json']], ['9-0', ['other', 'x']], built('10-0', 'nobody'));

    const ids = async (v: typeof b) => ((await v.next(1)) as Array<{ id: string }>).map((e) => e.id);
    expect(await ids(a1)).toEqual(['6-0']);
    expect(await ids(a2)).toEqual(['6-0']);
    expect(await ids(b)).toEqual(['7-0']);
    expect(redis.xrevrange).toHaveBeenCalledTimes(1);
    expect(redis.xread.mock.calls.map((c) => c.at(-1))).toEqual(['5-0', '10-0']);
  });

  it('tells a viewer that joins later where the live events begin', async () => {
    const { tail, add } = fakeStream();
    const first = tail.watch('a');
    await expect(first.start).resolves.toBe('5-0');
    await add(built('6-0', 'a'));
    await expect(tail.watch('a').start).resolves.toBe('6-0');
  });

  it('stops when the last viewer has left, and begins at the end again for the next', async () => {
    const { tail, redis, add, flush } = fakeStream();
    const viewer = tail.watch('a');
    await add(built('6-0', 'a'));
    viewer.close();
    await add();
    await flush();
    expect(redis.xread).toHaveBeenCalledTimes(2);

    redis.xrevrange.mockResolvedValue([built('70-0', 'x')]);
    await expect(tail.watch('a').start).resolves.toBe('70-0');
  });

  it('drops the events of a viewer that does not keep up, and says so once', async () => {
    const { tail, add } = fakeStream();
    const slow = tail.watch('a');
    const other = tail.watch('a');
    await add(...Array.from({ length: MAX_WAITING_EVENTS }, (_, i) => built(`6-${i}`, 'a')));
    expect(await other.next(1)).toHaveLength(MAX_WAITING_EVENTS);
    await add(built('7-0', 'a'));

    expect(await slow.next(1)).toBe('fell-behind');
    expect(await other.next(1)).toHaveLength(1);
    await add(built('8-0', 'a'));
    expect(await slow.next(1)).toMatchObject([{ id: '8-0' }]);
  });

  it('compares stream ids as numbers', () => {
    expect(isLaterStreamId('10-0', '9-5')).toBe(true);
    expect(isLaterStreamId('9-10', '9-9')).toBe(true);
    expect(isLaterStreamId('9-9', '9-9')).toBe(false);
    expect(isLaterStreamId('0-1', '0')).toBe(true);
  });

  it('lets others go on between large events (svc-1016-07)', async () => {
    const { tail, add, flush } = fakeStream();
    const viewer = tail.watch('a');
    await viewer.start;
    const large = (id: string): [string, string[]] => [id, ['event', JSON.stringify({ type: 'log', runId: 'a', message: 'x '.repeat(50_000) })]];
    await add(large('6-0'), large('6-1'));
    await flush();
    expect((await viewer.next(0)).length).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    await flush();
    expect((await viewer.next(0)).length).toBe(1);
    tail.onModuleDestroy();
    viewer.close();
  });
});
