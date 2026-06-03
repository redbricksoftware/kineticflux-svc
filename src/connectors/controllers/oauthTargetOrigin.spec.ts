import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { buildOauthCloseHtml, resolveOauthTargetOrigin, sanitizeOauthError } from './oauthTargetOrigin.js';

const LS = String.fromCharCode(0x2028); // U+2028 LINE SEPARATOR
const PS = String.fromCharCode(0x2029); // U+2029 PARAGRAPH SEPARATOR

describe('resolveOauthTargetOrigin', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  it('returns WEB_ORIGIN when set', () => {
    process.env = { ...orig, WEB_ORIGIN: 'https://app.kineticflux.io' };
    expect(resolveOauthTargetOrigin()).toBe('https://app.kineticflux.io');
  });

  it('falls back to localhost in dev when WEB_ORIGIN is unset', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.WEB_ORIGIN;
    expect(resolveOauthTargetOrigin()).toBe('http://localhost:5173');
  });

  it('falls back to localhost in dev when WEB_ORIGIN is literally "*"', () => {
    process.env = { ...orig, NODE_ENV: 'development', WEB_ORIGIN: '*' };
    expect(resolveOauthTargetOrigin()).toBe('http://localhost:5173');
  });

  it('throws in production when WEB_ORIGIN is unset (boot assertion should have caught it)', () => {
    process.env = { ...orig, NODE_ENV: 'production' };
    delete process.env.WEB_ORIGIN;
    expect(() => resolveOauthTargetOrigin()).toThrow(/WEB_ORIGIN must be set/);
  });

  it('throws in production when WEB_ORIGIN is "*"', () => {
    process.env = { ...orig, NODE_ENV: 'production', WEB_ORIGIN: '*' };
    expect(() => resolveOauthTargetOrigin()).toThrow(/WEB_ORIGIN must be set/);
  });

  it('never returns "*" in any environment', () => {
    process.env = { ...orig, NODE_ENV: 'development', WEB_ORIGIN: '*' };
    expect(resolveOauthTargetOrigin()).not.toBe('*');
    process.env = { ...orig, NODE_ENV: 'test' };
    delete process.env.WEB_ORIGIN;
    expect(resolveOauthTargetOrigin()).not.toBe('*');
  });
});

describe('buildOauthCloseHtml — XSS / postMessage-injection safety', () => {
  const orig = process.env;
  beforeEach(() => {
    process.env = { ...orig, NODE_ENV: 'test' };
    delete process.env.WEB_ORIGIN;
  });
  afterEach(() => {
    process.env = orig;
  });

  it('escapes a </script><img onerror> payload in an extra field (no breakout, no raw markup)', () => {
    const html = buildOauthCloseHtml('slack-oauth', { ok: true, instanceId: 'ci' }, { workspaceName: '</script><img src=x onerror=alert(1)>' }, 'Slack');
    // Raw breakout / injection sequences must NOT appear verbatim.
    expect(html).not.toContain('</script><img');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    // They are present only in \uXXXX-escaped form.
    expect(html).toContain('\\u003C/script\\u003E');
    expect(html).toContain('onerror=alert(1)\\u003E');
  });

  it('escapes a crafted vendor/messageType so it cannot break out', () => {
    const html = buildOauthCloseHtml('</script><script>alert(1)</script>', { ok: false, message: 'x' }, undefined, 'X');
    expect(html).not.toContain('</script><script>alert(1)</script>');
    expect(html).toContain('\\u003C/script\\u003E\\u003Cscript\\u003E');
  });

  it('escapes a </script> + <img> + U+2028 payload in the failure message', () => {
    const html = buildOauthCloseHtml('x-oauth', { ok: false, message: `</script><img>${LS}${PS}` }, undefined, 'X');
    expect(html).not.toContain('</script><img>');
    // The two JS-illegal line terminators must be escaped, not left raw inside
    // the inline script's string literal.
    expect(html).not.toContain(LS);
    expect(html).not.toContain(PS);
    expect(html).toContain('\\u2028');
    expect(html).toContain('\\u2029');
  });

  it('round-trips the escaped payload back to the exact original object at JS runtime', () => {
    const html = buildOauthCloseHtml('slack-oauth', { ok: true, instanceId: 'ci' }, { workspaceName: '</script><img>' }, 'Slack');
    const match = html.match(/postMessage\((\{[\s\S]*?\}), "http/);
    expect(match).toBeTruthy();
    // The escaped literal must still parse (in a JS string context) to the
    // original value — escaping changes the bytes on the wire, not the value.
    const parsed = eval('(' + match![1] + ')') as { type: string; ok: boolean; instanceId: string; workspaceName: string };
    expect(parsed).toEqual({ type: 'slack-oauth', ok: true, instanceId: 'ci', workspaceName: '</script><img>' });
  });

  it('targets the validated allowlisted origin (WEB_ORIGIN), never "*"', () => {
    process.env.WEB_ORIGIN = 'https://app.example.com';
    const html = buildOauthCloseHtml('x-oauth', { ok: true, instanceId: 'ci' }, undefined, 'X');
    expect(html).toContain('"https://app.example.com"');
    expect(html).not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
  });

  it('falls back to the dev origin (never "*") when WEB_ORIGIN is unset', () => {
    const html = buildOauthCloseHtml('x-oauth', { ok: true, instanceId: 'ci' }, undefined, 'X');
    expect(html).toContain('"http://localhost:5173"');
    expect(html).not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
  });

  it('does not include extra fields on a failure payload', () => {
    const html = buildOauthCloseHtml('x-oauth', { ok: false, message: 'nope' }, { workspaceName: 'leak' }, 'X');
    expect(html).not.toContain('workspaceName');
    expect(html).toContain('"ok":false');
  });
});

describe('sanitizeOauthError — controlled-vs-uncontrolled', () => {
  it('returns the message for our own HttpException (BadRequestException with curated message)', () => {
    expect(sanitizeOauthError(new BadRequestException({ code: 'X', message: 'curated user-facing message' }))).toBe('curated user-facing message');
  });

  it('returns the message for a ServiceUnavailableException', () => {
    expect(sanitizeOauthError(new ServiceUnavailableException({ code: 'Y', message: 'deployment not configured' }))).toBe('deployment not configured');
  });

  it('returns "OAuth failed." for a generic Error (hides the internal message)', () => {
    expect(sanitizeOauthError(new Error('internal stack/upstream detail'))).toBe('OAuth failed.');
  });

  it('returns "OAuth failed." for a TypeError (e.g. a raw fetch failure)', () => {
    expect(sanitizeOauthError(new TypeError('fetch failed'))).toBe('OAuth failed.');
  });

  it('returns "OAuth failed." for a non-Error throw (string)', () => {
    expect(sanitizeOauthError('a thrown string')).toBe('OAuth failed.');
  });

  it('falls back to "OAuth failed." when an HttpException has no usable message', () => {
    // A code-only payload yields the framework default "Bad Request Exception";
    // it is still an HttpException so the message surfaces — but an empty
    // message must not produce an empty close-page string.
    const empty = new HttpException('', 400);
    expect(sanitizeOauthError(empty)).toBe('OAuth failed.');
  });
});
