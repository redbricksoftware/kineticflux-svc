import type { MaterialiserEntry } from '../context.js';
import { s3Entries } from './s3.credentials.js';
import { slackEntries } from './slack.credentials.js';
import { discordEntries } from './discord.credentials.js';
import { sendgridEntries } from './sendgrid.credentials.js';
import { smtpEntries } from './smtp.credentials.js';
import { twilioEntries } from './twilio.credentials.js';
import { awsEntries } from './aws.credentials.js';

/** Every vendor file's entries, aggregated. Order is irrelevant — the registry is keyed. */
export const ALL_MATERIALISER_ENTRIES: readonly MaterialiserEntry[] = [...s3Entries, ...slackEntries, ...discordEntries, ...sendgridEntries, ...smtpEntries, ...twilioEntries, ...awsEntries];
