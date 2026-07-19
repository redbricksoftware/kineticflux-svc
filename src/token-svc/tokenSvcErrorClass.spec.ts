import { BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException, InternalServerErrorException, NotFoundException, UnauthorizedException, HttpException, HttpStatus } from '@nestjs/common';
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

  it('classifies a well-formed-but-uncatalogued 422 as permanent', () => {
    expect(isPermanentTokenSvcError(new HttpException('Unprocessable', HttpStatus.UNPROCESSABLE_ENTITY))).toBe(true);
  });

  it('keeps 401, 403, 404, and 409 RETRYABLE (not permanent) — transient ops causes, not a bad submission', () => {
    expect(isPermanentTokenSvcError(new UnauthorizedException('x'))).toBe(false);
    expect(isPermanentTokenSvcError(new ForbiddenException('x'))).toBe(false);
    expect(isPermanentTokenSvcError(new NotFoundException('x'))).toBe(false);
    expect(isPermanentTokenSvcError(new ConflictException('x'))).toBe(false);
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
