/**
 * Runs at most `max` tasks at a time and at most `maxPerKey` of one key, so that one
 * key's slow tasks leave places for the others. Among those that may run, the lowest
 * `rank` goes first, then the one that came first.
 */
export class KeyedLimiter {
  private running = 0;
  private readonly runningOf = new Map<string, number>();
  private readonly waiting: Array<{ key: string; rank: number; go: () => void }> = [];

  constructor(
    private readonly max: number,
    private readonly maxPerKey: number,
  ) {}

  async run<T>(key: string, task: () => Promise<T>, rank = 0): Promise<T> {
    await new Promise<void>((go) => {
      this.waiting.push({ key, rank, go });
      this.fill();
    });
    try {
      return await task();
    } finally {
      this.running--;
      const left = (this.runningOf.get(key) ?? 1) - 1;
      if (left > 0) this.runningOf.set(key, left);
      else this.runningOf.delete(key);
      this.fill();
    }
  }

  private fill(): void {
    while (this.running < this.max) {
      let next = -1;
      for (const [i, w] of this.waiting.entries()) {
        if ((this.runningOf.get(w.key) ?? 0) >= this.maxPerKey) continue;
        if (next < 0 || w.rank < this.waiting[next].rank) next = i;
      }
      if (next < 0) return;
      const [{ key, go }] = this.waiting.splice(next, 1);
      this.running++;
      this.runningOf.set(key, (this.runningOf.get(key) ?? 0) + 1);
      go();
    }
  }
}
