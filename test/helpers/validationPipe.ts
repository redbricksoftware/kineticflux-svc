/**
 * XC-contract-drift-F2: shared production-parity ValidationPipe factory.
 *
 * Production svc/src/main.ts uses:
 *   new OneObjectValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })
 *
 * Without `forbidNonWhitelisted: true`, extra fields are silently STRIPPED in
 * e2e (whitelist-only mode) rather than returning 400 — masking the whole class
 * of request-body contract-drift bugs that `forbidNonWhitelisted` exists to
 * catch.
 *
 * Import this helper in every e2e bootstrap:
 *
 *   import { prodValidationPipe } from './helpers/validationPipe.js';
 *   app.useGlobalPipes(prodValidationPipe());
 */
import type { ValidationPipe } from '@nestjs/common';
import { OneObjectValidationPipe } from '../../src/shared/oneObjectValidationPipe.js';

/** Returns a ValidationPipe configured identically to production (main.ts). */
export function prodValidationPipe(): ValidationPipe {
  return new OneObjectValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
}
