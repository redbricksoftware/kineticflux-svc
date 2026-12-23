import { useClosedServices } from './helpers/closedServices.js';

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
});
