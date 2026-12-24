import { assertRedisGiven, postgresOfTests } from './global-setup-vault.js';
import { useClosedServices, useOneDatabase } from './helpers/closedServices.js';

/** As a standard `.env` has them. */
const DEV = { TOKEN_SVC_BASE_URL: 'http://localhost:3001', EVAL_SVC_BASE_URL: 'http://localhost:3002', TOKEN_SVC_CALLBACK_BASE_URL: 'http://localhost:3000', SVC_INTERNAL_URL: 'http://localhost:3000' };

describe('the services beside svc in the tests (svc-952-04)', () => {
  it('are not those of the developer, whatever .env says', () => {
    const env: NodeJS.ProcessEnv = { ...DEV };
    useClosedServices(env);
    for (const name of Object.keys(DEV)) {
      expect(env[name]).toMatch(/^http:\/\/([a-z-]+\.invalid|127\.0\.0\.1:9)$/);
      expect(process.env[name]).toBe(env[name]);
    }
  });

  it('do not include svc on its own port, which the health page asks', () => {
    const env: NodeJS.ProcessEnv = { PORT: '3000' };
    useClosedServices(env);
    expect(env.PORT).toBe('9');
    expect(process.env.PORT).toBe('9');
  });

  it('do not include the Vault of the developer when the container is left out, whatever .env says', () => {
    for (const given of [{}, { VAULT_ADDR: 'http://127.0.0.1:8200' }]) {
      const env: NodeJS.ProcessEnv = { KF_E2E_VAULT: 'skip', ...given };
      useClosedServices(env);
      expect(env).toMatchObject({ VAULT_ADDR: 'http://127.0.0.1:9', KF_VAULT_INIT_FILE: '/var/empty/kf-no-vault-init-file' });
    }
    const env: NodeJS.ProcessEnv = {};
    useClosedServices(env);
    expect(env.VAULT_ADDR).toBe('http://127.0.0.1:9');
  });

  it('leave the Vault container its address', () => {
    const env: NodeJS.ProcessEnv = { VAULT_ADDR: 'http://127.0.0.1:55001' };
    useClosedServices(env);
    expect(env.VAULT_ADDR).toBe('http://127.0.0.1:55001');
  });

  it('do not include a Postgres that nobody has named', () => {
    for (const env of [{}, { DB_HOST: 'localhost' }, { DB_PORT: '5432' }]) expect(() => postgresOfTests(env)).toThrow(/DB_HOST and DB_PORT/);
    expect(postgresOfTests({ DB_HOST: 'db', DB_PORT: '55001' })).toMatchObject({ host: 'db', port: 55001 });
  });

  it('do not include a Redis that nobody has named, except in CI', () => {
    expect(() => assertRedisGiven({ REDIS_HOST: 'redis', REDIS_PORT: '55002' })).toThrow(/REDIS_URL/);
    for (const env of [{ REDIS_URL: 'redis://redis:55002' }, { CI: 'true' }]) expect(() => assertRedisGiven(env)).not.toThrow();
  });

  it('do not include the Postgres of .env for reading when another one is given', () => {
    const env: NodeJS.ProcessEnv = { DB_HOST: 'db', DB_PORT: '55001', DB_USER: 'u', DB_PASSWORD: 'p', DB_READ_HOST: 'localhost', DB_READ_PORT: '5432' };
    useOneDatabase(env);
    expect(env).toMatchObject({ DB_READ_HOST: 'db', DB_READ_PORT: '55001', DB_READ_USER: 'u', DB_READ_PASSWORD: 'p' });
  });
});
