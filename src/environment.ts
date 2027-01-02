// The first import of main.ts: modules read settings while they load, so what follows from
// PUBLIC_URL must be there before any of them.
import { config as loadEnv } from 'dotenv';
import { applyPublicUrl } from './shared/config/publicUrl.js';

loadEnv({ quiet: true });
applyPublicUrl(process.env);
