import { execFileSync } from 'node:child_process';
import { applyPublicUrl, isOnThisMachineOnly } from './publicUrl.js';

const from = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  applyPublicUrl(env);
  return env;
};

describe('PUBLIC_URL', () => {
  it('fills in every address that follows from it', () => {
    expect(from({ PUBLIC_URL: 'https://flows.example.com/' })).toMatchObject({
      WEB_ORIGIN: 'https://flows.example.com',
      WEB_BASE_URL: 'https://flows.example.com',
      CORS_ALLOWED_ORIGINS: 'https://flows.example.com',
      PUBLIC_BASE_URL: 'https://flows.example.com/api',
      SVC_PUBLIC_URL: 'https://flows.example.com/api',
      SLACK_OAUTH_REDIRECT_URI: 'https://flows.example.com/api/connectors/slack/oauth/callback',
      MICROSOFT_OAUTH_REDIRECT_URI: 'https://flows.example.com/api/connectors/m365/oauth/callback',
    });
  });

  it('sets every address for signing in to another app that svc reads', () => {
    const names = execFileSync('git', ['grep', '-hoE', '[A-Z][A-Z0-9_]*_OAUTH[A-Z0-9_]*_REDIRECT_URI', '--', 'src', ':!*spec.ts', ':!src/shared/config/publicUrl.ts'], { encoding: 'utf8' }).trim().split('\n');
    const env = from({ PUBLIC_URL: 'https://flows.example.com' });
    expect(names.length).toBeGreaterThan(20);
    expect([...new Set(names)].filter((name) => !env[name])).toEqual([]);
  });

  it('leaves alone what is set itself, and everything when it is not set', () => {
    expect(from({ PUBLIC_URL: 'https://flows.example.com', WEB_ORIGIN: 'https://other.example.com', WEB_BASE_URL: ' ' })).toMatchObject({ WEB_ORIGIN: 'https://other.example.com', WEB_BASE_URL: 'https://flows.example.com' });
    expect(from({ PUBLIC_URL: '' })).toEqual({ PUBLIC_URL: '' });
  });

  it.each(['flows.example.com', 'ftp://flows.example.com', 'https://flows.example.com/app', 'https://flows.example.com/?a', 'https://a:b@flows.example.com', 'http://flows.example.com', 'http://192.168.1.5:8080'])(
    'refuses %s and says what to do',
    (url) => {
      expect(() => from({ PUBLIC_URL: url })).toThrow(/FATAL: PUBLIC_URL .*for example https:\/\/flows\.example\.com/);
    },
  );

  it('takes http only for this machine', () => {
    expect(from({ PUBLIC_URL: 'http://localhost:8080' }).WEB_ORIGIN).toBe('http://localhost:8080');
    expect(isOnThisMachineOnly({ PUBLIC_URL: 'http://localhost:8080' })).toBe(true);
    for (const url of [undefined, '', 'https://localhost', 'http://localhost.example.com', 'https://flows.example.com']) expect(isOnThisMachineOnly({ PUBLIC_URL: url })).toBe(false);
  });
});
