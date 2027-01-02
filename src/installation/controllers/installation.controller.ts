import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiConflictResponse, ApiForbiddenResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { LoginResponseDTO } from '@kineticflux/shared-dto';
import type { Request, Response } from 'express';
import { setRefreshCookie } from '../../auth/controllers/auth.controller.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { extractFromCookie } from '../../auth/strategies/refreshToken.strategy.js';
import { MailService } from '../../mail/mail.service.js';
import { isEvalSvcEnabled, isProServiceQuotesEnabled, isTokenSvcEnabled } from '../../shared/config/optionalServices.js';
import { CreateFirstAccountDTO, InstallationDTO } from '../dto/installation.dto.js';
import { FirstAccountService } from '../services/firstAccount.service.js';

@ApiTags('Installation')
@Controller('installation')
export class InstallationController {
  constructor(
    private readonly firstAccount: FirstAccountService,
    private readonly mailer: MailService,
  ) {}

  @Get()
  @Public()
  @ApiOperation({ summary: 'What this installation has, for the web app' })
  @ApiOkResponse({ type: InstallationDTO })
  async get(): Promise<InstallationDTO> {
    return { firstAccountNeeded: await this.firstAccount.isNeeded(), billing: isTokenSvcEnabled(), evals: isEvalSvcEnabled(), quotes: isProServiceQuotesEnabled(), mail: this.mailer.delivers };
  }

  @Post('first-account')
  @Public()
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Make the first account and the organization, once, with the code from the log of svc' })
  @ApiOkResponse({ type: LoginResponseDTO, description: 'Made and signed in; refresh cookie set.' })
  @ApiForbiddenResponse({ description: 'The code is wrong.' })
  @ApiConflictResponse({ description: 'There is an account already.' })
  async createFirstAccount(@Body() dto: CreateFirstAccountDTO, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<LoginResponseDTO> {
    const session = await this.firstAccount.create(dto, extractFromCookie(req));
    setRefreshCookie(res, req, session);
    return session.response;
  }
}
