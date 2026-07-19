import { BadRequestException, ConflictException, GatewayTimeoutException, InternalServerErrorException, NotFoundException, HttpException, HttpStatus } from '@nestjs/common';
import { isPermanentTokenSvcError, tokenSvcStatus } from './tokenSvcErrorClass.js';

describe('tokenSvcErrorClass', () => {
  it('tokenSvcStatus reads a NestJS HttpException status', () => {
    expect(tokenSvcStatus(new BadRequestException('x'))).toBe(400);
    expect(tokenSvcStatus(new NotFoundException('x'))).toBe(404);
    expect(tokenSvcStatus(new InternalServerErrorException())).toBe(500);
  });

  it('tokenSvcStatus reads an axios-shaped { response: { status } }', () => {
    expect(tokenSvcStatus({ response: { status: 400 } })).toBe(400);
    expect(tokenSvcStatus({ status: 404 })).toBe(404);
  });

  it('tokenSvcStatus returns undefined for a plain Error', () => {
    expect(tokenSvcStatus(new Error('boom'))).toBeUndefined();
  });

  it('classifies an uncatalogued-model 400 as permanent', () => {
    expect(isPermanentTokenSvcError(new BadRequestException('Unknown model'))).toBe(true);
  });

  it('classifies 404 and 409 as permanent', () => {
    expect(isPermanentTokenSvcError(new NotFoundException('x'))).toBe(true);
    expect(isPermanentTokenSvcError(new ConflictException('x'))).toBe(true);
  });

  it('keeps 408 and 429 RETRYABLE (not permanent)', () => {
    expect(isPermanentTokenSvcError(new HttpException('slow', HttpStatus.REQUEST_TIMEOUT))).toBe(false);
    expect(isPermanentTokenSvcError(new HttpException('rate', HttpStatus.TOO_MANY_REQUESTS))).toBe(false);
  });

  it('does NOT classify 5xx / timeouts / plain errors as permanent', () => {
    expect(isPermanentTokenSvcError(new InternalServerErrorException())).toBe(false);
    expect(isPermanentTokenSvcError(new GatewayTimeoutException())).toBe(false);
    expect(isPermanentTokenSvcError(new Error('network'))).toBe(false);
  });
});
