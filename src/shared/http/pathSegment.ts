import { BadRequestException } from '@nestjs/common';

/** "." and "..", plain or percent-encoded: what a URL parser resolves away. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/**
 * One segment of a URL path, percent-encoded. `encodeURIComponent` alone is not enough:
 * it leaves "." and ".." as they are, so `/tier-routing/../resolve` became `/resolve`;
 * and an empty value asks for the collection. These are refused (svc-920-01). The runner
 * has the same rule in `connectors/_pathSegment.ts`.
 */
export function pathSegment(name: string, value: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new BadRequestException(`${name} must not be empty`);
  if (DOT_SEGMENT.test(value.trim())) throw new BadRequestException(`${name} must not be "." or ".."`);
  return encodeURIComponent(value);
}
