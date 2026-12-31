import { heapForWhatStays } from './triggerPollGate.service.js';

/**
 * Memory for the bodies of trigger messages. The triggers of all organizations share this process,
 * and a body can take 25 times its size once it is parsed. So it stays with the runner's `triggers`
 * mode until there is memory here for what parsing makes of it, and that memory is reserved until
 * the message has its run.
 *
 * Small bodies pass side by side. Of those that do not fit into the budget any more, one at a time
 * goes on without regard to it, so there is always one that can finish. The organization whose last
 * turn was the longest ago goes first. The mode has the same rule for its own memory
 * (`_messageBody.ts` in runner).
 */

/** Of the heap, for one message. At 1 GB that is an ordinary message of 10 MB, the most that Pub/Sub takes. */
const MESSAGE_SHARE = 1 / 3;
/** Of the heap, for all messages that pass side by side. */
const BUDGET_SHARE = 1 / 8;
/** Of that budget, for one organization. */
const ORGANIZATION_SHARE = 0.5;
/** Whoever is still at work so long after its signal may never end, and the others must not wait for it. */
const GIVE_UP_AFTER_MS = 30_000;

const MB = 1024 * 1024;
const size = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

/** The mode treats this like a message that is too large for itself: its trigger function reports it. */
export class MessageTooLargeError extends Error {
  readonly code = 'MESSAGE_REFUSED';
}

/** The poll or stream ended first. The mode gives the message back to its source. */
export class NoTurnError extends Error {
  readonly code = 'NO_TURN';
}

interface Place {
  organizationId: string | undefined;
  cost: number;
  beyondBudget: boolean;
}

interface Waiter {
  place: Place;
  go(): void;
}

export class TriggerMessageMemory {
  private readonly held = new Set<Place>();
  private readonly waiting = new Set<Waiter>();
  /** When each organization that waits had its last turn. */
  private readonly turns = new Map<string, number>();
  private turn = 0;
  readonly maxCost: number;
  private readonly budget: number;

  constructor(heap = heapForWhatStays()) {
    this.maxCost = heap * MESSAGE_SHARE;
    this.budget = heap * BUDGET_SHARE;
  }

  /** For tests. */
  get state(): { held: number; waiting: number; cost: number } {
    let cost = 0;
    for (const place of this.held) cost += place.cost;
    return { held: this.held.size, waiting: this.waiting.size, cost };
  }

  /** Resolves with the function that gives the memory back. */
  async reserve(organizationId: string | undefined, { bytes, cost }: { bytes: number; cost: number }, signal: AbortSignal): Promise<() => void> {
    if (cost > this.maxCost) {
      throw new MessageTooLargeError(`The message is too large to start a run: its ${size(bytes)} would take about ${size(cost)} of memory, and the server allows ${size(this.maxCost)}. ` + 'Send it in smaller parts, or give the server more memory.');
    }
    const place: Place = { organizationId, cost, beyondBudget: false };
    // Who comes now does not go before those who wait.
    if (this.waiting.size === 0 && this.fits(place)) this.held.add(place);
    else await this.turnOf(place, signal);

    let timer: NodeJS.Timeout | undefined;
    const release = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', giveUp);
      if (this.held.delete(place)) this.next();
    };
    const giveUp = (): void => {
      timer = setTimeout(release, GIVE_UP_AFTER_MS);
      timer.unref();
    };
    if (signal.aborted) giveUp();
    else signal.addEventListener('abort', giveUp, { once: true });
    return release;
  }

  private turnOf(place: Place, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const end = (): void => {
        this.waiting.delete(waiter);
        signal.removeEventListener('abort', cancel);
      };
      const cancel = (): void => {
        end();
        reject(new NoTurnError('Ended while a large message waited for memory'));
        this.next();
      };
      const waiter: Waiter = {
        place,
        go: () => {
          end();
          this.held.add(place);
          resolve();
        },
      };
      if (signal.aborted) return cancel();
      this.waiting.add(waiter);
      signal.addEventListener('abort', cancel, { once: true });
      this.next();
    });
  }

  /** Let on who can go on. */
  private next(): void {
    while (this.waiting.size > 0) {
      const waiters = [...this.waiting].sort((a, b) => this.lastTurn(a) - this.lastTurn(b));
      const fitting = waiters.find(({ place }) => this.fits(place));
      const waiter = fitting ?? this.beyondBudget(waiters);
      if (!waiter) return;
      waiter.place.beyondBudget = !fitting;
      this.turns.set(waiter.place.organizationId ?? '', ++this.turn);
      waiter.go();
    }
    this.turns.clear();
  }

  private lastTurn({ place }: Waiter): number {
    return this.turns.get(place.organizationId ?? '') ?? 0;
  }

  private beyondBudget(waiters: Waiter[]): Waiter | undefined {
    if ([...this.held].some((place) => place.beyondBudget)) return undefined;
    // Not an organization that has more than its share already.
    return waiters.find(({ place }) => this.usedBy(place.organizationId) <= this.budget * ORGANIZATION_SHARE);
  }

  private fits({ organizationId, cost }: Place): boolean {
    let used = 0;
    for (const other of this.held) if (!other.beyondBudget) used += other.cost;
    const own = this.usedBy(organizationId);
    // A single message may be larger than the share, or it could only wait for the one place beyond the budget.
    return used + cost <= this.budget && (organizationId === undefined || own === 0 || own + cost <= this.budget * ORGANIZATION_SHARE);
  }

  /** What an organization holds of the budget. */
  private usedBy(organizationId: string | undefined): number {
    if (organizationId === undefined) return 0;
    let cost = 0;
    for (const other of this.held) if (!other.beyondBudget && other.organizationId === organizationId) cost += other.cost;
    return cost;
  }
}
