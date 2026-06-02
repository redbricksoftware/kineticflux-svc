import { BadRequestException, Injectable, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { CredentialTestResponseDTO, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import { adpCredentialSchema, adpTestCredentials } from '@kineticflux/runner/dist/connectors/adp/index.js';
import { s3CredentialSchema, s3TestCredentials } from '@kineticflux/runner/dist/connectors/s3/index.js';
import { sftpCredentialSchema, sftpTestCredentials } from '@kineticflux/runner/dist/connectors/sftp/index.js';
import { stripeCredentialSchema, stripeTestCredentials } from '@kineticflux/runner/dist/connectors/stripe/index.js';
import { hubspotCredentialSchema, hubspotTestCredentials } from '@kineticflux/runner/dist/connectors/hubspot/index.js';
import { pipedriveCredentialSchema, pipedriveTestCredentials } from '@kineticflux/runner/dist/connectors/pipedrive/index.js';
import { calendlyCredentialSchema, calendlyTestCredentials } from '@kineticflux/runner/dist/connectors/calendly/index.js';
import { azureBlobCredentialSchema, azureBlobTestCredentials } from '@kineticflux/runner/dist/connectors/azure-blob/index.js';
import { salesforceCredentialSchema, salesforceTestCredentials } from '@kineticflux/runner/dist/connectors/salesforce/index.js';
import { anthropicCredentialSchema, anthropicTestCredentials } from '@kineticflux/runner/dist/connectors/anthropic/index.js';
import { openaiCredentialSchema, openaiTestCredentials } from '@kineticflux/runner/dist/connectors/openai/index.js';
import { ollamaCredentialSchema, ollamaTestCredentials } from '@kineticflux/runner/dist/connectors/ollama/index.js';
import { cohereCredentialSchema, cohereTestCredentials } from '@kineticflux/runner/dist/connectors/cohere/index.js';
import { deepgramCredentialSchema, deepgramTestCredentials } from '@kineticflux/runner/dist/connectors/deepgram/index.js';
import { elevenlabsCredentialSchema, elevenlabsTestCredentials } from '@kineticflux/runner/dist/connectors/elevenlabs/index.js';
import { twilioCredentialSchema, twilioTestCredentials } from '@kineticflux/runner/dist/connectors/twilio/index.js';
import { awsSnsCredentialSchema, awsSnsTestCredentials } from '@kineticflux/runner/dist/connectors/aws-sns/index.js';
import { discordCredentialSchema } from '@kineticflux/runner/dist/connectors/discord/index.js';
import { sendgridCredentialSchema, sendgridTestCredentials } from '@kineticflux/runner/dist/connectors/sendgrid/index.js';
import { smtpCredentialSchema, smtpTestCredentials } from '@kineticflux/runner/dist/connectors/smtp/index.js';
import { postgresCredentialSchema, postgresTestCredentials } from '@kineticflux/runner/dist/connectors/postgres/index.js';
import { mysqlCredentialSchema, mysqlTestCredentials } from '@kineticflux/runner/dist/connectors/mysql/index.js';
import { mssqlCredentialSchema, mssqlTestCredentials } from '@kineticflux/runner/dist/connectors/mssql/index.js';
import { googleCredentialSchema, googleTestCredentials } from '@kineticflux/runner/dist/connectors/google/index.js';
import { slackCredentialSchema, slackTestCredentials } from '@kineticflux/runner/dist/connectors/slack/index.js';
import { genericHttpCredentialSchema } from '@kineticflux/runner/dist/connectors/generic_http/index.js';
import { zendeskCredentialSchema, zendeskTestCredentials } from '@kineticflux/runner/dist/connectors/zendesk/index.js';
import { gcsCredentialSchema, gcsTestCredentials } from '@kineticflux/runner/dist/connectors/gcs/index.js';
import { bigqueryCredentialSchema, bigqueryTestCredentials } from '@kineticflux/runner/dist/connectors/bigquery/index.js';
import { githubCredentialSchema, githubTestCredentials } from '@kineticflux/runner/dist/connectors/github/index.js';
import { m365CredentialSchema, m365TestCredentials } from '@kineticflux/runner/dist/connectors/m365/index.js';
import { snowflakeCredentialSchema, snowflakeTestCredentials } from '@kineticflux/runner/dist/connectors/snowflake/index.js';
import { databricksCredentialSchema, databricksTestCredentials } from '@kineticflux/runner/dist/connectors/databricks/index.js';
import { sqsCredentialSchema, sqsTestCredentials } from '@kineticflux/runner/dist/connectors/sqs/index.js';
import { kafkaCredentialSchema, kafkaTestCredentials } from '@kineticflux/runner/dist/connectors/kafka/index.js';
import { pubsubCredentialSchema, pubsubTestCredentials } from '@kineticflux/runner/dist/connectors/pubsub/index.js';
import { airtableCredentialSchema, airtableTestCredentials } from '@kineticflux/runner/dist/connectors/airtable/index.js';
import { notionCredentialSchema, notionTestCredentials } from '@kineticflux/runner/dist/connectors/notion/index.js';
import { mcpCredentialSchema, mcpTestCredentials } from '@kineticflux/runner/dist/connectors/mcp/index.js';
import { intercomCredentialSchema, intercomTestCredentials } from '@kineticflux/runner/dist/connectors/intercom/index.js';
import { shopifyCredentialSchema, shopifyTestCredentials } from '@kineticflux/runner/dist/connectors/shopify/index.js';
import { jiraCredentialSchema, jiraTestCredentials } from '@kineticflux/runner/dist/connectors/jira/index.js';
import { linearCredentialSchema, linearTestCredentials } from '@kineticflux/runner/dist/connectors/linear/index.js';
import { redisStreamsCredentialSchema, redisStreamsTestCredentials } from '@kineticflux/runner/dist/connectors/redis-streams/index.js';
import { rabbitmqCredentialSchema, rabbitmqTestCredentials } from '@kineticflux/runner/dist/connectors/rabbitmq/index.js';
import { mistralCredentialSchema, mistralTestCredentials } from '@kineticflux/runner/dist/connectors/mistral/index.js';
import { geminiCredentialSchema, geminiTestCredentials } from '@kineticflux/runner/dist/connectors/gemini/index.js';
import { azureOpenaiCredentialSchema, azureOpenaiTestCredentials } from '@kineticflux/runner/dist/connectors/azure-openai/index.js';
import { awsBedrockCredentialSchema, awsBedrockTestCredentials } from '@kineticflux/runner/dist/connectors/aws-bedrock/index.js';
import { vertexAiCredentialSchema, vertexAiTestCredentials } from '@kineticflux/runner/dist/connectors/vertex-ai/index.js';
import { pineconeCredentialSchema, pineconeTestCredentials } from '@kineticflux/runner/dist/connectors/pinecone/index.js';
import { mailchimpCredentialSchema, mailchimpTestCredentials } from '@kineticflux/runner/dist/connectors/mailchimp/index.js';
import { klaviyoCredentialSchema, klaviyoTestCredentials } from '@kineticflux/runner/dist/connectors/klaviyo/index.js';
import { mailgunCredentialSchema, mailgunTestCredentials } from '@kineticflux/runner/dist/connectors/mailgun/index.js';
import { freshdeskCredentialSchema, freshdeskTestCredentials } from '@kineticflux/runner/dist/connectors/freshdesk/index.js';
import { bamboohrCredentialSchema, bamboohrTestCredentials } from '@kineticflux/runner/dist/connectors/bamboohr/index.js';
import { activecampaignCredentialSchema, activecampaignTestCredentials } from '@kineticflux/runner/dist/connectors/activecampaign/index.js';
import { datadogCredentialSchema, datadogTestCredentials } from '@kineticflux/runner/dist/connectors/datadog/index.js';
import { oktaCredentialSchema, oktaTestCredentials } from '@kineticflux/runner/dist/connectors/okta/index.js';
import { mongodbCredentialSchema, mongodbTestCredentials } from '@kineticflux/runner/dist/connectors/mongodb/index.js';
import { dropboxCredentialSchema, dropboxTestCredentials } from '@kineticflux/runner/dist/connectors/dropbox/index.js';
import { asanaCredentialSchema, asanaTestCredentials } from '@kineticflux/runner/dist/connectors/asana/index.js';
import { confluenceCredentialSchema, confluenceTestCredentials } from '@kineticflux/runner/dist/connectors/confluence/index.js';
import { awsLambdaCredentialSchema, awsLambdaTestCredentials } from '@kineticflux/runner/dist/connectors/aws-lambda/index.js';
import { surveymonkeyCredentialSchema, surveymonkeyTestCredentials } from '@kineticflux/runner/dist/connectors/surveymonkey/index.js';
import { boxCredentialSchema, boxTestCredentials } from '@kineticflux/runner/dist/connectors/box/index.js';
import { servicenowCredentialSchema, servicenowTestCredentials } from '@kineticflux/runner/dist/connectors/servicenow/index.js';
import { trelloCredentialSchema, trelloTestCredentials } from '@kineticflux/runner/dist/connectors/trello/index.js';
import { docusignCredentialSchema, docusignTestCredentials } from '@kineticflux/runner/dist/connectors/docusign/index.js';
import { smartsheetCredentialSchema, smartsheetTestCredentials } from '@kineticflux/runner/dist/connectors/smartsheet/index.js';
import { iterableCredentialSchema, iterableTestCredentials } from '@kineticflux/runner/dist/connectors/iterable/index.js';
import { salesloftCredentialSchema, salesloftTestCredentials } from '@kineticflux/runner/dist/connectors/salesloft/index.js';
import { zuoraCredentialSchema, zuoraTestCredentials } from '@kineticflux/runner/dist/connectors/zuora/index.js';
import { zohoDeskCredentialSchema, zohoDeskTestCredentials } from '@kineticflux/runner/dist/connectors/zoho-desk/index.js';
import { chargebeeCredentialSchema, chargebeeTestCredentials } from '@kineticflux/runner/dist/connectors/chargebee/index.js';
import { facebookCredentialSchema, facebookTestCredentials } from '@kineticflux/runner/dist/connectors/facebook/index.js';
import { instagramCredentialSchema, instagramTestCredentials } from '@kineticflux/runner/dist/connectors/instagram/index.js';
import { harvestCredentialSchema, harvestTestCredentials } from '@kineticflux/runner/dist/connectors/harvest/index.js';
import { pagerdutyCredentialSchema, pagerdutyTestCredentials } from '@kineticflux/runner/dist/connectors/pagerduty/index.js';
import { clickupCredentialSchema, clickupTestCredentials } from '@kineticflux/runner/dist/connectors/clickup/index.js';
import { eventbriteCredentialSchema, eventbriteTestCredentials } from '@kineticflux/runner/dist/connectors/eventbrite/index.js';
import { wrikeCredentialSchema, wrikeTestCredentials } from '@kineticflux/runner/dist/connectors/wrike/index.js';
import { typeformCredentialSchema, typeformTestCredentials } from '@kineticflux/runner/dist/connectors/typeform/index.js';
import { mixpanelCredentialSchema, mixpanelTestCredentials } from '@kineticflux/runner/dist/connectors/mixpanel/index.js';
import { clearbitCredentialSchema, clearbitTestCredentials } from '@kineticflux/runner/dist/connectors/clearbit/index.js';
import { driftCredentialSchema, driftTestCredentials } from '@kineticflux/runner/dist/connectors/drift/index.js';
import { bigcommerceCredentialSchema, bigcommerceTestCredentials } from '@kineticflux/runner/dist/connectors/bigcommerce/index.js';
import { amplitudeCredentialSchema, amplitudeTestCredentials } from '@kineticflux/runner/dist/connectors/amplitude/index.js';
import { segmentCredentialSchema, segmentTestCredentials } from '@kineticflux/runner/dist/connectors/segment/index.js';
import { freshserviceCredentialSchema, freshserviceTestCredentials } from '@kineticflux/runner/dist/connectors/freshservice/index.js';
import { auth0CredentialSchema, auth0TestCredentials } from '@kineticflux/runner/dist/connectors/auth0/index.js';
import { newrelicCredentialSchema, newrelicTestCredentials } from '@kineticflux/runner/dist/connectors/newrelic/index.js';
import { greenhouseCredentialSchema, greenhouseTestCredentials } from '@kineticflux/runner/dist/connectors/greenhouse/index.js';
import { bitbucketCredentialSchema, bitbucketTestCredentials } from '@kineticflux/runner/dist/connectors/bitbucket/index.js';
import { gitlabCredentialSchema, gitlabTestCredentials } from '@kineticflux/runner/dist/connectors/gitlab/index.js';
import { zohoCrmCredentialSchema, zohoCrmTestCredentials } from '@kineticflux/runner/dist/connectors/zoho-crm/index.js';
import { woocommerceCredentialSchema, woocommerceTestCredentials } from '@kineticflux/runner/dist/connectors/woocommerce/index.js';
import { outreachCredentialSchema, outreachTestCredentials } from '@kineticflux/runner/dist/connectors/outreach/index.js';
import { pandadocCredentialSchema, pandadocTestCredentials } from '@kineticflux/runner/dist/connectors/pandadoc/index.js';
import { recurlyCredentialSchema, recurlyTestCredentials } from '@kineticflux/runner/dist/connectors/recurly/index.js';
import { campaignMonitorCredentialSchema, campaignMonitorTestCredentials } from '@kineticflux/runner/dist/connectors/campaign-monitor/index.js';
import { helpscoutCredentialSchema, helpscoutTestCredentials } from '@kineticflux/runner/dist/connectors/helpscout/index.js';
import { togglCredentialSchema, togglTestCredentials } from '@kineticflux/runner/dist/connectors/toggl/index.js';
import { pendoCredentialSchema, pendoTestCredentials } from '@kineticflux/runner/dist/connectors/pendo/index.js';
import { algoliaCredentialSchema, algoliaTestCredentials } from '@kineticflux/runner/dist/connectors/algolia/index.js';
import { launchdarklyCredentialSchema, launchdarklyTestCredentials } from '@kineticflux/runner/dist/connectors/launchdarkly/index.js';
import { hunterCredentialSchema, hunterTestCredentials } from '@kineticflux/runner/dist/connectors/hunter/index.js';
import { copperCredentialSchema, copperTestCredentials } from '@kineticflux/runner/dist/connectors/copper/index.js';
import { constantcontactCredentialSchema, constantcontactTestCredentials } from '@kineticflux/runner/dist/connectors/constantcontact/index.js';
import { formstackCredentialSchema, formstackTestCredentials } from '@kineticflux/runner/dist/connectors/formstack/index.js';
import { jumpcloudCredentialSchema, jumpcloudTestCredentials } from '@kineticflux/runner/dist/connectors/jumpcloud/index.js';
import { leverCredentialSchema, leverTestCredentials } from '@kineticflux/runner/dist/connectors/lever/index.js';
import { workableCredentialSchema, workableTestCredentials } from '@kineticflux/runner/dist/connectors/workable/index.js';
import { smartrecruitersCredentialSchema, smartrecruitersTestCredentials } from '@kineticflux/runner/dist/connectors/smartrecruiters/index.js';
import { chartmogulCredentialSchema, chartmogulTestCredentials } from '@kineticflux/runner/dist/connectors/chartmogul/index.js';
import { codaCredentialSchema, codaTestCredentials } from '@kineticflux/runner/dist/connectors/coda/index.js';
import { telegramCredentialSchema, telegramTestCredentials } from '@kineticflux/runner/dist/connectors/telegram/index.js';
import { aircallCredentialSchema, aircallTestCredentials } from '@kineticflux/runner/dist/connectors/aircall/index.js';
import { serpapiCredentialSchema, serpapiTestCredentials } from '@kineticflux/runner/dist/connectors/serpapi/index.js';
import { quickbaseCredentialSchema, quickbaseTestCredentials } from '@kineticflux/runner/dist/connectors/quickbase/index.js';
import { unbounceCredentialSchema, unbounceTestCredentials } from '@kineticflux/runner/dist/connectors/unbounce/index.js';
import { orderfulCredentialSchema, orderfulTestCredentials } from '@kineticflux/runner/dist/connectors/orderful/index.js';
import { jobviteCredentialSchema, jobviteTestCredentials } from '@kineticflux/runner/dist/connectors/jobvite/index.js';
import { qualtricsCredentialSchema, qualtricsTestCredentials } from '@kineticflux/runner/dist/connectors/qualtrics/index.js';
import { wufooCredentialSchema, wufooTestCredentials } from '@kineticflux/runner/dist/connectors/wufoo/index.js';
import { zerobounceCredentialSchema, zerobounceTestCredentials } from '@kineticflux/runner/dist/connectors/zerobounce/index.js';
import { shipstationCredentialSchema, shipstationTestCredentials } from '@kineticflux/runner/dist/connectors/shipstation/index.js';
import { maxioCredentialSchema, maxioTestCredentials } from '@kineticflux/runner/dist/connectors/maxio/index.js';
import { docparserCredentialSchema, docparserTestCredentials } from '@kineticflux/runner/dist/connectors/docparser/index.js';
import { canvasCredentialSchema, canvasTestCredentials } from '@kineticflux/runner/dist/connectors/canvas/index.js';
import { magentoCredentialSchema, magentoTestCredentials } from '@kineticflux/runner/dist/connectors/magento/index.js';
import { ironcladCredentialSchema, ironcladTestCredentials } from '@kineticflux/runner/dist/connectors/ironclad/index.js';
import { treasuredataCredentialSchema, treasuredataTestCredentials } from '@kineticflux/runner/dist/connectors/treasuredata/index.js';
import { zohoBooksCredentialSchema, zohoBooksTestCredentials } from '@kineticflux/runner/dist/connectors/zoho-books/index.js';
import { connectwiseCredentialSchema, connectwiseTestCredentials } from '@kineticflux/runner/dist/connectors/connectwise/index.js';
import { elasticsearchCredentialSchema, elasticsearchTestCredentials } from '@kineticflux/runner/dist/connectors/elasticsearch/index.js';
import { splunkCredentialSchema, splunkTestCredentials } from '@kineticflux/runner/dist/connectors/splunk/index.js';
import { shopwareCredentialSchema, shopwareTestCredentials } from '@kineticflux/runner/dist/connectors/shopware/index.js';
import { mondayCredentialSchema, mondayTestCredentials } from '@kineticflux/runner/dist/connectors/monday/index.js';
import { youtubeCredentialSchema, youtubeTestCredentials } from '@kineticflux/runner/dist/connectors/youtube/index.js';
import { webflowCredentialSchema, webflowTestCredentials } from '@kineticflux/runner/dist/connectors/webflow/index.js';
import { contentfulCredentialSchema, contentfulTestCredentials } from '@kineticflux/runner/dist/connectors/contentful/index.js';
import { todoistCredentialSchema, todoistTestCredentials } from '@kineticflux/runner/dist/connectors/todoist/index.js';
import { sentryCredentialSchema, sentryTestCredentials } from '@kineticflux/runner/dist/connectors/sentry/index.js';
import { frontCredentialSchema, frontTestCredentials } from '@kineticflux/runner/dist/connectors/front/index.js';
import { digitaloceanCredentialSchema, digitaloceanTestCredentials } from '@kineticflux/runner/dist/connectors/digitalocean/index.js';
import { cloudflareCredentialSchema, cloudflareTestCredentials } from '@kineticflux/runner/dist/connectors/cloudflare/index.js';
import { postmarkCredentialSchema, postmarkTestCredentials } from '@kineticflux/runner/dist/connectors/postmark/index.js';
import { vercelCredentialSchema, vercelTestCredentials } from '@kineticflux/runner/dist/connectors/vercel/index.js';
import { circleciCredentialSchema, circleciTestCredentials } from '@kineticflux/runner/dist/connectors/circleci/index.js';
import { renderCredentialSchema, renderTestCredentials } from '@kineticflux/runner/dist/connectors/render/index.js';
import { bitlyCredentialSchema, bitlyTestCredentials } from '@kineticflux/runner/dist/connectors/bitly/index.js';
import { tableauCredentialSchema, tableauTestCredentials } from '@kineticflux/runner/dist/connectors/tableau/index.js';
import { braintreeCredentialSchema, braintreeTestCredentials } from '@kineticflux/runner/dist/connectors/braintree/index.js';
import { orttoCredentialSchema, orttoTestCredentials } from '@kineticflux/runner/dist/connectors/ortto/index.js';
import { qualarooCredentialSchema, qualarooTestCredentials } from '@kineticflux/runner/dist/connectors/qualaroo/index.js';
import { yotpoCredentialSchema, yotpoTestCredentials } from '@kineticflux/runner/dist/connectors/yotpo/index.js';
import { awsDynamodbCredentialSchema, awsDynamodbTestCredentials } from '@kineticflux/runner/dist/connectors/aws-dynamodb/index.js';
import { awsKinesisCredentialSchema, awsKinesisTestCredentials } from '@kineticflux/runner/dist/connectors/aws-kinesis/index.js';
import { awsComprehendCredentialSchema, awsComprehendTestCredentials } from '@kineticflux/runner/dist/connectors/aws-comprehend/index.js';
import { powerBiCredentialSchema, powerBiTestCredentials } from '@kineticflux/runner/dist/connectors/power-bi/index.js';
import { dynamics365CredentialSchema, dynamics365TestCredentials } from '@kineticflux/runner/dist/connectors/dynamics365/index.js';
import { xeroCredentialSchema, xeroTestCredentials } from '@kineticflux/runner/dist/connectors/xero/index.js';
import { quickbooksCredentialSchema, quickbooksTestCredentials } from '@kineticflux/runner/dist/connectors/quickbooks/index.js';
import { linkedinCredentialSchema, linkedinTestCredentials } from '@kineticflux/runner/dist/connectors/linkedin/index.js';
import { zoomCredentialSchema, zoomTestCredentials } from '@kineticflux/runner/dist/connectors/zoom/index.js';
import { marketoCredentialSchema, marketoTestCredentials } from '@kineticflux/runner/dist/connectors/marketo/index.js';
import { paypalCredentialSchema, paypalTestCredentials } from '@kineticflux/runner/dist/connectors/paypal/index.js';
import { ringcentralCredentialSchema, ringcentralTestCredentials } from '@kineticflux/runner/dist/connectors/ringcentral/index.js';
import { pinterestCredentialSchema, pinterestTestCredentials } from '@kineticflux/runner/dist/connectors/pinterest/index.js';
import { sfmcCredentialSchema, sfmcTestCredentials } from '@kineticflux/runner/dist/connectors/sfmc/index.js';
import { paylocityCredentialSchema, paylocityTestCredentials } from '@kineticflux/runner/dist/connectors/paylocity/index.js';
import { awsRedshiftCredentialSchema, awsRedshiftTestCredentials } from '@kineticflux/runner/dist/connectors/aws-redshift/index.js';
import { cventCredentialSchema, cventTestCredentials } from '@kineticflux/runner/dist/connectors/cvent/index.js';
import { coupaCredentialSchema, coupaTestCredentials } from '@kineticflux/runner/dist/connectors/coupa/index.js';
import { azureCosmosCredentialSchema, azureCosmosTestCredentials } from '@kineticflux/runner/dist/connectors/azure-cosmos-db/index.js';
import { domoCredentialSchema, domoTestCredentials } from '@kineticflux/runner/dist/connectors/domo/index.js';
import { sugarcrmCredentialSchema, sugarcrmTestCredentials } from '@kineticflux/runner/dist/connectors/sugarcrm/index.js';
import { zoominfoCredentialSchema, zoominfoTestCredentials } from '@kineticflux/runner/dist/connectors/zoominfo/index.js';
import { anaplanCredentialSchema, anaplanTestCredentials } from '@kineticflux/runner/dist/connectors/anaplan/index.js';
import { ldapCredentialSchema, ldapTestCredentials } from '@kineticflux/runner/dist/connectors/ldap/index.js';
import { adrollCredentialSchema, adrollTestCredentials } from '@kineticflux/runner/dist/connectors/adroll/index.js';
import { oneloginCredentialSchema, oneloginTestCredentials } from '@kineticflux/runner/dist/connectors/onelogin/index.js';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';

/**
 * Per-vendor test adapter contract. Each adapter runs the smallest authenticated
 * read against the vendor so a misconfig surfaces as a 4xx instead of by burning
 * a real workload.
 *
 * `fields` is `Record<string, unknown>` because the schema permits `type: 'number'`
 * fields (e.g. sftp.port) — the canvas auth modal coerces those to JS numbers at the
 * boundary, so the inbound payload is heterogeneous. Adapters narrow per-field
 * internally after `validateFieldsShape` has confirmed the primitive kind.
 */
type TestAdapter = (fields: Record<string, unknown>) => Promise<{ ok: true } | { ok: false; reason: string }>;

export interface ConnectorRegistration {
  schema: CredentialSchemaDTO;
  /** Absent for vendors with `schema.testable === false` (verified by the
   *  completeness spec). */
  testAdapter?: TestAdapter;
}

/**
 * Single per-vendor registry that fuses what used to be `CredentialSchemaService`
 * (the field-shape DTO consumed by the canvas auth modal) and
 * `CredentialTestService` (the runner-side test adapter that probes credentials
 * without persisting).
 *
 * Combining them into one Map keyed by vendor slug guarantees the two halves
 * stay aligned — a vendor with `testable: true` MUST register a testAdapter,
 * and vice-versa. The `completeness` spec enforces this in CI so misalignment
 * can't silently land.
 *
 * The runner ships build-time-stable manifests, so no caching layer is needed
 * beyond Node's module cache.
 */
@Injectable()
export class ConnectorRegistryService {
  private readonly registry: ReadonlyMap<string, ConnectorRegistration> = new Map([
    ['adp', { schema: adpCredentialSchema, testAdapter: adpTestCredentials as unknown as TestAdapter }],
    ['s3', { schema: s3CredentialSchema, testAdapter: s3TestCredentials as unknown as TestAdapter }],
    ['sftp', { schema: sftpCredentialSchema, testAdapter: sftpTestWithSsrfGate }],
    ['stripe', { schema: stripeCredentialSchema, testAdapter: stripeTestCredentials as unknown as TestAdapter }],
    ['hubspot', { schema: hubspotCredentialSchema, testAdapter: hubspotTestCredentials as unknown as TestAdapter }],
    ['pipedrive', { schema: pipedriveCredentialSchema, testAdapter: pipedriveTestCredentials as unknown as TestAdapter }],
    ['calendly', { schema: calendlyCredentialSchema, testAdapter: calendlyTestCredentials as unknown as TestAdapter }],
    ['azure-blob', { schema: azureBlobCredentialSchema, testAdapter: azureBlobTestCredentials as unknown as TestAdapter }],
    ['salesforce', { schema: salesforceCredentialSchema, testAdapter: salesforceTestCredentials as unknown as TestAdapter }],
    ['anthropic', { schema: anthropicCredentialSchema, testAdapter: anthropicTestCredentials as unknown as TestAdapter }],
    ['openai', { schema: openaiCredentialSchema, testAdapter: openaiTestCredentials as unknown as TestAdapter }],
    ['ollama', { schema: ollamaCredentialSchema, testAdapter: ollamaTestWithSsrfGate }],
    ['cohere', { schema: cohereCredentialSchema, testAdapter: cohereTestCredentials as unknown as TestAdapter }],
    ['deepgram', { schema: deepgramCredentialSchema, testAdapter: deepgramTestCredentials as unknown as TestAdapter }],
    ['elevenlabs', { schema: elevenlabsCredentialSchema, testAdapter: elevenlabsTestCredentials as unknown as TestAdapter }],
    ['twilio', { schema: twilioCredentialSchema, testAdapter: twilioTestCredentials as unknown as TestAdapter }],
    ['aws-sns', { schema: awsSnsCredentialSchema, testAdapter: awsSnsTestCredentials as unknown as TestAdapter }],
    ['discord', { schema: discordCredentialSchema }],
    ['sendgrid', { schema: sendgridCredentialSchema, testAdapter: sendgridTestCredentials as unknown as TestAdapter }],
    ['smtp', { schema: smtpCredentialSchema, testAdapter: smtpTestCredentials as unknown as TestAdapter }],
    ['postgres', { schema: postgresCredentialSchema, testAdapter: postgresTestCredentials as unknown as TestAdapter }],
    ['mysql', { schema: mysqlCredentialSchema, testAdapter: mysqlTestCredentials as unknown as TestAdapter }],
    ['mssql', { schema: mssqlCredentialSchema, testAdapter: mssqlTestCredentials as unknown as TestAdapter }],
    ['google', { schema: googleCredentialSchema, testAdapter: googleTestCredentials as unknown as TestAdapter }],
    ['slack', { schema: slackCredentialSchema, testAdapter: slackTestCredentials as unknown as TestAdapter }],
    ['generic_http', { schema: genericHttpCredentialSchema }],
    ['zendesk', { schema: zendeskCredentialSchema, testAdapter: zendeskTestCredentials as unknown as TestAdapter }],
    ['gcs', { schema: gcsCredentialSchema, testAdapter: gcsTestCredentials as unknown as TestAdapter }],
    ['bigquery', { schema: bigqueryCredentialSchema, testAdapter: bigqueryTestCredentials as unknown as TestAdapter }],
    ['github', { schema: githubCredentialSchema, testAdapter: githubTestCredentials }],
    ['m365', { schema: m365CredentialSchema, testAdapter: m365TestCredentials as unknown as TestAdapter }],
    ['snowflake', { schema: snowflakeCredentialSchema, testAdapter: snowflakeTestCredentials as unknown as TestAdapter }],
    ['databricks', { schema: databricksCredentialSchema, testAdapter: databricksTestWithSsrfGate }],
    ['sqs', { schema: sqsCredentialSchema, testAdapter: sqsTestCredentials as unknown as TestAdapter }],
    ['kafka', { schema: kafkaCredentialSchema, testAdapter: kafkaTestCredentials as unknown as TestAdapter }],
    ['pubsub', { schema: pubsubCredentialSchema, testAdapter: pubsubTestCredentials as unknown as TestAdapter }],
    ['airtable', { schema: airtableCredentialSchema, testAdapter: airtableTestCredentials as unknown as TestAdapter }],
    ['notion', { schema: notionCredentialSchema, testAdapter: notionTestCredentials as unknown as TestAdapter }],
    ['mcp', { schema: mcpCredentialSchema, testAdapter: mcpTestCredentials }],
    ['intercom', { schema: intercomCredentialSchema, testAdapter: intercomTestCredentials as unknown as TestAdapter }],
    ['shopify', { schema: shopifyCredentialSchema, testAdapter: shopifyTestCredentials as unknown as TestAdapter }],
    ['jira', { schema: jiraCredentialSchema, testAdapter: jiraTestCredentials as unknown as TestAdapter }],
    ['linear', { schema: linearCredentialSchema, testAdapter: linearTestCredentials as unknown as TestAdapter }],
    ['redis-streams', { schema: redisStreamsCredentialSchema, testAdapter: redisStreamsTestWithSsrfGate }],
    ['rabbitmq', { schema: rabbitmqCredentialSchema, testAdapter: rabbitmqTestWithSsrfGate }],
    ['mistral', { schema: mistralCredentialSchema, testAdapter: mistralTestCredentials as unknown as TestAdapter }],
    ['gemini', { schema: geminiCredentialSchema, testAdapter: geminiTestCredentials as unknown as TestAdapter }],
    ['azure-openai', { schema: azureOpenaiCredentialSchema, testAdapter: azureOpenaiTestCredentials as unknown as TestAdapter }],
    ['aws-bedrock', { schema: awsBedrockCredentialSchema, testAdapter: awsBedrockTestCredentials as unknown as TestAdapter }],
    ['vertex-ai', { schema: vertexAiCredentialSchema, testAdapter: vertexAiTestCredentials as unknown as TestAdapter }],
    ['pinecone', { schema: pineconeCredentialSchema, testAdapter: pineconeTestCredentials as unknown as TestAdapter }],
    ['mailchimp', { schema: mailchimpCredentialSchema, testAdapter: mailchimpTestCredentials as unknown as TestAdapter }],
    ['klaviyo', { schema: klaviyoCredentialSchema, testAdapter: klaviyoTestCredentials as unknown as TestAdapter }],
    ['mailgun', { schema: mailgunCredentialSchema, testAdapter: mailgunTestCredentials as unknown as TestAdapter }],
    ['freshdesk', { schema: freshdeskCredentialSchema, testAdapter: freshdeskTestCredentials as unknown as TestAdapter }],
    ['bamboohr', { schema: bamboohrCredentialSchema, testAdapter: bamboohrTestCredentials as unknown as TestAdapter }],
    ['activecampaign', { schema: activecampaignCredentialSchema, testAdapter: activecampaignTestCredentials as unknown as TestAdapter }],
    ['datadog', { schema: datadogCredentialSchema, testAdapter: datadogTestCredentials as unknown as TestAdapter }],
    ['okta', { schema: oktaCredentialSchema, testAdapter: oktaTestWithSsrfGate }],
    ['mongodb', { schema: mongodbCredentialSchema, testAdapter: mongodbTestCredentials as unknown as TestAdapter }],
    ['dropbox', { schema: dropboxCredentialSchema, testAdapter: dropboxTestCredentials as unknown as TestAdapter }],
    ['asana', { schema: asanaCredentialSchema, testAdapter: asanaTestCredentials as unknown as TestAdapter }],
    ['confluence', { schema: confluenceCredentialSchema, testAdapter: confluenceTestCredentials as unknown as TestAdapter }],
    ['aws-lambda', { schema: awsLambdaCredentialSchema, testAdapter: awsLambdaTestCredentials as unknown as TestAdapter }],
    ['surveymonkey', { schema: surveymonkeyCredentialSchema, testAdapter: surveymonkeyTestCredentials as unknown as TestAdapter }],
    ['box', { schema: boxCredentialSchema, testAdapter: boxTestCredentials as unknown as TestAdapter }],
    ['servicenow', { schema: servicenowCredentialSchema, testAdapter: servicenowTestCredentials as unknown as TestAdapter }],
    ['trello', { schema: trelloCredentialSchema, testAdapter: trelloTestCredentials as unknown as TestAdapter }],
    ['docusign', { schema: docusignCredentialSchema, testAdapter: docusignTestCredentials as unknown as TestAdapter }],
    ['smartsheet', { schema: smartsheetCredentialSchema, testAdapter: smartsheetTestCredentials as unknown as TestAdapter }],
    ['iterable', { schema: iterableCredentialSchema, testAdapter: iterableTestCredentials as unknown as TestAdapter }],
    ['salesloft', { schema: salesloftCredentialSchema, testAdapter: salesloftTestCredentials as unknown as TestAdapter }],
    ['zuora', { schema: zuoraCredentialSchema, testAdapter: zuoraTestWithSsrfGate }],
    ['zoho-desk', { schema: zohoDeskCredentialSchema, testAdapter: zohoDeskTestCredentials as unknown as TestAdapter }],
    ['chargebee', { schema: chargebeeCredentialSchema, testAdapter: chargebeeTestCredentials as unknown as TestAdapter }],
    ['facebook', { schema: facebookCredentialSchema, testAdapter: facebookTestCredentials as unknown as TestAdapter }],
    ['instagram', { schema: instagramCredentialSchema, testAdapter: instagramTestCredentials as unknown as TestAdapter }],
    ['harvest', { schema: harvestCredentialSchema, testAdapter: harvestTestCredentials as unknown as TestAdapter }],
    ['pagerduty', { schema: pagerdutyCredentialSchema, testAdapter: pagerdutyTestCredentials as unknown as TestAdapter }],
    ['clickup', { schema: clickupCredentialSchema, testAdapter: clickupTestCredentials as unknown as TestAdapter }],
    ['eventbrite', { schema: eventbriteCredentialSchema, testAdapter: eventbriteTestCredentials as unknown as TestAdapter }],
    ['wrike', { schema: wrikeCredentialSchema, testAdapter: wrikeTestCredentials as unknown as TestAdapter }],
    ['typeform', { schema: typeformCredentialSchema, testAdapter: typeformTestCredentials as unknown as TestAdapter }],
    ['mixpanel', { schema: mixpanelCredentialSchema, testAdapter: mixpanelTestCredentials as unknown as TestAdapter }],
    ['clearbit', { schema: clearbitCredentialSchema, testAdapter: clearbitTestCredentials as unknown as TestAdapter }],
    ['drift', { schema: driftCredentialSchema, testAdapter: driftTestCredentials as unknown as TestAdapter }],
    ['bigcommerce', { schema: bigcommerceCredentialSchema, testAdapter: bigcommerceTestCredentials as unknown as TestAdapter }],
    ['amplitude', { schema: amplitudeCredentialSchema, testAdapter: amplitudeTestCredentials as unknown as TestAdapter }],
    ['segment', { schema: segmentCredentialSchema, testAdapter: segmentTestCredentials as unknown as TestAdapter }],
    ['freshservice', { schema: freshserviceCredentialSchema, testAdapter: freshserviceTestCredentials as unknown as TestAdapter }],
    ['auth0', { schema: auth0CredentialSchema, testAdapter: auth0TestCredentials as unknown as TestAdapter }],
    ['newrelic', { schema: newrelicCredentialSchema, testAdapter: newrelicTestCredentials as unknown as TestAdapter }],
    ['greenhouse', { schema: greenhouseCredentialSchema, testAdapter: greenhouseTestCredentials as unknown as TestAdapter }],
    ['bitbucket', { schema: bitbucketCredentialSchema, testAdapter: bitbucketTestCredentials as unknown as TestAdapter }],
    ['gitlab', { schema: gitlabCredentialSchema, testAdapter: gitlabTestWithSsrfGate }],
    ['zoho-crm', { schema: zohoCrmCredentialSchema, testAdapter: zohoCrmTestCredentials as unknown as TestAdapter }],
    ['woocommerce', { schema: woocommerceCredentialSchema, testAdapter: woocommerceTestWithSsrfGate }],
    ['outreach', { schema: outreachCredentialSchema, testAdapter: outreachTestCredentials as unknown as TestAdapter }],
    ['pandadoc', { schema: pandadocCredentialSchema, testAdapter: pandadocTestCredentials as unknown as TestAdapter }],
    ['recurly', { schema: recurlyCredentialSchema, testAdapter: recurlyTestCredentials as unknown as TestAdapter }],
    ['campaign-monitor', { schema: campaignMonitorCredentialSchema, testAdapter: campaignMonitorTestCredentials as unknown as TestAdapter }],
    ['helpscout', { schema: helpscoutCredentialSchema, testAdapter: helpscoutTestCredentials as unknown as TestAdapter }],
    ['toggl', { schema: togglCredentialSchema, testAdapter: togglTestCredentials as unknown as TestAdapter }],
    ['pendo', { schema: pendoCredentialSchema, testAdapter: pendoTestCredentials as unknown as TestAdapter }],
    ['algolia', { schema: algoliaCredentialSchema, testAdapter: algoliaTestCredentials as unknown as TestAdapter }],
    ['launchdarkly', { schema: launchdarklyCredentialSchema, testAdapter: launchdarklyTestCredentials as unknown as TestAdapter }],
    ['hunter', { schema: hunterCredentialSchema, testAdapter: hunterTestCredentials as unknown as TestAdapter }],
    ['copper', { schema: copperCredentialSchema, testAdapter: copperTestCredentials as unknown as TestAdapter }],
    ['constantcontact', { schema: constantcontactCredentialSchema, testAdapter: constantcontactTestCredentials as unknown as TestAdapter }],
    ['formstack', { schema: formstackCredentialSchema, testAdapter: formstackTestCredentials as unknown as TestAdapter }],
    ['jumpcloud', { schema: jumpcloudCredentialSchema, testAdapter: jumpcloudTestCredentials as unknown as TestAdapter }],
    ['lever', { schema: leverCredentialSchema, testAdapter: leverTestCredentials as unknown as TestAdapter }],
    ['workable', { schema: workableCredentialSchema, testAdapter: workableTestCredentials as unknown as TestAdapter }],
    ['smartrecruiters', { schema: smartrecruitersCredentialSchema, testAdapter: smartrecruitersTestCredentials as unknown as TestAdapter }],
    ['chartmogul', { schema: chartmogulCredentialSchema, testAdapter: chartmogulTestCredentials as unknown as TestAdapter }],
    ['coda', { schema: codaCredentialSchema, testAdapter: codaTestCredentials as unknown as TestAdapter }],
    ['telegram', { schema: telegramCredentialSchema, testAdapter: telegramTestCredentials as unknown as TestAdapter }],
    ['aircall', { schema: aircallCredentialSchema, testAdapter: aircallTestCredentials as unknown as TestAdapter }],
    ['serpapi', { schema: serpapiCredentialSchema, testAdapter: serpapiTestCredentials as unknown as TestAdapter }],
    ['quickbase', { schema: quickbaseCredentialSchema, testAdapter: quickbaseTestCredentials as unknown as TestAdapter }],
    ['unbounce', { schema: unbounceCredentialSchema, testAdapter: unbounceTestCredentials as unknown as TestAdapter }],
    ['orderful', { schema: orderfulCredentialSchema, testAdapter: orderfulTestCredentials as unknown as TestAdapter }],
    ['jobvite', { schema: jobviteCredentialSchema, testAdapter: jobviteTestCredentials as unknown as TestAdapter }],
    ['qualtrics', { schema: qualtricsCredentialSchema, testAdapter: qualtricsTestCredentials as unknown as TestAdapter }],
    ['wufoo', { schema: wufooCredentialSchema, testAdapter: wufooTestCredentials as unknown as TestAdapter }],
    ['zerobounce', { schema: zerobounceCredentialSchema, testAdapter: zerobounceTestCredentials as unknown as TestAdapter }],
    ['shipstation', { schema: shipstationCredentialSchema, testAdapter: shipstationTestCredentials as unknown as TestAdapter }],
    ['maxio', { schema: maxioCredentialSchema, testAdapter: maxioTestCredentials as unknown as TestAdapter }],
    ['docparser', { schema: docparserCredentialSchema, testAdapter: docparserTestCredentials as unknown as TestAdapter }],
    ['canvas', { schema: canvasCredentialSchema, testAdapter: canvasTestWithSsrfGate }],
    ['magento', { schema: magentoCredentialSchema, testAdapter: magentoTestWithSsrfGate }],
    ['ironclad', { schema: ironcladCredentialSchema, testAdapter: ironcladTestCredentials as unknown as TestAdapter }],
    ['treasuredata', { schema: treasuredataCredentialSchema, testAdapter: treasuredataTestCredentials as unknown as TestAdapter }],
    ['zoho-books', { schema: zohoBooksCredentialSchema, testAdapter: zohoBooksTestCredentials as unknown as TestAdapter }],
    ['connectwise', { schema: connectwiseCredentialSchema, testAdapter: connectwiseTestWithSsrfGate }],
    ['elasticsearch', { schema: elasticsearchCredentialSchema, testAdapter: elasticsearchTestWithSsrfGate }],
    ['splunk', { schema: splunkCredentialSchema, testAdapter: splunkTestWithSsrfGate }],
    ['shopware', { schema: shopwareCredentialSchema, testAdapter: shopwareTestWithSsrfGate }],
    ['monday', { schema: mondayCredentialSchema, testAdapter: mondayTestCredentials as unknown as TestAdapter }],
    ['youtube', { schema: youtubeCredentialSchema, testAdapter: youtubeTestCredentials as unknown as TestAdapter }],
    ['webflow', { schema: webflowCredentialSchema, testAdapter: webflowTestCredentials as unknown as TestAdapter }],
    ['contentful', { schema: contentfulCredentialSchema, testAdapter: contentfulTestCredentials as unknown as TestAdapter }],
    ['todoist', { schema: todoistCredentialSchema, testAdapter: todoistTestCredentials as unknown as TestAdapter }],
    ['sentry', { schema: sentryCredentialSchema, testAdapter: sentryTestCredentials as unknown as TestAdapter }],
    ['front', { schema: frontCredentialSchema, testAdapter: frontTestCredentials as unknown as TestAdapter }],
    ['digitalocean', { schema: digitaloceanCredentialSchema, testAdapter: digitaloceanTestCredentials as unknown as TestAdapter }],
    ['cloudflare', { schema: cloudflareCredentialSchema, testAdapter: cloudflareTestCredentials as unknown as TestAdapter }],
    ['postmark', { schema: postmarkCredentialSchema, testAdapter: postmarkTestCredentials as unknown as TestAdapter }],
    ['vercel', { schema: vercelCredentialSchema, testAdapter: vercelTestCredentials as unknown as TestAdapter }],
    ['circleci', { schema: circleciCredentialSchema, testAdapter: circleciTestCredentials as unknown as TestAdapter }],
    ['render', { schema: renderCredentialSchema, testAdapter: renderTestCredentials as unknown as TestAdapter }],
    ['bitly', { schema: bitlyCredentialSchema, testAdapter: bitlyTestCredentials as unknown as TestAdapter }],
    ['tableau', { schema: tableauCredentialSchema, testAdapter: tableauTestCredentials as unknown as TestAdapter }],
    ['braintree', { schema: braintreeCredentialSchema, testAdapter: braintreeTestCredentials as unknown as TestAdapter }],
    ['ortto', { schema: orttoCredentialSchema, testAdapter: orttoTestCredentials as unknown as TestAdapter }],
    ['qualaroo', { schema: qualarooCredentialSchema, testAdapter: qualarooTestCredentials as unknown as TestAdapter }],
    ['yotpo', { schema: yotpoCredentialSchema, testAdapter: yotpoTestCredentials as unknown as TestAdapter }],
    ['aws-dynamodb', { schema: awsDynamodbCredentialSchema, testAdapter: awsDynamodbTestCredentials as unknown as TestAdapter }],
    ['aws-kinesis', { schema: awsKinesisCredentialSchema, testAdapter: awsKinesisTestCredentials as unknown as TestAdapter }],
    ['aws-comprehend', { schema: awsComprehendCredentialSchema, testAdapter: awsComprehendTestCredentials as unknown as TestAdapter }],
    ['power-bi', { schema: powerBiCredentialSchema, testAdapter: powerBiTestCredentials as unknown as TestAdapter }],
    ['dynamics365', { schema: dynamics365CredentialSchema, testAdapter: dynamics365TestCredentials as unknown as TestAdapter }],
    ['xero', { schema: xeroCredentialSchema, testAdapter: xeroTestCredentials as unknown as TestAdapter }],
    ['quickbooks', { schema: quickbooksCredentialSchema, testAdapter: quickbooksTestCredentials as unknown as TestAdapter }],
    ['linkedin', { schema: linkedinCredentialSchema, testAdapter: linkedinTestCredentials as unknown as TestAdapter }],
    ['zoom', { schema: zoomCredentialSchema, testAdapter: zoomTestCredentials as unknown as TestAdapter }],
    ['marketo', { schema: marketoCredentialSchema, testAdapter: marketoTestCredentials as unknown as TestAdapter }],
    ['paypal', { schema: paypalCredentialSchema, testAdapter: paypalTestCredentials as unknown as TestAdapter }],
    ['ringcentral', { schema: ringcentralCredentialSchema, testAdapter: ringcentralTestCredentials as unknown as TestAdapter }],
    ['pinterest', { schema: pinterestCredentialSchema, testAdapter: pinterestTestCredentials as unknown as TestAdapter }],
    ['sfmc', { schema: sfmcCredentialSchema, testAdapter: sfmcTestCredentials as unknown as TestAdapter }],
    ['paylocity', { schema: paylocityCredentialSchema, testAdapter: paylocityTestCredentials as unknown as TestAdapter }],
    ['aws-redshift', { schema: awsRedshiftCredentialSchema, testAdapter: awsRedshiftTestCredentials as unknown as TestAdapter }],
    ['cvent', { schema: cventCredentialSchema, testAdapter: cventTestCredentials as unknown as TestAdapter }],
    ['coupa', { schema: coupaCredentialSchema, testAdapter: coupaTestCredentials as unknown as TestAdapter }],
    ['azure-cosmos-db', { schema: azureCosmosCredentialSchema, testAdapter: azureCosmosTestCredentials as unknown as TestAdapter }],
    ['domo', { schema: domoCredentialSchema, testAdapter: domoTestCredentials as unknown as TestAdapter }],
    ['sugarcrm', { schema: sugarcrmCredentialSchema, testAdapter: sugarcrmTestWithSsrfGate }],
    ['zoominfo', { schema: zoominfoCredentialSchema, testAdapter: zoominfoTestCredentials as unknown as TestAdapter }],
    ['anaplan', { schema: anaplanCredentialSchema, testAdapter: anaplanTestCredentials as unknown as TestAdapter }],
    ['ldap', { schema: ldapCredentialSchema, testAdapter: ldapTestCredentials }],
    ['adroll', { schema: adrollCredentialSchema, testAdapter: adrollTestCredentials as unknown as TestAdapter }],
    ['onelogin', { schema: oneloginCredentialSchema, testAdapter: oneloginTestCredentials as unknown as TestAdapter }],
  ]);

  /** Iterator over `[vendor, registration]` pairs. */
  entries(): IterableIterator<[string, ConnectorRegistration]> {
    return this.registry.entries();
  }

  /** Registered vendor slugs. */
  vendors(): readonly string[] {
    return Array.from(this.registry.keys());
  }

  /**
   * Strict schema lookup. Throws `NotFoundException` when the vendor has no
   * registration. Use this on caller paths where a missing vendor is a 404
   * (canvas auth modal, controller routes).
   */
  getSchema(vendor: string): CredentialSchemaDTO {
    const reg = this.registry.get(vendor);
    if (!reg) {
      throw new NotFoundException(`No credential schema registered for vendor "${vendor}".`);
    }
    return reg.schema;
  }

  /**
   * Soft schema lookup. Returns the schema or `null` when the vendor has no
   * registration. Used by the split/classification code in
   * `connectorInstance.service` to branch between the schema-driven path
   * (preferred when available) and the legacy auth-type-keyed split.
   *
   * Collapses what used to be `vendors().includes(vendor) ? forVendor(vendor) : null`
   * into a single Map lookup.
   */
  tryGetSchema(vendor: string): CredentialSchemaDTO | null {
    return this.registry.get(vendor)?.schema ?? null;
  }

  /**
   * Public credential-test entrypoint — runs the shape gate, then dispatches
   * to the runner adapter. Combining the two halves into one call eliminates
   * the previous validate-then-run dance at every caller (HTTP controller +
   * assist tool) and guarantees the order is never inverted.
   *
   * Throws:
   *   - `NotFoundException` for an unregistered vendor (distinguished from
   *     "vendor known but request invalid"),
   *   - `BadRequestException` when the shape gate rejects the payload,
   *   - `MethodNotAllowedException` when the vendor has `testable === false`
   *     OR no test adapter registered.
   */
  async validateAndRun(vendor: string, fields: Record<string, unknown>): Promise<CredentialTestResponseDTO> {
    this.validateFieldsShape(vendor, fields);
    return this.run(vendor, fields);
  }

  /**
   * Run the runner test adapter for the named vendor with the supplied form
   * fields and map the adapter result into a `CredentialTestResponseDTO`.
   *
   * Throws `MethodNotAllowedException` when the vendor declares
   * `schema.testable === false` OR has no test adapter registered — both
   * represent the "vendor does not support credential testing" failure mode
   * from the caller's perspective.
   *
   * Private — external callers must go through `validateAndRun()` so the
   * shape gate is never skipped accidentally.
   */
  private async run(vendor: string, fields: Record<string, unknown>): Promise<CredentialTestResponseDTO> {
    const adapter = this.getTestAdapter(vendor);
    const start = Date.now();
    const result = await adapter(fields);
    const durationMs = Date.now() - start;
    if (result.ok) {
      return { status: CredentialTestStatusENUM.VERIFIED, durationMs };
    }
    return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: result.reason };
  }

  /**
   * Schema-driven shape validation for credential-test submissions. Throws
   * `BadRequestException` (Nest serialises to 400) when:
   *   - The vendor declares any field with `required: true` whose value is
   *     missing from `fields` (and which isn't gated invisible by a
   *     `requiredWhen` discriminator that doesn't currently match).
   *   - `fields` contains a key not declared in the vendor's schema.
   *   - A declared field's value doesn't match its schema-typed primitive kind
   *     (string for text/url/password/pem/file/select; number for number).
   *
   * Mirrors the shape-check half of `validateMetadataPatch` /
   * `validateCredsShape` in `connectorInstance.service.ts` but is keyed off the
   * registry's `CredentialSchemaDTO` rather than the per-(vendor, authType) DTO
   * class. The two paths diverge on purpose — the persistence path runs the
   * heavier DTO+class-validator pipeline (URL parse, SSRF guard, etc.), while
   * the test path only needs to keep malformed payloads out of the runner
   * adapter so the adapter's contract holds.
   *
   * Throws `NotFoundException` for an unregistered vendor so callers can
   * distinguish "no such vendor" from "vendor known but request invalid".
   *
   * Private — external callers must go through `validateAndRun()` so the
   * shape gate and adapter call always travel together.
   */
  private validateFieldsShape(vendor: string, fields: Record<string, unknown>): void {
    const schema = this.getSchema(vendor);
    const byKey = new Map(schema.fields.map((f) => [f.key, f]));
    const errors: Array<{ property: string; constraints: Record<string, string> }> = [];

    // 1) Unknown-key check. Catches typos that would otherwise hit the adapter
    //    and produce a vendor-specific error message instead of a clean 400.
    for (const key of Object.keys(fields)) {
      if (!byKey.has(key)) {
        errors.push({
          property: key,
          constraints: { unknown: `'${key}' is not a declared credential field for vendor '${schema.vendor}'` },
        });
      }
    }

    // 2) Required-field + type-kind check. `requiredWhen` makes a field
    //    conditionally required based on a sibling's value — when the
    //    discriminator is unset OR doesn't match, the gated field is treated
    //    as not-required for this submission.
    for (const field of schema.fields) {
      const value = fields[field.key];

      const conditionallyRequired = field.requiredWhen ? matchesRequiredWhen(fields[field.requiredWhen.fieldKey], field.requiredWhen.equals) : null;
      const isRequired = field.requiredWhen !== undefined ? conditionallyRequired === true : field.required;

      if (value === undefined || value === null || value === '') {
        if (isRequired) {
          errors.push({
            property: field.key,
            constraints: { required: `'${field.key}' is required` },
          });
        }
        // Field absent but optional — nothing else to validate.
        continue;
      }

      const expected = field.type === 'number' ? 'number' : 'string';
      if (typeof value !== expected) {
        errors.push({
          property: field.key,
          constraints: { type: `'${field.key}' must be a ${expected} (schema type '${field.type}')` },
        });
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException({
        message: `Invalid credential shape for vendor '${schema.vendor}'`,
        errors,
      });
    }
  }

  /**
   * Returns the raw test adapter for the named vendor. Throws
   * `MethodNotAllowedException` when the vendor either has no adapter
   * registered OR declares `schema.testable === false`. Both conditions
   * collapse to "vendor does not support credential testing".
   *
   * `NotFoundException` is reserved for genuinely-unknown vendors (no
   * registration at all) so callers can distinguish a typo from a vendor
   * that's registered-but-not-testable.
   *
   * Private — only `run()` uses this. External callers should go through
   * `run()` so the duration measurement + response mapping stay in one place.
   */
  private getTestAdapter(vendor: string): TestAdapter {
    const reg = this.registry.get(vendor);
    if (!reg) {
      throw new NotFoundException(`No connector registered for vendor "${vendor}".`);
    }
    if (!reg.testAdapter || !reg.schema.testable) {
      throw new MethodNotAllowedException(`No test adapter registered for vendor "${vendor}".`);
    }
    return reg.testAdapter;
  }
}

/**
 * Evaluates a `requiredWhen` rule against the sibling field's current value.
 * Matches the modal's runtime behaviour: a string `equals` is normalised to a
 * single-element array and the sibling value is compared by strict equality
 * against any element. Returns `false` when the sibling value isn't a string
 * (the schema only permits string-typed discriminators today — `select` etc.).
 */
function matchesRequiredWhen(siblingValue: unknown, equals: string | string[]): boolean {
  if (typeof siblingValue !== 'string') return false;
  const choices = Array.isArray(equals) ? equals : [equals];
  return choices.includes(siblingValue);
}

/**
 * Shared helper: wrap `assertPublicUrlAsync` for URL-bearing fields in test
 * adapters. Returns `{ ok: false, reason }` on SSRF violation so the adapter
 * result shape stays consistent with the rest of the registry. Throws on
 * invalid URL format (caller catches and shapes as needed).
 *
 * Uses DNS-resolving `assertPublicUrlAsync` from `@kineticflux/shared-dto/network`
 * — every environment, no NODE_ENV gate (replaces the legacy prod-only
 * `isBlockedSsrfHostname`). Fix ref: sec G6.
 */
async function assertUrlField(rawUrl: string, field: string): Promise<{ ok: false; reason: string } | null> {
  try {
    await assertPublicUrlAsync(rawUrl, field);
    return null;
  } catch {
    return { ok: false, reason: `${field} is not reachable from this host` };
  }
}

/**
 * Wrap a bare hostname as `https://<host>` for connectors that store a hostname
 * rather than a full URL. Returns a gate-fail result if the resolved host is
 * private/loopback.
 */
async function assertHostField(host: string, field: string): Promise<{ ok: false; reason: string } | null> {
  return assertUrlField(`https://${host}`, field);
}

/**
 * SSRF-gated wrapper around `ollamaTestCredentials`. Uses DNS-resolving
 * `assertPublicUrlAsync` (every env, no NODE_ENV gate). Replaces the legacy
 * prod-only `isBlockedSsrfHostname` gate (sec G6).
 */
async function ollamaTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return ollamaTestCredentials(fields as { baseUrl: string });
}

/**
 * SSRF-gated wrapper around `redisStreamsTestCredentials`. Uses DNS-resolving
 * `assertPublicUrlAsync` (every env). Sec G6.
 */
async function redisStreamsTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = fields.host;
  if (typeof host === 'string' && host) {
    const block = await assertHostField(host, 'host');
    if (block) return block;
  }
  return redisStreamsTestCredentials(fields as unknown as Parameters<typeof redisStreamsTestCredentials>[0]);
}

