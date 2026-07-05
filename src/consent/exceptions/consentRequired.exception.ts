import { HttpException, HttpStatus } from '@nestjs/common';
import type { PendingConsentNoticeDTO } from '@kineticflux/shared-dto';

// Created early by Task 5 (ConsentEvaluationService) so assertFeatureConsent /
// assertAppWideConsent have a concrete exception to throw. Task 6 adds the
// decorators + guard around this — it must NOT recreate this file.
export const CONSENT_REQUIRED_CODE = 'CONSENT_REQUIRED';

export class ConsentRequiredException extends HttpException {
  constructor(notices: PendingConsentNoticeDTO[]) {
    super(
      { statusCode: HttpStatus.FORBIDDEN, code: CONSENT_REQUIRED_CODE, message: 'Consent required before accessing this resource.', notices },
      HttpStatus.FORBIDDEN,
    );
  }
}
