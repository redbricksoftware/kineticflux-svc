import type { MaterialiserEntry } from '../context.js';
import { s3Entries } from './s3.credentials.js';

/** Every vendor file's entries, aggregated. Order is irrelevant — the registry is keyed. */
export const ALL_MATERIALISER_ENTRIES: readonly MaterialiserEntry[] = [...s3Entries];
