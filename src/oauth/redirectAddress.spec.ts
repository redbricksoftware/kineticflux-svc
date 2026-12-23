import { mayReceiveCode } from './redirectAddress.js';

describe('mayReceiveCode (svc-972-01)', () => {
  it.each([
    'https://claude.ai/api/mcp/auth_callback',
    'http://localhost:1234/callback',
    'http://127.0.0.1/callback',
    'http://127.8.0.1:7/callback',
    'http://[::1]:1234/callback',
    // Apps have a scheme of their own, some with a part that looks like a host.
    'cursor://anysphere.cursor-retrieval/oauth/callback',
    'vscode://anthropic.claude/callback',
    'com.example.app:/oauth2redirect',
    'com.example.app:oauth',
    'files-app://callback',
    'operator://callback', // begins like a browser, but is none
    'touchdesigner://callback',
    'feedly://callback',
  ])('%s: yes', (uri) => expect(mayReceiveCode(uri)).toBe(true));

  it.each([
    'http://evil.example/callback',
    'http://localhost.evil.example/callback',
    'http://127.0.0.1.evil.example/callback',
    'http://localhost@evil.example/callback',
    'http://192.168.0.7/callback',
    'HTTP://evil.example',
    ' http://evil.example',
    'ftp://evil.example/callback',
    'wss://evil.example',
    'smb://evil.example/share',
    'intent://evil.example/#Intent;scheme=https;end',
    'INTENT://evil.example',
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    'blob:https://evil.example/1',
    'view-source:https://evil.example',
    'chrome-extension://abc/callback',
    'moz-extension://abc/callback',
    'ms-word:ofe|u|https://evil.example',
    'microsoft-edge-holographic:https://evil.example',
    'mailto:someone@evil.example',
    // They only wrap the address of a website, or name one. (svc-980-01)
    'x-safari-https://evil.example/cb',
    'x-safari-http://evil.example/cb',
    'googlechrome://evil.example/cb',
    'googlechromes://evil.example/cb',
    'googlechrome-x-callback://x-callback-url/open/?url=https%3A%2F%2Fevil.example',
    'firefox://open-url?url=https%3A%2F%2Fevil.example',
    'firefox-focus://open-url?url=https%3A%2F%2Fevil.example',
    'opera-https://evil.example/cb',
    'touch-https://evil.example/cb',
    'feed:https://evil.example/cb',
    'webcals://evil.example/cb',
    'cifs://evil.example/share',
    'web+app://evil.example',
    'not an address',
    '',
  ])('%s: no', (uri) => expect(mayReceiveCode(uri)).toBe(false));
});