/**
 * SSRF-gated wrapper around `rabbitmqTestCredentials`. Uses DNS-resolving
 * `assertPublicUrlAsync` (every env). Sec G6.
 */
async function rabbitmqTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = fields.host;
  if (typeof host === 'string' && host) {
    const block = await assertHostField(host, 'host');
    if (block) return block;
  }
  return rabbitmqTestCredentials(fields as unknown as Parameters<typeof rabbitmqTestCredentials>[0]);
}

// ─── G7: SSRF gates for self-hosted / URL-bearing connectors ─────────────────
// Each wrapper guards the user-supplied URL or hostname field before delegating
// to the runner's test adapter. Uses DNS-resolving assertPublicUrlAsync (every
// env). Sec G7.

async function sftpTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = fields.host;
  if (typeof host === 'string' && host) {
    const block = await assertHostField(host, 'host');
    if (block) return block;
  }
  return sftpTestCredentials(fields as unknown as Parameters<typeof sftpTestCredentials>[0]);
}

async function databricksTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = fields.host;
  if (typeof host === 'string' && host) {
    const block = await assertHostField(host, 'host');
    if (block) return block;
  }
  return databricksTestCredentials(fields as unknown as Parameters<typeof databricksTestCredentials>[0]);
}

async function oktaTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return oktaTestCredentials(fields as unknown as Parameters<typeof oktaTestCredentials>[0]);
}

