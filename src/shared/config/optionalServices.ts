import { requireBoolEnv } from './requireBoolEnv.js';

/**
 * Services that an installation can go without. Leaving one out has to be said: with a wrong or a
 * forgotten address svc must not quietly stop to charge, or to check credits.
 */
export const TOKEN_SVC_ENABLED_ENV = 'TOKEN_SVC_ENABLED';
export const EVAL_SVC_ENABLED_ENV = 'EVAL_SVC_ENABLED';
export const PRO_SERVICE_QUOTES_ENABLED_ENV = 'PRO_SERVICE_QUOTES_ENABLED';

/** Without token-svc there are no credits, no billing and no prices but the built-in ones. */
export function isTokenSvcEnabled(): boolean {
  return requireBoolEnv(TOKEN_SVC_ENABLED_ENV, process.env[TOKEN_SVC_ENABLED_ENV], true);
}

export function isEvalSvcEnabled(): boolean {
  return requireBoolEnv(EVAL_SVC_ENABLED_ENV, process.env[EVAL_SVC_ENABLED_ENV], true);
}

/** Whether people can ask whoever runs this installation for paid help with building a flow. */
export function isProServiceQuotesEnabled(): boolean {
  return requireBoolEnv(PRO_SERVICE_QUOTES_ENABLED_ENV, process.env[PRO_SERVICE_QUOTES_ENABLED_ENV], true);
}
