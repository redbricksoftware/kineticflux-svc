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
import { apiKeyEntries } from './api-key.credentials.js';
import { jobviteEntries } from './jobvite.credentials.js';
import { trelloEntries } from './trello.credentials.js';
import { copperEntries } from './copper.credentials.js';
import { connectwiseEntries } from './connectwise.credentials.js';
import { contentfulEntries } from './contentful.credentials.js';
import { sentryEntries } from './sentry.credentials.js';
import { splunkEntries } from './splunk.credentials.js';
import { zohoEntries } from './zoho.credentials.js';
import { woocommerceEntries } from './woocommerce.credentials.js';
import { salesforceEntries } from './salesforce.credentials.js';
import { sftpEntries } from './sftp.credentials.js';
import { azureEntries } from './azure.credentials.js';
import { mongodbEntries } from './mongodb.credentials.js';
import { sqlDatabasesEntries } from './sql-databases.credentials.js';
import { snowflakeEntries } from './snowflake.credentials.js';
import { databricksEntries } from './databricks.credentials.js';
import { redisEntries } from './redis.credentials.js';
import { rabbitmqEntries } from './rabbitmq.credentials.js';
import { kafkaEntries } from './kafka.credentials.js';
import { ldapEntries } from './ldap.credentials.js';
import { googleEntries } from './google.credentials.js';
import { microsoftEntries } from './microsoft.credentials.js';
import { jiraEntries } from './jira.credentials.js';
import { xeroEntries } from './xero.credentials.js';
import { quickbooksEntries } from './quickbooks.credentials.js';
import { zoomEntries } from './zoom.credentials.js';
import { marketoEntries } from './marketo.credentials.js';
import { paypalEntries } from './paypal.credentials.js';
import { sfmcEntries } from './sfmc.credentials.js';
import { paylocityEntries } from './paylocity.credentials.js';
import { cventEntries } from './cvent.credentials.js';
import { coupaEntries } from './coupa.credentials.js';
import { domoEntries } from './domo.credentials.js';
import { sugarcrmEntries } from './sugarcrm.credentials.js';
import { zoominfoEntries } from './zoominfo.credentials.js';
import { anaplanEntries } from './anaplan.credentials.js';
import { oneloginEntries } from './onelogin.credentials.js';
// generic-http.credentials.ts exports its 4 materialise functions directly —
// NOT spread into ALL_MATERIALISER_ENTRIES. The facade imports and calls them
// directly for the vendor==='generic_http' dispatch branch (which precedes the
// registry lookup in the old service and continues to do so after cutover).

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
  ...apiKeyEntries,
  ...jobviteEntries,
  ...trelloEntries,
  ...copperEntries,
  ...connectwiseEntries,
  ...contentfulEntries,
  ...sentryEntries,
  ...splunkEntries,
  ...zohoEntries,
  ...woocommerceEntries,
  ...salesforceEntries,
  ...sftpEntries,
  ...azureEntries,
  ...mongodbEntries,
  ...sqlDatabasesEntries,
  ...snowflakeEntries,
  ...databricksEntries,
  ...redisEntries,
  ...rabbitmqEntries,
  ...kafkaEntries,
  ...ldapEntries,
  ...googleEntries,
  ...microsoftEntries,
  ...jiraEntries,
  ...xeroEntries,
  ...quickbooksEntries,
  ...zoomEntries,
  ...marketoEntries,
  ...paypalEntries,
  ...sfmcEntries,
  ...paylocityEntries,
  ...cventEntries,
  ...coupaEntries,
  ...domoEntries,
  ...sugarcrmEntries,
  ...zoominfoEntries,
  ...anaplanEntries,
  ...oneloginEntries,
];
