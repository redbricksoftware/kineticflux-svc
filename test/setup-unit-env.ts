/** The unit tests need no service, so every address leads nowhere, whatever the shell has. */
import { useClosedServices, useOneDatabase } from './helpers/closedServices.js';
import { setRedisUrl } from './helpers/testRedis.js';

process.env.KF_E2E_VAULT = 'skip';
useClosedServices(process.env);
setRedisUrl(process.env, 'redis://127.0.0.1:9');
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '9';
useOneDatabase(process.env);
