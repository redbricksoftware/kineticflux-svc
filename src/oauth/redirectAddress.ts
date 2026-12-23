/**
 * Schemes of the browser, of the network or of the operating system. No app has its own
 * sign-in on one, and such an address may well lead to a server. The consent page has the
 * same list: web, src/pages/OAuthConsentPage/destination.ts.
 */
const NOT_AN_APP = new RegExp(
  `^(${[
    'https?|wss?|ftps?|sftp|tftp|gopher|nntp|news|telnet|ssh|ldaps?|smb|cifs|nfs|afp|webdavs?|davs?|rtsp|rtmp|mms|ircs?|git|svn|magnet|ipfs|ipns',
    'blob|data|javascript|vbscript|file|filesystem|about|view-source|content|resource|jar|cid|mid|urn',
    'chrome(-.+)?|devtools|edge|brave|opera(-.+)?|moz-extension|safari-.+|microsoft-edge(-.+)?',
    'x-safari-.+|googlechromes?(-.+)?|firefox.*|touch-.+|onionhttps?|onionbrowsers?|yandexbrowser-open-url|ddgquicklink|vivaldi', // opens the address behind it in that browser
    'intent|android-app|market|itms(-.+)?|x-apple.+|ms-.+|search|search-ms|shell|res|hcp|mk|shortcuts|workflow',
    'mailto|tel|sms|smsto|sips?|facetime(-.+)?|callto|geo|webcals?|feed|xmpp',
    'web\\+.+|ext\\+.+', // handled by a website or an extension
  ].join('|')}):$`,
);

/** The whole host: `localhost.evil.example` is a host on the internet. */
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

/**
 * Whether an authorization code may be sent to this address: a website over https, this
 * computer, or the scheme of an app, such as `cursor://` or `com.example.app:/`.
 *
 * Anybody can register a client, with any address. (svc-972-01)
 */
export function mayReceiveCode(uri: string): boolean {
  const url = URL.parse(uri);
  if (!url) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.test(url.hostname);
  return !NOT_AN_APP.test(url.protocol);
}
