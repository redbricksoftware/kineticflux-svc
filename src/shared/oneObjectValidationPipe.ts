import { BadRequestException, Injectable, ValidationPipe, type ArgumentMetadata, type ValidationError } from '@nestjs/common';

/** Nobody corrects more at once, and a body of many unknown names has one for each. */
export const MAX_VALIDATION_MESSAGES = 100;

/**
 * The validation of all routes. Nest accepts a list where a route declares one object, and checks each element as one.
 * No handler here means to get such a list, one that does declares it as `Foo[]`.
 */
@Injectable()
export class OneObjectValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    if (metadata.type === 'body' && Array.isArray(value) && this.toValidate(metadata)) throw new BadRequestException('The body must be an object and not a list.');
    return super.transform(value, metadata) as Promise<unknown>;
  }

  protected override flattenValidationErrors(errors: ValidationError[]): string[] {
    // Each error has at least one message, itself or in what is below it.
    const messages = super.flattenValidationErrors(errors.slice(0, MAX_VALIDATION_MESSAGES + 1));
    return messages.length > MAX_VALIDATION_MESSAGES ? [...messages.slice(0, MAX_VALIDATION_MESSAGES), 'There are more errors of this kind.'] : messages;
  }
}
