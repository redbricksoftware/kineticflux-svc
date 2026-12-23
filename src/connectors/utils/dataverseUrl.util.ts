import { BadRequestException } from '@nestjs/common';

/**
 * Not all of dynamics.com: names under cloud.dynamics.com are virtual machines of
 * customers, and this host gets the token. The runner has the same rule. (runner-226-04)
 */
const DATAVERSE_URL_REGEX = /^https:\/\/[a-z0-9_-]+(\.api)?\.crm\d*\.dynamics\.com$/i;

/**
 * The address of a Dataverse environment without trailing slashes and any
 * /api/data/v9.x suffix the user might have pasted. Throws for every other address:
 * whatever stands here gets the access token (svc-986-01).
 */
export function validDataverseUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new BadRequestException({ code: 'DYNAMICS365_DATAVERSE_URL_REQUIRED', message: 'dataverseUrl is required' });
  }
  const url = input
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/data\/v[0-9.]+$/, '');
  if (!DATAVERSE_URL_REGEX.test(url)) {
    throw new BadRequestException({
      code: 'DYNAMICS365_DATAVERSE_URL_INVALID',
      message: 'dataverseUrl must be the https URL of a Dataverse environment, such as https://yourorg.crm.dynamics.com',
    });
  }
  return url;
}
