/**
 * `PUBLIC_URL`: the one address of an installation where web and svc are behind the same
 * web server, which passes `/api` on to svc. All the other settings that hold an address follow
 * from it. One that is set itself wins, so an installation with several addresses needs none of this.
 */
export const PUBLIC_URL_ENV = 'PUBLIC_URL';

/** Where the web server of the `web` image finds svc. */
export const API_PATH = '/api';

/** The vendors that people sign in to, by the setting with the address the vendor sends them back to. */
export const OAUTH_CALLBACK_VENDORS: Readonly<Record<string, string>> = {
  ADROLL_OAUTH_REDIRECT_URI: 'adroll',
  AIRTABLE_OAUTH_REDIRECT_URI: 'airtable',
  DOCUSIGN_OAUTH_REDIRECT_URI: 'docusign',
  GOOGLE_OAUTH_REDIRECT_URI: 'google',
  GUSTO_OAUTH_REDIRECT_URI: 'gusto',
  INTERCOM_OAUTH_REDIRECT_URI: 'intercom',
  JIRA_OAUTH_REDIRECT_URI: 'jira',
  LINEAR_OAUTH_REDIRECT_URI: 'linear',
  LINKEDIN_OAUTH_REDIRECT_URI: 'linkedin',
  MICROSOFT_OAUTH_DYNAMICS365_REDIRECT_URI: 'dynamics365',
  MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI: 'power-bi',
  MICROSOFT_OAUTH_REDIRECT_URI: 'm365',
  MONDAY_OAUTH_REDIRECT_URI: 'monday',
  NOTION_OAUTH_REDIRECT_URI: 'notion',
  OUTREACH_OAUTH_REDIRECT_URI: 'outreach',
  PINTEREST_OAUTH_REDIRECT_URI: 'pinterest',
  QUICKBOOKS_OAUTH_REDIRECT_URI: 'quickbooks',
  RINGCENTRAL_OAUTH_REDIRECT_URI: 'ringcentral',
  SHOPIFY_OAUTH_REDIRECT_URI: 'shopify',
  SLACK_OAUTH_REDIRECT_URI: 'slack',
  SQUARE_OAUTH_REDIRECT_URI: 'square',
  XERO_OAUTH_REDIRECT_URI: 'xero',
  ZENDESK_OAUTH_REDIRECT_URI: 'zendesk',
  ZOOM_OAUTH_REDIRECT_URI: 'zoom',
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Without a path, and without https only on this machine: sessions and secrets go over it. */
function originOf(publicUrl: string): string {
  const refuse = (why: string): Error => new Error(`FATAL: ${PUBLIC_URL_ENV} ${why} (got "${publicUrl}"). Set it to the address that people open in the browser, for example https://flows.example.com.`);
  if (!URL.canParse(publicUrl)) throw refuse('is not an address');
  const url = new URL(publicUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw refuse('must start with https://');
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw refuse('must be only the address of the server, with nothing after it');
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) throw refuse('must start with https://, because passwords are sent there. Only http://localhost goes without');
  return url.origin;
}

/** Fills in what follows from `PUBLIC_URL`. Blank counts as not set, as deployment files pass on empty variables. */
export function applyPublicUrl(env: NodeJS.ProcessEnv): void {
  const publicUrl = env[PUBLIC_URL_ENV]?.trim();
  if (!publicUrl) return;
  const origin = originOf(publicUrl);
  const api = `${origin}${API_PATH}`;
  const settings: Record<string, string> = { WEB_ORIGIN: origin, WEB_BASE_URL: origin, CORS_ALLOWED_ORIGINS: origin, PUBLIC_BASE_URL: api, SVC_PUBLIC_URL: api };
  for (const [name, vendor] of Object.entries(OAUTH_CALLBACK_VENDORS)) settings[name] = `${api}/connectors/${vendor}/oauth/callback`;
  for (const [name, value] of Object.entries(settings)) if (!env[name]?.trim()) env[name] = value;
}

/** Whether this installation is used at http://localhost, and says so in `PUBLIC_URL`. */
export function isOnThisMachineOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const publicUrl = env[PUBLIC_URL_ENV]?.trim();
  return !!publicUrl && URL.canParse(publicUrl) && new URL(publicUrl).protocol === 'http:' && isLoopbackHost(new URL(publicUrl).hostname);
}
