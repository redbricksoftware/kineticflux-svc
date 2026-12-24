import { hideWebhookAddress } from './hideWebhookAddress.js';

describe('hideWebhookAddress (svc-122-05)', () => {
  const URL = "https://us%40er:pass-word@hooks.example.com/hooks/T0k3nABCDEFG/a%20b?key=q-secret&n=1&next=it's";
  it.each([
    ['the whole address', `no route for ${URL}`, 'no route for [REDACTED]'],
    ['the page of Express', '<pre>Cannot POST /hooks/T0k3nABCDEFG/a%20b</pre>', '<pre>Cannot POST [REDACTED]</pre>'],
    ['the query in a page', '<p>/hooks/T0k3nABCDEFG/a%20b?key=q-secret&amp;n=1&amp;next=it&#39;s</p>', '<p>[REDACTED]</p>'],
    ['the decoded path', 'POST "/hooks/T0k3nABCDEFG/a b" 404', 'POST "[REDACTED]" 404'],
    ['the path in JSON', '{"path":"\\/hooks\\/T0k3nABCDEFG\\/a%20b"}', '{"path":"[REDACTED]"}'],
    ['the path in another address', 'back=%2Fhooks%2FT0k3nABCDEFG%2Fa%20b.', 'back=[REDACTED].'],
    ['a value of the query', 'key q-secret is unknown', 'key [REDACTED] is unknown'],
    ['the token of the path', 'unknown hook T0k3nABCDEFG', 'unknown hook [REDACTED]'],
    ['the name and the password', 'us@er / pass-word', '[REDACTED] / [REDACTED]'],
  ])('hides %s', (_what, text, shown) => expect(hideWebhookAddress(text, URL)).toBe(shown));

  it('leaves the rest, the host too', () => {
    const text = '{"error":"hooks.example.com is busy, n=1"}';
    expect(hideWebhookAddress(text, URL)).toBe(text);
    expect(hideWebhookAddress('a / b', 'https://example.com/')).toBe('a / b');
    expect(hideWebhookAddress('a not-an-address b', 'not-an-address')).toBe('a [REDACTED] b');
  });
});
