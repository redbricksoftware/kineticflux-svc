import { isTransientMintError, TransientMintError } from './mintErrorClassifier.js';

describe('isTransientMintError (M16)', () => {
  it('treats network-unreachable failures as transient', () => {
    expect(isTransientMintError(new Error('Unable to reach Marketo identity endpoint: getaddrinfo ENOTFOUND'))).toBe(true);
  });

  it('treats upstream 5xx as transient', () => {
    expect(isTransientMintError(new Error('Marketo token endpoint returned HTTP 503: service unavailable'))).toBe(true);
    expect(isTransientMintError(new Error('SFMC token endpoint returned HTTP 500'))).toBe(true);
  });

  it('treats common transport error codes as transient', () => {
    expect(isTransientMintError(new Error('connect ETIMEDOUT 10.0.0.1:443'))).toBe(true);
    expect(isTransientMintError(new Error('socket hang up ECONNRESET'))).toBe(true);
    expect(isTransientMintError(new Error('request timeout after 30000ms'))).toBe(true);
  });

  it('treats 4xx invalid-credential failures as NON-transient', () => {
    expect(isTransientMintError(new Error('Marketo token endpoint returned HTTP 401 (invalid_client)'))).toBe(false);
    expect(isTransientMintError(new Error('PayPal token endpoint returned HTTP 400: invalid_grant'))).toBe(false);
  });

  it('treats config/validation failures as NON-transient', () => {
    expect(isTransientMintError(new Error('Marketo munchkinId "bad" is not valid.'))).toBe(false);
    expect(isTransientMintError(new Error('Marketo token response missing access_token'))).toBe(false);
  });

  it('handles non-Error throwables', () => {
    expect(isTransientMintError('Unable to reach host')).toBe(true);
    expect(isTransientMintError('nope')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // SVC-QUAL-004 — typed transient signal, independent of message wording
  // ---------------------------------------------------------------------------

  it('treats TransientMintError as transient regardless of message content (typed signal, not regex)', () => {
    expect(isTransientMintError(new TransientMintError('this message matches NONE of the regex sentinels'))).toBe(true);
  });

  it('regression: the exact Coupa 5xx message (pre-fix) would have failed the regex — TransientMintError closes the gap', () => {
    const coupaMessage = 'Cannot reach Coupa at instance "acme" — verify the instance subdomain and try again.';
    // The message alone (a plain Error) does NOT match any sentinel — this is
    // exactly the bug the typed signal fixes.
    expect(isTransientMintError(new Error(coupaMessage))).toBe(false);
    // Thrown as TransientMintError, it's correctly classified transient.
    expect(isTransientMintError(new TransientMintError(coupaMessage))).toBe(true);
  });

  it('regression: the exact OneLogin 5xx message (pre-fix) would have failed the regex — TransientMintError closes the gap', () => {
    const oneloginMessage = 'Cannot reach OneLogin at subdomain "acme" — verify the subdomain and try again.';
    expect(isTransientMintError(new Error(oneloginMessage))).toBe(false);
    expect(isTransientMintError(new TransientMintError(oneloginMessage))).toBe(true);
  });
});
