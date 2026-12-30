/** How long a body waits for room before it is refused. */
export const WAIT_FOR_ROOM_MS = 5_000;
/** After this somebody who has more must give way to one who waits. */
export const GIVE_WAY_AFTER_MS = 300;
/** A waiting body costs its connection and what Node has read ahead of it. */
const MAX_WAITING = 200;
const LOOK_EVERY_MS = 100;

export interface BytePoolOptions {
  bytes: number;
  /** The most that one holder has at a time, by the sizes that its bodies say to have. */
  bytesPerHolder?: number;
  /** While another body of the same holder waits, one that has been arriving for longer than this gives way. Unset: never. */
  slowAfterMs?: number;
}

/** The room of one body, from before it is read until nobody needs it any more. */
export interface ByteRoom {
  /** Before so many more bytes are kept. A promise when they must wait; it fails when there is no room for too long. */
  grow(bytes: number): Promise<void> | undefined;
  /** All of it is there, and takes so many bytes. It keeps its room from now on. */
  arrived(bytes: number): void;
  release(): void;
}

interface Holder {
  id: string;
  /** What is in memory. */
  bytes: number;
  /** The sizes of its bodies, of which only a part may have arrived. */
  promised: number;
  bodies: Set<Body>;
  /** Those that have not begun. */
  queue: Waiting[];
}

interface Body {
  holder: Holder;
  bytes: number;
  promised: number;
  since: number;
  isArriving: boolean;
  takeAway: () => void;
}

interface Waiting {
  bytes: number;
  since: number;
  go: () => void;
  refuse: () => void;
}

interface Growing extends Waiting {
  body: Body;
}

/** The bytes of its holder when it goes on. */
const wouldHave = ({ body, bytes }: Growing): number => body.holder.bytes + bytes;

/** There was no room for too long, or others needed it more. */
export class NoRoomError extends Error {
  constructor() {
    super('there is no room in memory for this at the moment');
    this.name = 'NoRoomError';
  }
}

/**
 * Room in memory for bodies that arrive at the same time: those of requests, and answers of other servers. One that
 * waits stays on the network, and so keeps its sender waiting.
 *
 * What counts is what has arrived, so somebody who only announces a lot takes nothing from others. When it is full,
 * the holder with the most gives way to one with less: a flood from many addresses must share the room among them, and
 * an ordinary body of a few KB always finds some.
 *
 * One holder begins only as many bodies as fit into its share when they are whole. So a burst of one sender is worked
 * off in its order, and does not end with many halves that wait for each other.
 */
export class BytePool {
  private used = 0;
  private waitingCount = 0;
  private readonly holders = new Map<string, Holder>();
  private readonly growing = new Set<Growing>();
  private timer: NodeJS.Timeout | undefined;
  private readonly perHolder: number;

  constructor(private readonly options: BytePoolOptions) {
    this.perHolder = options.bytesPerHolder ?? options.bytes;
  }

  get bytesInUse(): number {
    return this.used;
  }

  /**
   * Settles when a body of at most `bytes` may begin, and throws a NoRoomError when its holder has others for too long.
   * `takeAway` is called when it must give way before all of it has arrived. `gone` ends the waiting.
   */
  async take(id: string, bytes: number, takeAway: () => void, gone?: AbortSignal): Promise<ByteRoom> {
    const holder = this.holders.get(id) ?? { id, bytes: 0, promised: 0, bodies: new Set(), queue: [] };
    this.holders.set(id, holder);
    if (holder.queue.length === 0 && holder.promised + bytes <= this.perHolder) holder.promised += bytes;
    else {
      try {
        await this.wait(
          (waiting) => holder.queue.push(waiting),
          (waiting) => holder.queue.splice(holder.queue.indexOf(waiting), 1),
          holder,
          bytes,
          gone,
        );
      } catch (err) {
        this.forgetIfEmpty(holder);
        throw err;
      }
    }
    const body: Body = { holder, bytes: 0, promised: bytes, since: Date.now(), isArriving: true, takeAway };
    holder.bodies.add(body);
    return {
      grow: (more) => this.grow(body, more, gone),
      arrived: (actual) => {
        if (!holder.bodies.has(body)) return;
        body.isArriving = false;
        this.add(body, actual - body.bytes);
        holder.promised += actual - body.promised;
        body.promised = actual;
        this.serve();
      },
      release: () => {
        if (this.drop(body)) this.serve();
      },
    };
  }

  private grow(body: Body, bytes: number, gone?: AbortSignal): Promise<void> | undefined {
    // Has given way already.
    if (!body.holder.bodies.has(body)) return Promise.reject(new NoRoomError());
    // Not past those that wait and would have no more than this one.
    const isNext = [...this.growing].every((waiting) => wouldHave(waiting) > body.holder.bytes + bytes);
    if (isNext && this.used + bytes <= this.options.bytes) {
      this.add(body, bytes);
      return undefined;
    }
    let mine: Growing;
    return this.wait(
      (waiting) => this.growing.add((mine = { ...waiting, body })),
      () => this.growing.delete(mine),
      body.holder,
      bytes,
      gone,
    );
  }

