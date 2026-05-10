import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

const MAX_LEN = 200;
// Manifest ids are class names ("HaltComponent") or dotted paths
// ("connector.adp.workers.list"). Whitelist alphanumerics + . _ -.
const ALLOWED = /^[A-Za-z0-9._-]+$/;

@Injectable()
export class ParseComponentIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    const trimmed = (value ?? '').trim();
    if (!trimmed) throw new BadRequestException('componentId is required');
    if (trimmed.length > MAX_LEN) {
      throw new BadRequestException(`componentId exceeds ${MAX_LEN}-char cap`);
    }
    if (!ALLOWED.test(trimmed)) {
      throw new BadRequestException('componentId contains illegal characters');
    }
    return trimmed;
  }
}
