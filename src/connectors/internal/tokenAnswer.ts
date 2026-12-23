import { BadRequestException } from '@nestjs/common';
import { ResponseTooLargeError } from '../../shared/network/fetchPinned.js';

/** For `fetchPinned`: more than any token endpoint sends, and little for the memory that all organizations share. */
export const MAX_TOKEN_ANSWER_BYTES = 256 * 1024;

/** The text that a token endpoint answered with. An answer that breaks off is thrown as the network says it. */
export async function readTokenText(resp: Response): Promise<string> {
  try {
    return await resp.text();
  } catch (err) {
    throw err instanceof ResponseTooLargeError ? new BadRequestException('The answer of the token endpoint is too large. Check the URL.') : err;
  }
}

/** The JSON object that a token endpoint answered with, empty when it sent something else. */
export async function readTokenAnswer(resp: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await resp.json();
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof ResponseTooLargeError) throw new BadRequestException('The answer of the token endpoint is too large. Check the URL.');
    return {};
  }
}
