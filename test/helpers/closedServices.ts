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
  // The container has published its address by now, unless it was left out. Then no Vault is meant to answer.
  if (env.KF_E2E_VAULT === 'skip' || !env.VAULT_ADDR) env.VAULT_ADDR = 'http://127.0.0.1:9';
  if (env.KF_E2E_VAULT === 'skip') env.KF_VAULT_INIT_FILE = '/var/empty/kf-no-vault-init-file';
}

/** Reading and writing go to one server. Without this, who names another Postgres for the tests would still read from the one of `.env`. */
export function useOneDatabase(env: NodeJS.ProcessEnv): void {
  for (const name of ['HOST', 'PORT', 'USER', 'PASSWORD']) {
    const value = env[`DB_${name}`];
    if (value === undefined) delete env[`DB_READ_${name}`];
    else env[`DB_READ_${name}`] = value;
  }
}
