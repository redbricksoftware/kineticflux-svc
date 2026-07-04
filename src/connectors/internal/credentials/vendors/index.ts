import type { MaterialiserEntry } from '../context.js';
import { s3Entries } from './s3.credentials.js';
import { slackEntries } from './slack.credentials.js';
import { discordEntries } from './discord.credentials.js';
import { sendgridEntries } from './sendgrid.credentials.js';
import { smtpEntries } from './smtp.credentials.js';
import { twilioEntries } from './twilio.credentials.js';
import { awsEntries } from './aws.credentials.js';
import { adrollEntries } from './adroll.credentials.js';
import { airtableEntries } from './airtable.credentials.js';
import { githubEntries } from './github.credentials.js';
import { intercomEntries } from './intercom.credentials.js';
import { linearEntries } from './linear.credentials.js';
import { linkedinEntries } from './linkedin.credentials.js';
import { notionEntries } from './notion.credentials.js';
import { pinterestEntries } from './pinterest.credentials.js';
import { ringcentralEntries } from './ringcentral.credentials.js';
import { shopifyEntries } from './shopify.credentials.js';
import { zendeskEntries } from './zendesk.credentials.js';

/** Every vendor file's entries, aggregated. Order is irrelevant — the registry is keyed. */
export const ALL_MATERIALISER_ENTRIES: readonly MaterialiserEntry[] = [
  ...s3Entries,
  ...slackEntries,
  ...discordEntries,
  ...sendgridEntries,
  ...smtpEntries,
  ...twilioEntries,
  ...awsEntries,
  ...adrollEntries,
  ...airtableEntries,
  ...githubEntries,
  ...intercomEntries,
  ...linearEntries,
  ...linkedinEntries,
  ...notionEntries,
  ...pinterestEntries,
  ...ringcentralEntries,
  ...shopifyEntries,
  ...zendeskEntries,
];
