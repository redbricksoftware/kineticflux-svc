/**
 * Keeps the tests away from the services that the developer runs, whose `.env` is loaded
 * before this. So everything here is assigned, and not only filled in when it is missing.
 * Tests answer these with nock, or point them at a server of their own. (svc-952-04)
 */
export function useClosedServices(env: NodeJS.ProcessEnv): void {
  env.TOKEN_SVC_BASE_URL = 'http://token-svc.invalid';
  env.EVAL_SVC_BASE_URL = 'http://eval-svc.invalid';
  env.TOKEN_SVC_CALLBACK_BASE_URL = 'http://svc.invalid';
  // svc itself, for the runner, which goes to port 3000 when it is not set and takes plain HTTP on loopback only.
  env.SVC_INTERNAL_URL = 'http://127.0.0.1:9';
  // And for its own health probe, which asks port 3000 when this is not set.
  env.PORT = '9';
}
