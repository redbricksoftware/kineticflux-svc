import type { Response } from 'express';

/**
 * The answer to GET at our MCP endpoints. By GET a client asks for a stream of messages that the
 * server sends on its own. Both endpoints keep no state between requests, so there are none, and the
 * specification has 405 for a server without that stream. The SDK would answer such a request with a
 * stream that stays empty and never ends (svc-062-03).
 */
export function answerNoServerStream(res: Response): void {
  res
    .status(405)
    .set('Allow', 'POST')
    .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
}
