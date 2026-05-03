import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

const EVENT_NAME_REGEX = /^[a-z]+\.[a-z]+$/;

@Injectable()
export class IBEventEmitterV2 {
  constructor(private readonly eventEmitter: EventEmitter2) {}

  async sendMessage(eventName: string, payload: unknown): Promise<void> {
    if (!EVENT_NAME_REGEX.test(eventName)) {
      throw new Error(
        `event name must match <feature>.<action>: got "${eventName}"`,
      );
    }
    this.eventEmitter.emit(eventName, payload);
  }
}
