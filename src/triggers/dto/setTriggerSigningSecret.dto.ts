import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';

/**
 * Write-only intake for a VENDOR-MINTED webhook signing secret (HIGH-1).
 *
 * WHY THIS LIVES IN svc AND NOT shared-dto
 * ----------------------------------------
 * It is a request-only shape with no counterpart on any other consumer: web
 * posts it, svc consumes it, and it is NEVER part of a response (the value is
 * never echoed back — the endpoint answers 204). Nothing in runner/web needs
 * the type. Keeping it here also keeps the secret-bearing field off the
 * cross-package DTO surface that other services import wholesale.
 *
 * SECURITY
 * --------
 *  - Never logged, never returned, never included in an error message. The
 *    class-validator decorators below all produce value-free messages.
 *  - Only accepted for a trigger whose `secretProvenance` is `VENDOR_MINTED`
 *    (see `TriggerCrudService.setSigningSecret`). A PLATFORM_MINTED trigger
 *    REFUSES a supplied secret, so this can never be used to substitute a
 *    weak, human-chosen secret on the generic server-minted path.
 */
export class SetTriggerSigningSecretDTO {
  @ApiProperty({
    description:
      'The signing secret exactly as the vendor issued it (Stripe `whsec_…`, Shopify app client secret, Zoom Secret Token, Airtable `macSecretBase64`, Notion `verification_token`, monday App Signing Secret). Write-only — never returned by any endpoint.',
    type: String,
    minLength: 16,
    maxLength: 512,
    format: 'password',
  })
  // Operators paste these out of a vendor dashboard, which routinely carries a
  // trailing newline/space. Trim BEFORE validation so a stray space is not a
  // confusing 400 — and so the trimmed value is what the length bound checks.
  @Transform(({ value }): unknown => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  // Lower bound is a paste-error guard, not an entropy policy: the value's
  // entropy is the vendor's to choose, and every vendor secret in the shipped
  // set is >= 32 characters (Shopify/Zoom 32 hex, Stripe `whsec_` 35+, Notion
  // 43, Airtable base64 44, monday 64+).
  @Length(16, 512)
  // Printable ASCII with no whitespace — covers hex, base64 (`+/=`) and the
  // `whsec_`/`secret_` prefixed forms, and rejects control characters, CR/LF
  // (header/log-injection shapes) and accidental multi-line pastes.
  @Matches(/^[\x21-\x7e]+$/, { message: 'signingSecret must be printable ASCII with no whitespace' })
  signingSecret!: string;
}
