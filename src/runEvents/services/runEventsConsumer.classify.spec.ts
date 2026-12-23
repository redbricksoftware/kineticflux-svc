import { BadRequestException, InternalServerErrorException, GatewayTimeoutException } from '@nestjs/common';
import { classifyMeteringError } from '../../token-svc/tokenSvcErrorClass.js';

describe('classifyMeteringError', () => {
  it('labels a permanent token-svc 4xx truthfully (not "unknown")', () => {
    expect(classifyMeteringError(new BadRequestException('Unknown model'))).toBe('upstream_rejected');
  });
  it('labels a retryable 4xx distinctly from a permanent one', () => {
    expect(classifyMeteringError({ response: { status: 429 } })).toBe('token_svc_4xx_retryable');
  });
  it('still labels 5xx and timeouts', () => {
    expect(classifyMeteringError(new InternalServerErrorException())).toBe('token_svc_5xx');
    expect(classifyMeteringError(new GatewayTimeoutException())).toBe('token_svc_5xx');
  });
  it('falls back to unknown for an unclassifiable error', () => {
    expect(classifyMeteringError(new Error('weird'))).toBe('unknown');
  });
});