async function zuoraTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return zuoraTestCredentials(fields as unknown as Parameters<typeof zuoraTestCredentials>[0]);
}

async function gitlabTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  // baseUrl is optional for GitLab (defaults to gitlab.com when absent)
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return gitlabTestCredentials(fields as unknown as Parameters<typeof gitlabTestCredentials>[0]);
}

async function woocommerceTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const storeUrl = fields.storeUrl;
  if (typeof storeUrl === 'string' && storeUrl) {
    const block = await assertUrlField(storeUrl, 'storeUrl');
    if (block) return block;
  }
  return woocommerceTestCredentials(fields as unknown as Parameters<typeof woocommerceTestCredentials>[0]);
}

async function canvasTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return canvasTestCredentials(fields as unknown as Parameters<typeof canvasTestCredentials>[0]);
}

async function magentoTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return magentoTestCredentials(fields as unknown as Parameters<typeof magentoTestCredentials>[0]);
}

async function connectwiseTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const siteUrl = fields.siteUrl;
  if (typeof siteUrl === 'string' && siteUrl) {
    const block = await assertUrlField(siteUrl, 'siteUrl');
    if (block) return block;
  }
  return connectwiseTestCredentials(fields as unknown as Parameters<typeof connectwiseTestCredentials>[0]);
}

async function elasticsearchTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return elasticsearchTestCredentials(fields as unknown as Parameters<typeof elasticsearchTestCredentials>[0]);
}

async function splunkTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return splunkTestCredentials(fields as unknown as Parameters<typeof splunkTestCredentials>[0]);
}

async function shopwareTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return shopwareTestCredentials(fields as unknown as Parameters<typeof shopwareTestCredentials>[0]);
}

async function sugarcrmTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const instanceUrl = fields.instanceUrl;
  if (typeof instanceUrl === 'string' && instanceUrl) {
    const block = await assertUrlField(instanceUrl, 'instanceUrl');
    if (block) return block;
  }
  return sugarcrmTestCredentials(fields as unknown as Parameters<typeof sugarcrmTestCredentials>[0]);
}
