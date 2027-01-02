import type { MaterialiserEntry } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { adpEntries } from './adp.credentials.js';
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
import { sftpEntries, sftpValidationEntries } from './sftp.credentials.js';
import { azureEntries } from './azure.credentials.js';
import { mongodbEntries } from './mongodb.credentials.js';
import { sqlDatabasesEntries, sqlDatabasesValidationEntries } from './sql-databases.credentials.js';
import { snowflakeEntries } from './snowflake.credentials.js';
import { databricksEntries } from './databricks.credentials.js';
import { redisEntries, redisValidationEntries } from './redis.credentials.js';
import { rabbitmqEntries, rabbitmqValidationEntries } from './rabbitmq.credentials.js';
import { kafkaEntries } from './kafka.credentials.js';
import { ldapEntries } from './ldap.credentials.js';
import { googleEntries } from './google.credentials.js';
import { microsoftEntries } from './microsoft.credentials.js';
import { jiraEntries } from './jira.credentials.js';
import { outreachEntries } from './outreach.credentials.js';
import { xeroEntries } from './xero.credentials.js';
import { quickbooksEntries } from './quickbooks.credentials.js';
import { zoomEntries } from './zoom.credentials.js';
import { marketoEntries, marketoValidationEntries } from './marketo.credentials.js';
import { paypalEntries, paypalValidationEntries } from './paypal.credentials.js';
import { sfmcEntries, sfmcValidationEntries } from './sfmc.credentials.js';
import { paylocityEntries, paylocityValidationEntries } from './paylocity.credentials.js';
import { cventEntries, cventValidationEntries } from './cvent.credentials.js';
import { coupaEntries, coupaValidationEntries } from './coupa.credentials.js';
import { domoEntries } from './domo.credentials.js';
import { sugarcrmEntries } from './sugarcrm.credentials.js';
import { zoominfoEntries } from './zoominfo.credentials.js';
import { anaplanEntries } from './anaplan.credentials.js';
import { oneloginEntries } from './onelogin.credentials.js';
import { yotpoEntries } from './yotpo.credentials.js';
import { shopwareEntries } from './shopware.credentials.js';
import { helpscoutEntries } from './helpscout.credentials.js';
import { zuoraEntries } from './zuora.credentials.js';
import { greenhouseEntries } from './greenhouse.credentials.js';
import { gustoEntries } from './gusto.credentials.js';
import { squareEntries } from './square.credentials.js';
import { mondayEntries } from './monday.credentials.js';
import { docusignEntries } from './docusign.credentials.js';
// generic-http.credentials.ts exports its 4 materialise functions directly —
// NOT spread into ALL_MATERIALISER_ENTRIES. The facade imports and calls them
// directly for the vendor==='generic_http' dispatch branch (which precedes the
// registry lookup in the old service and continues to do so after cutover).

/** Every vendor file's entries, aggregated. Order is irrelevant — the registry is keyed. */
export const ALL_MATERIALISER_ENTRIES: readonly MaterialiserEntry[] = [
  ...adpEntries,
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
  ...outreachEntries,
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
  ...yotpoEntries,
  ...shopwareEntries,
  ...helpscoutEntries,
  ...zuoraEntries,
  ...greenhouseEntries,
  ...gustoEntries,
  ...squareEntries,
  ...mondayEntries,
  ...docusignEntries,
];

/**
 * Vendor-file credential-validation entries whose arm deviates from the plain
 * boilerplate (a `postValidate` hook or a full-custom `validate`). Pure-boilerplate
 * arms live in `GENERIC_VALIDATION_ENTRIES` in credentialValidation.service.ts.
 * Order is irrelevant — the validation table is keyed by authType (duplicate-checked).
 */
export const ALL_VALIDATION_ENTRIES: readonly ValidationEntry[] = [
  ...sftpValidationEntries,
  ...sqlDatabasesValidationEntries,
  ...redisValidationEntries,
  ...rabbitmqValidationEntries,
  ...marketoValidationEntries,
  ...paypalValidationEntries,
  ...sfmcValidationEntries,
  ...paylocityValidationEntries,
  ...cventValidationEntries,
  ...coupaValidationEntries,
];
