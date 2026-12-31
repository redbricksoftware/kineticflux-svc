import { MessageTooLargeError, NoTurnError, TriggerMessageMemory } from './triggerMessageMemory.js';

const MB = 1024 * 1024;
const of = (mb: number) => ({ bytes: mb * MB, cost: mb * MB });
const signal = new AbortController().signal;
const tick = () => new Promise((r) => setImmediate(r));

/** A heap of 240 MB: 80 for one message, 30 for all side by side, 15 of them for one organization. */
describe('TriggerMessageMemory', () => {
  let memory: TriggerMessageMemory;
  let order: string[];
  const ask = (name: string, organizationId: string, mb: number, until = signal) =>
    memory.reserve(organizationId, of(mb), until).then((release) => {
      order.push(name);
      return release;
    });

  beforeEach(() => {
    memory = new TriggerMessageMemory(240 * MB);
    order = [];
  });

  it('lets messages pass side by side while they fit', async () => {
    const releases = [await ask('a', 'one', 10), await ask('b', 'two', 10), await ask('c', 'three', 10)];
    expect(memory.state).toEqual({ held: 3, waiting: 0, cost: 30 * MB });
    releases.forEach((release) => release());
    expect(memory.state.cost).toBe(0);
  });

  it('refuses a message that this process can never take', async () => {
    await expect(ask('a', 'one', 81)).rejects.toThrow(MessageTooLargeError);
    expect(memory.state.held).toBe(0);
  });

  it('never holds more than the budget and one message beyond it', async () => {
    const polls = Array.from({ length: 10 }, (_, i) => ask(`m${i}`, `org-${i}`, 70));
    let most = 0;
    for (let done = 0; done < 10; done++) {
      await tick();
      expect(order).toHaveLength(done + 1);
      most = Math.max(most, memory.state.cost);
      (await polls[Number(order[done].slice(1))])();
    }
    expect(most).toBe(70 * MB);
    expect(memory.state).toEqual({ held: 0, waiting: 0, cost: 0 });
  });

  it('leaves the other half of the budget to other organizations', async () => {
    await ask('a1', 'one', 10);
    void ask('a2', 'one', 10); // over its share, so it takes the place beyond the budget
    void ask('a3', 'one', 10);
    void ask('b1', 'two', 10);
    await tick();
    expect(order).toEqual(['a1', 'a2', 'b1']);
    expect(memory.state.waiting).toBe(1);
  });

  it('takes turns between organizations that wait', async () => {
    const first = await ask('first', 'zero', 70);
    const waiting = { a1: ask('a1', 'one', 70), a2: ask('a2', 'one', 70), b1: ask('b1', 'two', 70) };
    first();
    await tick();
    (await waiting.a1)();
    await tick();
    (await waiting.b1)();
    await tick();
    expect(order).toEqual(['first', 'a1', 'b1', 'a2']);
  });

  it('ends a wait with its poll, and lets on whoever comes next', async () => {
    const release = await ask('a', 'one', 70);
    const poll = new AbortController();
    const gone = ask('b', 'two', 70, poll.signal);
    void ask('c', 'three', 70);
    poll.abort();
    await expect(gone).rejects.toThrow(NoTurnError);
    release();
    await tick();
    expect(order).toEqual(['a', 'c']);
  });

  it('gives back the memory of a message whose poll was given up', async () => {
    jest.useFakeTimers();
    try {
      const poll = new AbortController();
      await ask('a', 'one', 70, poll.signal);
      poll.abort();
      jest.advanceTimersByTime(29_000);
      expect(memory.state.held).toBe(1);
      jest.advanceTimersByTime(1_000);
      expect(memory.state.held).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
