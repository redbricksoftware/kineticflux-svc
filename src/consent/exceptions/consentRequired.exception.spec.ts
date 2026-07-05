import { HttpStatus } from '@nestjs/common';
import { ConsentAckModeENUM, ConsentFrequencyENUM, ConsentGateTypeENUM, PendingConsentNoticeDTO } from '@kineticflux/shared-dto';
import { CONSENT_REQUIRED_CODE, ConsentRequiredException } from './consentRequired.exception.js';

function makePendingNotice(overrides: Partial<PendingConsentNoticeDTO> = {}): PendingConsentNoticeDTO {
  return {
    noticeId: '00000000-0000-0000-0000-000000000001',
    key: 'community-templates-disclaimer',
    title: 'Community Templates Disclaimer',
    body: 'Please read before proceeding.',
    version: 1,
    gateType: ConsentGateTypeENUM.APP_WIDE,
    featureKey: null,
    minAckRole: null,
    ackMode: ConsentAckModeENUM.PER_USER,
    frequency: ConsentFrequencyENUM.ONCE,
    canSign: true,
    satisfied: false,
    ...overrides,
  };
}

describe('ConsentRequiredException', () => {
  it('carries a 403 response with CONSENT_REQUIRED code and the notices array', () => {
    const notices = [makePendingNotice()];
    const err = new ConsentRequiredException(notices);

    expect(err.getStatus()).toBe(HttpStatus.FORBIDDEN);
    const response = err.getResponse() as { statusCode: number; code: string; message: string; notices: PendingConsentNoticeDTO[] };
    expect(response.statusCode).toBe(HttpStatus.FORBIDDEN);
    expect(response.code).toBe(CONSENT_REQUIRED_CODE);
    expect(response.code).toBe('CONSENT_REQUIRED');
    expect(response.notices).toBe(notices);
  });

  it('carries an empty notices array unchanged', () => {
    const err = new ConsentRequiredException([]);
    const response = err.getResponse() as { notices: PendingConsentNoticeDTO[] };
    expect(response.notices).toEqual([]);
  });
});