  private wait(enter: (waiting: Waiting) => void, leave: (waiting: Waiting) => void, holder: Holder, bytes: number, gone?: AbortSignal): Promise<void> {
    // It would not hear of that any more, and keep a place until its time is over.
    if (gone?.aborted) return Promise.reject(new NoRoomError());
    if (this.waitingCount >= MAX_WAITING && !this.refuseAnotherFor(holder.bytes + bytes)) return Promise.reject(new NoRoomError());
    return new Promise((resolve, reject) => {
      const settle = (): void => {
        clearTimeout(tooLong);
        gone?.removeEventListener('abort', refuse);
        leave(waiting);
        this.waitingCount--;
        if (this.waitingCount > 0) return;
        clearInterval(this.timer);
        this.timer = undefined;
      };
      const refuse = (): void => {
        settle();
        reject(new NoRoomError());
      };
      const go = (): void => {
        settle();
        resolve();
      };
      const waiting: Waiting = { bytes, since: Date.now(), go, refuse };
      const tooLong = setTimeout(refuse, WAIT_FOR_ROOM_MS);
      gone?.addEventListener('abort', refuse, { once: true });
      this.waitingCount++;
      this.timer ??= setInterval(() => this.look(), LOOK_EVERY_MS).unref();
      enter(waiting);
    });
  }

  private add(body: Body, bytes: number): void {
    body.bytes += bytes;
    body.holder.bytes += bytes;
    this.used += bytes;
  }

  private drop(body: Body): boolean {
    const { holder } = body;
    if (!holder.bodies.delete(body)) return false;
    this.add(body, -body.bytes);
    holder.promised -= body.promised;
    // Its room is gone, so it does not wait for more.
    for (const waiting of [...this.growing]) if (waiting.body === body) waiting.refuse();
    this.forgetIfEmpty(holder);
    return true;
  }

  private forgetIfEmpty(holder: Holder): void {
    if (holder.bodies.size === 0 && holder.queue.length === 0 && holder.promised === 0) this.holders.delete(holder.id);
  }

  /** Whoever fits goes on: first those that have least. */
  private serve(): void {
    for (const waiting of [...this.growing].sort((a, b) => wouldHave(a) - wouldHave(b))) {
      if (this.used + waiting.bytes > this.options.bytes) break;
      this.add(waiting.body, waiting.bytes);
      waiting.go();
    }
    if (this.waitingCount === this.growing.size) return;
    for (const holder of this.holders.values()) this.beginNext(holder);
  }

  private beginNext(holder: Holder): void {
    for (let next = holder.queue[0]; next && holder.promised + next.bytes <= this.perHolder; next = holder.queue[0]) {
      holder.promised += next.bytes;
      next.go();
    }
  }

  private look(): void {
    const now = Date.now();
    const { slowAfterMs } = this.options;
    if (slowAfterMs !== undefined) {
      for (const holder of [...this.holders.values()]) {
        const next = holder.queue[0];
        if (!next || holder.promised + next.bytes <= this.perHolder) continue;
        const slow = [...holder.bodies].find((b) => b.isArriving && now - b.since >= slowAfterMs);
        if (slow) this.takeAway(slow);
      }
    }
    for (const waiting of [...this.growing]) if (this.growing.has(waiting) && now - waiting.since >= GIVE_WAY_AFTER_MS) this.makeRoom(waiting);
    this.serve();
  }

  private takeAway(body: Body): void {
    this.drop(body);
    body.takeAway();
  }

  /** From the holders with the most, and only as long as they have more than this one would. */
  private makeRoom({ body, bytes }: Growing): void {
    const own = body.holder.bytes + bytes;
    while (this.used + bytes > this.options.bytes) {
      let most: Holder | undefined;
      let largest: Body | undefined;
      for (const holder of this.holders.values()) {
        if (holder.bytes <= own || holder.bytes <= (most?.bytes ?? 0)) continue;
        const of = [...holder.bodies].reduce<Body | undefined>((a, b) => (b.isArriving && b.bytes > (a?.bytes ?? 0) ? b : a), undefined);
        if (of) [most, largest] = [holder, of];
      }
      if (!largest) return;
      this.takeAway(largest);
    }
  }

  /** So that neither one sender with many bodies nor many with large ones keep the others from waiting. */
  private refuseAnotherFor(bytes: number): boolean {
    let longest: Waiting[] = [];
    for (const { queue } of this.holders.values()) if (queue.length > longest.length) longest = queue;
    if (longest.length >= 2) {
      longest.at(-1)!.refuse();
      return true;
    }
    const [most] = [...this.growing].sort((a, b) => wouldHave(b) - wouldHave(a));
    if (!most || wouldHave(most) <= bytes) return false;
    most.refuse();
    return true;
  }
}
