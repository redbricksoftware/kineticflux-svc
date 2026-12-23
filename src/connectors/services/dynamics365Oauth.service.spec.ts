import { Dynamics365OauthService } from './dynamics365Oauth.service.js';

/** runner-226-04: this host gets the Dataverse token later, and customers of Microsoft can own names under dynamics.com. */
describe('Dynamics365OauthService: which hosts are a Dataverse environment', () => {
  const NAMES = ['MICROSOFT_OAUTH_CLIENT_ID', 'MICROSOFT_OAUTH_CLIENT_SECRET', 'MICROSOFT_OAUTH_STATE_SECRET', 'MICROSOFT_OAUTH_REDIRECT_URI'];
  const before = NAMES.map((name) => process.env[name]);
  beforeAll(() => {
    for (const name of NAMES) process.env[name] = name.endsWith('URI') ? 'https://app.example.com/cb' : 'canary-0123456789abcdef0123456789abcdef';
  });
  afterAll(() => {
    NAMES.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  });

  const start = (url: string): string => new Dynamics365OauthService({} as never, {} as never, {} as never, {} as never).buildAuthorizeUrl('org', 'user', url);

  it.each([
    'https://dynamicsax7aoscontoso.cloud.dynamics.com',
    'https://org.crm.cloud.dynamics.com',
    'https://a.b.crm.dynamics.com',
    'https://org.dynamics.com',
    'https://org.crmx.dynamics.com',
    'https://attacker.example?x=.crm.dynamics.com',
    'https://attacker.example#.crm.dynamics.com',
    'https://user@org.crm.dynamics.com',
    'http://org.crm.dynamics.com',
    'https://org.crm.dynamics.com.attacker.example',
  ])('refuses %s', (url) => {
    expect(() => start(url)).toThrow(/dataverseUrl must be/);
  });

  it.each([
    ['https://org.crm.dynamics.com', 'https://org.crm.dynamics.com'],
    ['https://my-org2.crm4.dynamics.com/', 'https://my-org2.crm4.dynamics.com'],
    ['https://Org.api.crm12.dynamics.com/api/data/v9.2', 'https://Org.api.crm12.dynamics.com'],
  ])('accepts %s', (url, scope) => {
    expect(new URL(start(url)).searchParams.get('scope')).toContain(`${scope}/.default`);
  });
});
