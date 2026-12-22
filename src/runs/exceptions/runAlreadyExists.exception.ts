/**
 * Thrown by RunsEnqueueService when the caller named the run id and that run
 * exists already: an earlier delivery of the same message created it. The caller
 * must treat the message as handled.
 */
export class RunAlreadyExistsError extends Error {
  constructor(readonly flowRunId: string) {
    super(`Run ${flowRunId} exists already`);
    this.name = 'RunAlreadyExistsError';
  }
}
