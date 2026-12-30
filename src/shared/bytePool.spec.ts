import { jest } from '@jest/globals';
import { BytePool, NoRoomError, GIVE_WAY_AFTER_MS, WAIT_FOR_ROOM_MS, type ByteRoom } from './bytePool.js';

const nothing = (): void => {};

describe('BytePool', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** Follows something without waiting for it. */
  const follow = <T>(work: Promise<T> | T) => {
    const state: { done?: true; value?: T; error?: Error } = {};
    void Promise.resolve(work).then(
      (value) => Object.assign(state, { done: true, value }),
      (error: Error) => Object.assign(state, { error }),
    );
    return state;
  };
  const settle = () => jest.advanceTimersByTimeAsync(0);
  /** A body of which so much is in memory. */
  const body = async (pool: BytePool, holder: string, bytes: number, takeAway = nothing): Promise<ByteRoom> => {
    const room = await pool.take(holder, bytes, takeAway);
    await room.grow(bytes);
    return room;
  };

  it('counts what has arrived, not what is announced', async () => {
    const pool = new BytePool({ bytes: 100 });
    for (let i = 0; i < 50; i++) await pool.take(`slow ${i}`, 100, nothing);
    expect(pool.bytesInUse).toBe(0);
    await body(pool, 'a', 100);
    expect(pool.bytesInUse).toBe(100);
  });

  it('never keeps more than it has, and goes on when room is given back', async () => {
    const pool = new BytePool({ bytes: 100 });
    const first = await body(pool, 'a', 60);
    first.arrived(60);
    const second = follow(body(pool, 'b', 60));
    await settle();
    expect([second.done, pool.bytesInUse]).toEqual([undefined, 60]);
    first.release();
    first.release();
    await settle();
    expect([second.done, pool.bytesInUse]).toEqual([true, 60]);
  });

  it('refuses who finds no room for too long', async () => {
    const pool = new BytePool({ bytes: 100 });
    (await body(pool, 'a', 100)).arrived(100);
    const late = follow(body(pool, 'b', 1));
    await jest.advanceTimersByTimeAsync(WAIT_FOR_ROOM_MS);
    expect(late.error).toBeInstanceOf(NoRoomError);
  });

  it('lets somebody with little wait although many with more wait already', async () => {
    const pool = new BytePool({ bytes: 100 });
    const first = await body(pool, 'a', 100);
    first.arrived(100);
    const many = Array.from({ length: 200 }, (_, i) => follow(body(pool, `large ${i}`, 50)));
    await settle();
    const small = follow(body(pool, 'small', 1));
    const large = follow(body(pool, 'large too', 50));
    await settle();
    expect([small.error, many.filter((m) => m.error).length]).toEqual([undefined, 1]);
    expect(large.error).toBeInstanceOf(NoRoomError);
    first.release();
    await settle();
    expect(small.done).toBe(true);
  });

  it('works off the bodies of one holder in their order, within its share', async () => {
    const pool = new BytePool({ bytes: 100, bytesPerHolder: 30 });
    const begun: number[] = [];
    const rooms: ByteRoom[] = [];
    for (let i = 0; i < 9; i++) void pool.take('burst', 10, nothing).then((room) => (begun.push(i), rooms.push(room)));
    await settle();
    expect(begun).toEqual([0, 1, 2]);
    await body(pool, 'other', 30);
    for (let i = 0; i < 9; i++) {
      rooms[i].release();
      await settle();
    }
    expect(begun).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('takes room from the holder with the most for one with less, but not what has arrived whole', async () => {
    const pool = new BytePool({ bytes: 100 });
    const [whole, most, some] = [jest.fn(), jest.fn(), jest.fn()];
    (await body(pool, 'whole', 50, whole)).arrived(50);
    await body(pool, 'most', 30, most);
    await body(pool, 'some', 20, some);
    const next = follow(body(pool, 'small', 5));
    await jest.advanceTimersByTimeAsync(GIVE_WAY_AFTER_MS + 100);
    expect(next.done).toBe(true);
    expect([whole, most, some].map((f) => f.mock.calls.length)).toEqual([0, 1, 0]);
    expect(pool.bytesInUse).toBe(75);
  });

  it('lets one with less pass one with more that waits', async () => {
    const pool = new BytePool({ bytes: 100 });
    const large = await body(pool, 'large', 90);
    const more = follow(large.grow(20));
    const small = await pool.take('small', 5, nothing);
    expect(small.grow(5)).toBeUndefined();
    await settle();
    expect(more.done).toBeUndefined();
  });

  it('gives nothing more to a body that has given its room back', async () => {
    const pool = new BytePool({ bytes: 100 });
    const room = await body(pool, 'a', 10);
    room.release();
    await expect(room.grow(10)).rejects.toBeInstanceOf(NoRoomError);
    room.arrived(10);
    expect(pool.bytesInUse).toBe(0);
  });

  it('takes nothing from others for the one with the most', async () => {
    const pool = new BytePool({ bytes: 100 });
    const small = jest.fn();
    await body(pool, 'a', 40, small);
    await body(pool, 'b', 40, small);
    const large = follow(body(pool, 'large', 90));
    await jest.advanceTimersByTimeAsync(WAIT_FOR_ROOM_MS);
    expect(large.error).toBeDefined();
    expect(small).not.toHaveBeenCalled();
  });

  it('lets a slow body give way to another of the same holder', async () => {
    const pool = new BytePool({ bytes: 100, bytesPerHolder: 50, slowAfterMs: 2_000 });
    const slow = jest.fn();
    await pool.take('a', 50, slow);
    const next = follow(pool.take('a', 50, nothing));
    await jest.advanceTimersByTimeAsync(1_900);
    expect([slow.mock.calls.length, next.done]).toEqual([0, undefined]);
    await jest.advanceTimersByTimeAsync(200);
    expect([slow.mock.calls.length, next.done]).toEqual([1, true]);
  });

  it('refuses one of the longest queue when too many wait', async () => {
    const pool = new BytePool({ bytes: 10 });
    (await body(pool, 'flood', 10)).arrived(10);
    const flood = Array.from({ length: 200 }, () => follow(pool.take('flood', 10, nothing)));
    const other = follow(body(pool, 'other', 10));
    await settle();
    expect(flood.filter((f) => f.error)).toHaveLength(1);
    expect(other.error).toBeUndefined();
  });

  it('does not let somebody wait who has left before', async () => {
    const pool = new BytePool({ bytes: 10 });
    await body(pool, 'a', 10);
    const gone = AbortSignal.abort();
    const left = follow(pool.take('a', 10, nothing, gone));
    const growing = follow((await pool.take('b', 10, nothing, gone)).grow(10));
    await settle();
    expect([left.error, growing.error]).toEqual([expect.any(NoRoomError), expect.any(NoRoomError)]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('forgets who has left while waiting', async () => {
    const pool = new BytePool({ bytes: 10 });
    const first = await body(pool, 'a', 10);
    const gone = new AbortController();
    const left = follow(pool.take('a', 10, nothing, gone.signal));
    const room = await pool.take('b', 10, nothing, gone.signal);
    const growing = follow(room.grow(10));
    gone.abort();
    await settle();
    expect([left.error, growing.error]).toEqual([expect.any(Error), expect.any(Error)]);
    first.release();
    room.release();
    expect([pool.bytesInUse, jest.getTimerCount()]).toEqual([0, 0]);
  });
});
