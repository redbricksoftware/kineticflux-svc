import { createHmac, timingSafeEqual } from 'node:crypto';

export interface VerifyZendeskWebhookArgs {
  rawBody: string;
  timestamp: string;
  signature: string;
  signingSecret: string;
  now: Date;
}

const MAX_AGE_SEC = 60;

export function verifyZendeskWebhook(args: VerifyZendeskWebhookArgs): boolean {
  const ts = new Date(args.timestamp).getTime();
  if (Number.isNaN(ts)) return false;

  const ageSec = Math.abs(args.now.getTime() - ts) / 1000;
  if (ageSec > MAX_AGE_SEC) return false;

  // Zendesk's documented signing string is the timestamp concatenated directly
  // with the raw request body — NO separator character between them.
  // Reference: https://developer.zendesk.com/documentation/webhooks/verifying/
  const expected = createHmac('sha256', args.signingSecret).update(`${args.timestamp}${args.rawBody}`).digest();

  let provided: Buffer;
  try {
    provided = Buffer.from(args.signature, 'base64');
  } catch {
    return false;
  }

  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
