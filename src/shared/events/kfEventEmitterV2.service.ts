import type { EventName, TwoPartEventName } from './eventNames.js';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

// Two-segment <feature>.<action>, where each segment is lowercase letters
// optionally joined by underscores.
const EVENT_NAME_REGEX = /^[a-z]+\.[a-z]+(?:_[a-z]+)*$/;

// Permissive form used by feature areas (e.g. assist) that adopt a
// three-segment <feature>.<subject>.<action> vocabulary. Each segment is
// lowercase letters joined by single underscores (no leading/trailing/double
// underscores). 2 or 3 segments allowed.
//
// svc-33-F6: tightened from /^[a-z][a-z_]*(?:\.[a-z][a-z_]*){1,2}$/ which
// allowed trailing underscores (e.g. "feature.trailing_") and double underscores.
// Now uses [a-z]+(?:_[a-z]+)* per segment, matching the strict EVENT_NAME_REGEX
// semantics so the two validators agree on well-formed event names.
const EVENT_NAME_REGEX_PERMISSIVE = /^[a-z]+(?:_[a-z]+)*(?:\.[a-z]+(?:_[a-z]+)*){1,2}$/;

@Injectable()
export class KFEventEmitterV2 {
  constructor(private readonly eventEmitter: EventEmitter2) {}

  sendMessage(eventName: TwoPartEventName, payload: unknown): Promise<void> {
    if (!EVENT_NAME_REGEX.test(eventName)) {
      return Promise.reject(new Error(`event name must match <feature>.<action>: got "${eventName}"`));
    }
    this.eventEmitter.emit(eventName, payload);
    return Promise.resolve();
  }

  /** As sendMessage, but resolves when every listener has done its work. For whoever sends many. */
  async sendAndWait(eventName: TwoPartEventName, payload: unknown): Promise<void> {
    if (!EVENT_NAME_REGEX.test(eventName)) throw new Error(`event name must match <feature>.<action>: got "${eventName}"`);
    await this.eventEmitter.emitAsync(eventName, payload);
  }

  /**
   * Synchronous emit — accepts both two-segment (<feature>.<action>) and
   * three-segment (<feature>.<subject>.<action>) names. Returns true once
   * dispatched (mirrors EventEmitter2.emit). Use `sendMessage` for the
   * stricter two-segment vocabulary used by older feature areas.
   */
  emit(eventName: EventName, payload: unknown): boolean {
    if (!EVENT_NAME_REGEX_PERMISSIVE.test(eventName)) {
      throw new Error(`event name must match <feature>.<action> or <feature>.<subject>.<action>: got "${eventName}"`);
    }
    return this.eventEmitter.emit(eventName, payload);
  }
}
