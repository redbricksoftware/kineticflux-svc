import { BadRequestException } from '@nestjs/common';

/** The address of a Zuora tenant gets the client secret and the token, so they never go there unencrypted (runner-149-03). */
export const isZuoraUrl = (input: unknown): input is string => typeof input === 'string' && URL.canParse(input) && new URL(input).protocol === 'https:';

export function assertZuoraUrl(input: unknown): void {
  if (!isZuoraUrl(input)) throw new BadRequestException({ code: 'ZUORA_BASE_URL_INVALID', message: 'baseUrl must be the https address of your Zuora tenant, such as https://rest.zuora.com' });
}
