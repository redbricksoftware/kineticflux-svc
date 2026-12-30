/** The unit tests need no service, so every address leads nowhere, whatever the shell has. */
import { useClosedServices, useOneDatabase } from './helpers/closedServices.js';
import { setRedisUrl } from './helpers/testRedis.js';

process.env.KF_E2E_VAULT = 'skip';
useClosedServices(process.env);
setRedisUrl(process.env, 'redis://127.0.0.1:9');
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '9';
useOneDatabase(process.env);

// Without them both follow the memory of the machine that runs the tests.
process.env.TRIGGER_POLL_CONCURRENCY = '10';
process.env.TRIGGER_POLL_ORG_CONCURRENCY = '4';
