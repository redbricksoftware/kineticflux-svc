import { BadRequestException } from '@nestjs/common';

/**
 * 400 for a field that was sent as null although it cannot be empty. `@IsOptional()`
 * lets null through, and the database would answer it with a 500 (svc-907-03).
 */
export function rejectNulls<T extends object>(body: T, fields: ReadonlyArray<keyof T & string>): void {
  const nulls = fields.filter((field) => body[field] === null);
  if (nulls.length > 0) throw new BadRequestException(`${nulls.join(', ')} cannot be null. Leave out what does not change.`);
}
