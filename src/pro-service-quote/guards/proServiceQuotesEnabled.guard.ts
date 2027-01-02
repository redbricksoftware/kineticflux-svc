import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { isProServiceQuotesEnabled } from '../../shared/config/optionalServices.js';

/** Without quotes in this installation their addresses answer as if they weren't there. */
@Injectable()
export class ProServiceQuotesEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (isProServiceQuotesEnabled()) return true;
    throw new NotFoundException({ code: 'PRO_SERVICE_QUOTES_NOT_OFFERED', message: 'This installation does not offer help with building flows.' });
  }
}
