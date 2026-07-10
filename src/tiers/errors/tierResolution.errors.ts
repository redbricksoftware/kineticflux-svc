import { BadRequestException, NotFoundException } from '@nestjs/common';

/** Deterministic (never-retried) — no model in the tier can serve this request. */
export class TierCapabilityMissError extends BadRequestException {
  constructor(message: string) {
    super(message);
    this.name = 'TierCapabilityMissError';
  }
}

export class TierNotPublishedError extends NotFoundException {
  constructor(message: string) {
    super(message);
    this.name = 'TierNotPublishedError';
  }
}
