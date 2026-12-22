import { KeyedLimiter } from './keyedLimiter.js';

describe('KeyedLimiter', () => {
  const setup = (max: number, perKey: number) => {
    const limiter = new KeyedLimiter(max, perKey);
    const started: string[] = [];
    const finish = new Map<string, (err?: Error) => void>();
    const run = (key: string, name: string, rank?: number): Promise<string> =>
      limiter.run(
        key,
        () => {
          started.push(name);
          return new Promise<string>((resolve, reject) => finish.set(name, (err) => (err ? reject(err) : resolve(name))));
        },
        rank,
      );
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    return { run, started, finish, settle };
  };

  it('keeps both limits, and lets another key pass one that is at its own', async () => {
    const { run, started, finish, settle } = setup(3, 2);
    const all = [run('a', 'a1'), run('a', 'a2'), run('a', 'a3'), run('b', 'b1'), run('b', 'b2')];
    await settle();
    expect(started).toEqual(['a1', 'a2', 'b1']);
    finish.get('a1')!();
    await settle();
    expect(started).toEqual(['a1', 'a2', 'b1', 'a3']);
    finish.get('b1')!();
    await settle();
    for (const name of ['a2', 'a3', 'b2']) finish.get(name)!();
    await expect(Promise.all(all)).resolves.toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
  });

  it('takes the lowest rank first, then the one that came first', async () => {
    const { run, started, finish, settle } = setup(1, 1);
    void run('a', 'first');
    void run('a', 'again', 3);
    void run('b', 'new-1');
    void run('c', 'new-2');
    void run('d', 'urgent', -1);
    for (const name of ['first', 'urgent', 'new-1', 'new-2']) {
      await settle();
      finish.get(name)!();
    }
    await settle();
    expect(started).toEqual(['first', 'urgent', 'new-1', 'new-2', 'again']);
  });

  it('frees the place of a task that failed, and passes its error on', async () => {
    const { run, started, finish, settle } = setup(1, 1);
    const failing = run('a', 'bad');
    void run('a', 'next');
    await settle();
    finish.get('bad')!(new Error('boom'));
    await expect(failing).rejects.toThrow('boom');
    await settle();
    expect(started).toEqual(['bad', 'next']);
  });
});
