export class IllegalTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalTransitionError';
  }
}

export class ActiveRequestError extends Error {
  constructor() {
    super('A pro-service quote is already active for this flow');
    this.name = 'ActiveRequestError';
  }
}

/**
 * psq-1: a status transition lost its optimistic compare-and-set race — the
 * quote was moved off the expected status by a concurrent writer between the
 * pre-transition read and the transactional UPDATE. Distinct from
 * IllegalTransitionError (a statically-forbidden move on the CALLER's view):
 * the move WAS legal against the snapshot the caller saw, but another writer
 * already applied a transition first, so this one must not double-apply (no
 * duplicate `closed`/`in_progress` events, no flag drift). Maps to 409.
 */
export class ConcurrentModificationError extends Error {
  constructor() {
    super('The pro-service quote was modified concurrently; reload and retry');
    this.name = 'ConcurrentModificationError';
  }
}
