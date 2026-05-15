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
