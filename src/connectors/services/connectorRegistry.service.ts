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
/**
 * Uniform result shape every test adapter returns. Identical to each runner
 * connector's exported `TestResult` (`{ ok: true } | { ok: false; reason }`).
 */
type TestAdapterResult = { ok: true } | { ok: false; reason: string };

/**
 * The registry's uniform test-adapter contract: takes the validated form fields
 * (heterogeneous, hence `Record<string, unknown>`) and returns a `TestResult`.
 */
type TestAdapter = (fields: Record<string, unknown>) => Promise<TestAdapterResult>;

/**
 * Adapt a vendor-specific test function — whose parameter is a NARROW per-vendor
 * field type (e.g. `stripeTestCredentials(fields: { apiKey: string })`) — to the
 * registry's uniform `TestAdapter` contract.
 *
 * The runner connectors type their `*TestCredentials(fields)` parameter
 * precisely, so a bare assignment to `TestAdapter` is rejected (the narrow
 * `{ apiKey: string }` is neither a subtype nor a supertype of
 * `Record<string, unknown>`). This single generic wrapper replaces what used to
 * be ~150 per-vendor double-cast (unknown-then-TestAdapter) registrations: the
 * parameter widening is justified ONCE here, with a single localized `as F`
 * narrowing, and is sound
 * at runtime because `validateFieldsShape` always runs and validates the payload
 * against the vendor schema BEFORE any adapter is invoked (see `validateAndRun`).
 *
 * Adapters that already accept `Record<string, unknown>` (e.g. github, mcp, the
 * SSRF-gate wrappers) are assigned directly without `adapt()`.
 */
function adapt<F extends object>(fn: (fields: F) => Promise<TestAdapterResult>): TestAdapter {
  return (fields: Record<string, unknown>) => fn(fields as F);
}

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
    ['adp', { schema: adpCredentialSchema, testAdapter: adapt(adpTestCredentials) }],
    ['s3', { schema: s3CredentialSchema, testAdapter: adapt(s3TestCredentials) }],
    ['sftp', { schema: sftpCredentialSchema, testAdapter: sftpTestWithSsrfGate }],
    ['stripe', { schema: stripeCredentialSchema, testAdapter: adapt(stripeTestCredentials) }],
    ['hubspot', { schema: hubspotCredentialSchema, testAdapter: adapt(hubspotTestCredentials) }],
    ['pipedrive', { schema: pipedriveCredentialSchema, testAdapter: adapt(pipedriveTestCredentials) }],
    ['calendly', { schema: calendlyCredentialSchema, testAdapter: adapt(calendlyTestCredentials) }],
    ['azure-blob', { schema: azureBlobCredentialSchema, testAdapter: adapt(azureBlobTestCredentials) }],
    ['salesforce', { schema: salesforceCredentialSchema, testAdapter: adapt(salesforceTestCredentials) }],
    ['anthropic', { schema: anthropicCredentialSchema, testAdapter: adapt(anthropicTestCredentials) }],
    ['openai', { schema: openaiCredentialSchema, testAdapter: adapt(openaiTestCredentials) }],
    ['ollama', { schema: ollamaCredentialSchema, testAdapter: ollamaTestWithSsrfGate }],
    ['cohere', { schema: cohereCredentialSchema, testAdapter: adapt(cohereTestCredentials) }],
    ['deepgram', { schema: deepgramCredentialSchema, testAdapter: adapt(deepgramTestCredentials) }],
    ['elevenlabs', { schema: elevenlabsCredentialSchema, testAdapter: adapt(elevenlabsTestCredentials) }],
    ['twilio', { schema: twilioCredentialSchema, testAdapter: adapt(twilioTestCredentials) }],
    ['aws-sns', { schema: awsSnsCredentialSchema, testAdapter: adapt(awsSnsTestCredentials) }],
    ['discord', { schema: discordCredentialSchema }],
    ['sendgrid', { schema: sendgridCredentialSchema, testAdapter: adapt(sendgridTestCredentials) }],
    ['smtp', { schema: smtpCredentialSchema, testAdapter: adapt(smtpTestCredentials) }],
    ['postgres', { schema: postgresCredentialSchema, testAdapter: adapt(postgresTestCredentials) }],
    ['mysql', { schema: mysqlCredentialSchema, testAdapter: adapt(mysqlTestCredentials) }],
    ['mssql', { schema: mssqlCredentialSchema, testAdapter: adapt(mssqlTestCredentials) }],
    ['google', { schema: googleCredentialSchema, testAdapter: adapt(googleTestCredentials) }],
    ['slack', { schema: slackCredentialSchema, testAdapter: adapt(slackTestCredentials) }],
    ['generic_http', { schema: genericHttpCredentialSchema }],
    ['zendesk', { schema: zendeskCredentialSchema, testAdapter: adapt(zendeskTestCredentials) }],
    ['gcs', { schema: gcsCredentialSchema, testAdapter: adapt(gcsTestCredentials) }],
    ['bigquery', { schema: bigqueryCredentialSchema, testAdapter: adapt(bigqueryTestCredentials) }],
    ['github', { schema: githubCredentialSchema, testAdapter: githubTestCredentials }],
    ['m365', { schema: m365CredentialSchema, testAdapter: adapt(m365TestCredentials) }],
    ['snowflake', { schema: snowflakeCredentialSchema, testAdapter: adapt(snowflakeTestCredentials) }],
    ['databricks', { schema: databricksCredentialSchema, testAdapter: databricksTestWithSsrfGate }],
    ['sqs', { schema: sqsCredentialSchema, testAdapter: adapt(sqsTestCredentials) }],
    ['kafka', { schema: kafkaCredentialSchema, testAdapter: adapt(kafkaTestCredentials) }],
    ['pubsub', { schema: pubsubCredentialSchema, testAdapter: adapt(pubsubTestCredentials) }],
    ['airtable', { schema: airtableCredentialSchema, testAdapter: adapt(airtableTestCredentials) }],
    ['notion', { schema: notionCredentialSchema, testAdapter: adapt(notionTestCredentials) }],
    ['mcp', { schema: mcpCredentialSchema, testAdapter: mcpTestCredentials }],
    ['intercom', { schema: intercomCredentialSchema, testAdapter: adapt(intercomTestCredentials) }],
    ['shopify', { schema: shopifyCredentialSchema, testAdapter: adapt(shopifyTestCredentials) }],
    ['jira', { schema: jiraCredentialSchema, testAdapter: adapt(jiraTestCredentials) }],
    ['linear', { schema: linearCredentialSchema, testAdapter: adapt(linearTestCredentials) }],
    ['redis-streams', { schema: redisStreamsCredentialSchema, testAdapter: redisStreamsTestWithSsrfGate }],
    ['rabbitmq', { schema: rabbitmqCredentialSchema, testAdapter: rabbitmqTestWithSsrfGate }],
    ['mistral', { schema: mistralCredentialSchema, testAdapter: adapt(mistralTestCredentials) }],
    ['gemini', { schema: geminiCredentialSchema, testAdapter: adapt(geminiTestCredentials) }],
    ['azure-openai', { schema: azureOpenaiCredentialSchema, testAdapter: adapt(azureOpenaiTestCredentials) }],
    ['aws-bedrock', { schema: awsBedrockCredentialSchema, testAdapter: adapt(awsBedrockTestCredentials) }],
    ['vertex-ai', { schema: vertexAiCredentialSchema, testAdapter: adapt(vertexAiTestCredentials) }],
    ['pinecone', { schema: pineconeCredentialSchema, testAdapter: adapt(pineconeTestCredentials) }],
    ['mailchimp', { schema: mailchimpCredentialSchema, testAdapter: adapt(mailchimpTestCredentials) }],
    ['klaviyo', { schema: klaviyoCredentialSchema, testAdapter: adapt(klaviyoTestCredentials) }],
    ['mailgun', { schema: mailgunCredentialSchema, testAdapter: adapt(mailgunTestCredentials) }],
    ['freshdesk', { schema: freshdeskCredentialSchema, testAdapter: adapt(freshdeskTestCredentials) }],
    ['bamboohr', { schema: bamboohrCredentialSchema, testAdapter: adapt(bamboohrTestCredentials) }],
    ['activecampaign', { schema: activecampaignCredentialSchema, testAdapter: adapt(activecampaignTestCredentials) }],
    ['datadog', { schema: datadogCredentialSchema, testAdapter: adapt(datadogTestCredentials) }],
    ['okta', { schema: oktaCredentialSchema, testAdapter: oktaTestWithSsrfGate }],
    ['mongodb', { schema: mongodbCredentialSchema, testAdapter: adapt(mongodbTestCredentials) }],
    ['dropbox', { schema: dropboxCredentialSchema, testAdapter: adapt(dropboxTestCredentials) }],
    ['asana', { schema: asanaCredentialSchema, testAdapter: adapt(asanaTestCredentials) }],
    ['confluence', { schema: confluenceCredentialSchema, testAdapter: adapt(confluenceTestCredentials) }],
    ['aws-lambda', { schema: awsLambdaCredentialSchema, testAdapter: adapt(awsLambdaTestCredentials) }],
    ['surveymonkey', { schema: surveymonkeyCredentialSchema, testAdapter: adapt(surveymonkeyTestCredentials) }],
    ['box', { schema: boxCredentialSchema, testAdapter: adapt(boxTestCredentials) }],
    ['servicenow', { schema: servicenowCredentialSchema, testAdapter: adapt(servicenowTestCredentials) }],
    ['trello', { schema: trelloCredentialSchema, testAdapter: adapt(trelloTestCredentials) }],
    ['docusign', { schema: docusignCredentialSchema, testAdapter: adapt(docusignTestCredentials) }],
    ['smartsheet', { schema: smartsheetCredentialSchema, testAdapter: adapt(smartsheetTestCredentials) }],
    ['iterable', { schema: iterableCredentialSchema, testAdapter: adapt(iterableTestCredentials) }],
    ['salesloft', { schema: salesloftCredentialSchema, testAdapter: adapt(salesloftTestCredentials) }],
    ['zuora', { schema: zuoraCredentialSchema, testAdapter: zuoraTestWithSsrfGate }],
    ['zoho-desk', { schema: zohoDeskCredentialSchema, testAdapter: adapt(zohoDeskTestCredentials) }],
    ['chargebee', { schema: chargebeeCredentialSchema, testAdapter: adapt(chargebeeTestCredentials) }],
    ['facebook', { schema: facebookCredentialSchema, testAdapter: adapt(facebookTestCredentials) }],
    ['instagram', { schema: instagramCredentialSchema, testAdapter: adapt(instagramTestCredentials) }],
    ['harvest', { schema: harvestCredentialSchema, testAdapter: adapt(harvestTestCredentials) }],
    ['pagerduty', { schema: pagerdutyCredentialSchema, testAdapter: adapt(pagerdutyTestCredentials) }],
    ['clickup', { schema: clickupCredentialSchema, testAdapter: adapt(clickupTestCredentials) }],
    ['eventbrite', { schema: eventbriteCredentialSchema, testAdapter: adapt(eventbriteTestCredentials) }],
    ['wrike', { schema: wrikeCredentialSchema, testAdapter: adapt(wrikeTestCredentials) }],
    ['typeform', { schema: typeformCredentialSchema, testAdapter: adapt(typeformTestCredentials) }],
    ['mixpanel', { schema: mixpanelCredentialSchema, testAdapter: adapt(mixpanelTestCredentials) }],
    ['clearbit', { schema: clearbitCredentialSchema, testAdapter: adapt(clearbitTestCredentials) }],
    ['drift', { schema: driftCredentialSchema, testAdapter: adapt(driftTestCredentials) }],
    ['bigcommerce', { schema: bigcommerceCredentialSchema, testAdapter: adapt(bigcommerceTestCredentials) }],
    ['amplitude', { schema: amplitudeCredentialSchema, testAdapter: adapt(amplitudeTestCredentials) }],
    ['segment', { schema: segmentCredentialSchema, testAdapter: adapt(segmentTestCredentials) }],
    ['freshservice', { schema: freshserviceCredentialSchema, testAdapter: adapt(freshserviceTestCredentials) }],
    ['auth0', { schema: auth0CredentialSchema, testAdapter: adapt(auth0TestCredentials) }],
    ['newrelic', { schema: newrelicCredentialSchema, testAdapter: adapt(newrelicTestCredentials) }],
    ['greenhouse', { schema: greenhouseCredentialSchema, testAdapter: adapt(greenhouseTestCredentials) }],
    ['bitbucket', { schema: bitbucketCredentialSchema, testAdapter: adapt(bitbucketTestCredentials) }],
    ['gitlab', { schema: gitlabCredentialSchema, testAdapter: gitlabTestWithSsrfGate }],
    ['zoho-crm', { schema: zohoCrmCredentialSchema, testAdapter: adapt(zohoCrmTestCredentials) }],
    ['woocommerce', { schema: woocommerceCredentialSchema, testAdapter: woocommerceTestWithSsrfGate }],
    ['outreach', { schema: outreachCredentialSchema, testAdapter: adapt(outreachTestCredentials) }],
    ['pandadoc', { schema: pandadocCredentialSchema, testAdapter: adapt(pandadocTestCredentials) }],
    ['recurly', { schema: recurlyCredentialSchema, testAdapter: adapt(recurlyTestCredentials) }],
    ['campaign-monitor', { schema: campaignMonitorCredentialSchema, testAdapter: adapt(campaignMonitorTestCredentials) }],
    ['helpscout', { schema: helpscoutCredentialSchema, testAdapter: adapt(helpscoutTestCredentials) }],
    ['toggl', { schema: togglCredentialSchema, testAdapter: adapt(togglTestCredentials) }],
    ['pendo', { schema: pendoCredentialSchema, testAdapter: adapt(pendoTestCredentials) }],
    ['algolia', { schema: algoliaCredentialSchema, testAdapter: adapt(algoliaTestCredentials) }],
    ['launchdarkly', { schema: launchdarklyCredentialSchema, testAdapter: adapt(launchdarklyTestCredentials) }],
    ['hunter', { schema: hunterCredentialSchema, testAdapter: adapt(hunterTestCredentials) }],
    ['copper', { schema: copperCredentialSchema, testAdapter: adapt(copperTestCredentials) }],
    ['constantcontact', { schema: constantcontactCredentialSchema, testAdapter: adapt(constantcontactTestCredentials) }],
    ['formstack', { schema: formstackCredentialSchema, testAdapter: adapt(formstackTestCredentials) }],
    ['jumpcloud', { schema: jumpcloudCredentialSchema, testAdapter: adapt(jumpcloudTestCredentials) }],
    ['lever', { schema: leverCredentialSchema, testAdapter: adapt(leverTestCredentials) }],
    ['workable', { schema: workableCredentialSchema, testAdapter: adapt(workableTestCredentials) }],
    ['smartrecruiters', { schema: smartrecruitersCredentialSchema, testAdapter: adapt(smartrecruitersTestCredentials) }],
    ['chartmogul', { schema: chartmogulCredentialSchema, testAdapter: adapt(chartmogulTestCredentials) }],
    ['coda', { schema: codaCredentialSchema, testAdapter: adapt(codaTestCredentials) }],
    ['telegram', { schema: telegramCredentialSchema, testAdapter: adapt(telegramTestCredentials) }],
    ['aircall', { schema: aircallCredentialSchema, testAdapter: adapt(aircallTestCredentials) }],
    ['serpapi', { schema: serpapiCredentialSchema, testAdapter: adapt(serpapiTestCredentials) }],
    ['quickbase', { schema: quickbaseCredentialSchema, testAdapter: adapt(quickbaseTestCredentials) }],
    ['unbounce', { schema: unbounceCredentialSchema, testAdapter: adapt(unbounceTestCredentials) }],
    ['orderful', { schema: orderfulCredentialSchema, testAdapter: adapt(orderfulTestCredentials) }],
    ['jobvite', { schema: jobviteCredentialSchema, testAdapter: adapt(jobviteTestCredentials) }],
    ['qualtrics', { schema: qualtricsCredentialSchema, testAdapter: adapt(qualtricsTestCredentials) }],
    ['wufoo', { schema: wufooCredentialSchema, testAdapter: adapt(wufooTestCredentials) }],
    ['zerobounce', { schema: zerobounceCredentialSchema, testAdapter: adapt(zerobounceTestCredentials) }],
    ['shipstation', { schema: shipstationCredentialSchema, testAdapter: adapt(shipstationTestCredentials) }],
    ['maxio', { schema: maxioCredentialSchema, testAdapter: adapt(maxioTestCredentials) }],
    ['docparser', { schema: docparserCredentialSchema, testAdapter: adapt(docparserTestCredentials) }],
    ['canvas', { schema: canvasCredentialSchema, testAdapter: canvasTestWithSsrfGate }],
    ['magento', { schema: magentoCredentialSchema, testAdapter: magentoTestWithSsrfGate }],
    ['ironclad', { schema: ironcladCredentialSchema, testAdapter: adapt(ironcladTestCredentials) }],
    ['treasuredata', { schema: treasuredataCredentialSchema, testAdapter: adapt(treasuredataTestCredentials) }],
    ['zoho-books', { schema: zohoBooksCredentialSchema, testAdapter: adapt(zohoBooksTestCredentials) }],
    ['connectwise', { schema: connectwiseCredentialSchema, testAdapter: connectwiseTestWithSsrfGate }],
    ['elasticsearch', { schema: elasticsearchCredentialSchema, testAdapter: elasticsearchTestWithSsrfGate }],
    ['splunk', { schema: splunkCredentialSchema, testAdapter: splunkTestWithSsrfGate }],
    ['shopware', { schema: shopwareCredentialSchema, testAdapter: shopwareTestWithSsrfGate }],
    ['monday', { schema: mondayCredentialSchema, testAdapter: adapt(mondayTestCredentials) }],
    ['youtube', { schema: youtubeCredentialSchema, testAdapter: adapt(youtubeTestCredentials) }],
    ['webflow', { schema: webflowCredentialSchema, testAdapter: adapt(webflowTestCredentials) }],
    ['contentful', { schema: contentfulCredentialSchema, testAdapter: adapt(contentfulTestCredentials) }],
    ['todoist', { schema: todoistCredentialSchema, testAdapter: adapt(todoistTestCredentials) }],
    ['sentry', { schema: sentryCredentialSchema, testAdapter: adapt(sentryTestCredentials) }],
    ['front', { schema: frontCredentialSchema, testAdapter: adapt(frontTestCredentials) }],
    ['digitalocean', { schema: digitaloceanCredentialSchema, testAdapter: adapt(digitaloceanTestCredentials) }],
    ['cloudflare', { schema: cloudflareCredentialSchema, testAdapter: adapt(cloudflareTestCredentials) }],
    ['postmark', { schema: postmarkCredentialSchema, testAdapter: adapt(postmarkTestCredentials) }],
    ['vercel', { schema: vercelCredentialSchema, testAdapter: adapt(vercelTestCredentials) }],
    ['circleci', { schema: circleciCredentialSchema, testAdapter: adapt(circleciTestCredentials) }],
    ['render', { schema: renderCredentialSchema, testAdapter: adapt(renderTestCredentials) }],
    ['bitly', { schema: bitlyCredentialSchema, testAdapter: adapt(bitlyTestCredentials) }],
    ['tableau', { schema: tableauCredentialSchema, testAdapter: adapt(tableauTestCredentials) }],
    ['braintree', { schema: braintreeCredentialSchema, testAdapter: adapt(braintreeTestCredentials) }],
    ['ortto', { schema: orttoCredentialSchema, testAdapter: adapt(orttoTestCredentials) }],
    ['qualaroo', { schema: qualarooCredentialSchema, testAdapter: adapt(qualarooTestCredentials) }],
    ['yotpo', { schema: yotpoCredentialSchema, testAdapter: adapt(yotpoTestCredentials) }],
    ['aws-dynamodb', { schema: awsDynamodbCredentialSchema, testAdapter: adapt(awsDynamodbTestCredentials) }],
    ['aws-kinesis', { schema: awsKinesisCredentialSchema, testAdapter: adapt(awsKinesisTestCredentials) }],
    ['aws-comprehend', { schema: awsComprehendCredentialSchema, testAdapter: adapt(awsComprehendTestCredentials) }],
    ['power-bi', { schema: powerBiCredentialSchema, testAdapter: adapt(powerBiTestCredentials) }],
    ['dynamics365', { schema: dynamics365CredentialSchema, testAdapter: adapt(dynamics365TestCredentials) }],
    ['xero', { schema: xeroCredentialSchema, testAdapter: adapt(xeroTestCredentials) }],
    ['quickbooks', { schema: quickbooksCredentialSchema, testAdapter: adapt(quickbooksTestCredentials) }],
    ['linkedin', { schema: linkedinCredentialSchema, testAdapter: adapt(linkedinTestCredentials) }],
    ['zoom', { schema: zoomCredentialSchema, testAdapter: adapt(zoomTestCredentials) }],
    ['marketo', { schema: marketoCredentialSchema, testAdapter: adapt(marketoTestCredentials) }],
    ['paypal', { schema: paypalCredentialSchema, testAdapter: adapt(paypalTestCredentials) }],
    ['ringcentral', { schema: ringcentralCredentialSchema, testAdapter: adapt(ringcentralTestCredentials) }],
    ['pinterest', { schema: pinterestCredentialSchema, testAdapter: adapt(pinterestTestCredentials) }],
    ['sfmc', { schema: sfmcCredentialSchema, testAdapter: adapt(sfmcTestCredentials) }],
    ['paylocity', { schema: paylocityCredentialSchema, testAdapter: adapt(paylocityTestCredentials) }],
    ['aws-redshift', { schema: awsRedshiftCredentialSchema, testAdapter: adapt(awsRedshiftTestCredentials) }],
    ['cvent', { schema: cventCredentialSchema, testAdapter: adapt(cventTestCredentials) }],
    ['coupa', { schema: coupaCredentialSchema, testAdapter: adapt(coupaTestCredentials) }],
    ['azure-cosmos-db', { schema: azureCosmosCredentialSchema, testAdapter: adapt(azureCosmosTestCredentials) }],
    ['domo', { schema: domoCredentialSchema, testAdapter: adapt(domoTestCredentials) }],
    ['sugarcrm', { schema: sugarcrmCredentialSchema, testAdapter: sugarcrmTestWithSsrfGate }],
    ['zoominfo', { schema: zoominfoCredentialSchema, testAdapter: adapt(zoominfoTestCredentials) }],
    ['anaplan', { schema: anaplanCredentialSchema, testAdapter: adapt(anaplanTestCredentials) }],
    ['ldap', { schema: ldapCredentialSchema, testAdapter: ldapTestCredentials }],
    ['adroll', { schema: adrollCredentialSchema, testAdapter: adapt(adrollTestCredentials) }],
    ['onelogin', { schema: oneloginCredentialSchema, testAdapter: adapt(oneloginTestCredentials) }],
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
 * adapters. Returns `null` when the URL passes the SSRF gate, or
 * `{ ok: false, reason }` when it does not — so the adapter result shape stays
 * consistent with the rest of the registry.
 *
 * C3 doc/behaviour fix: this helper NEVER throws. The `try/catch` is
 * deliberately broad — it catches BOTH an SSRF-gate violation AND an
 * invalid-URL-format parse error from `assertPublicUrlAsync`, mapping either to
 * the same fail-closed `{ ok: false, reason }`. (The prior JSDoc claimed it
 * "throws on invalid URL format"; it does not, and callers rely on the
 * never-throw contract — e.g. `<vendor>TestWithSsrfGate` returns `block`
 * directly without a try/catch.)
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
  return adapt(ollamaTestCredentials)(fields);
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
  return adapt(redisStreamsTestCredentials)(fields);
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
  return adapt(rabbitmqTestCredentials)(fields);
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
  return adapt(sftpTestCredentials)(fields);
}

async function databricksTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const host = fields.host;
  if (typeof host === 'string' && host) {
    const block = await assertHostField(host, 'host');
    if (block) return block;
  }
  return adapt(databricksTestCredentials)(fields);
}

async function oktaTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return adapt(oktaTestCredentials)(fields);
}

async function zuoraTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(zuoraTestCredentials)(fields);
}

async function gitlabTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  // baseUrl is optional for GitLab (defaults to gitlab.com when absent)
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(gitlabTestCredentials)(fields);
}

async function woocommerceTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const storeUrl = fields.storeUrl;
  if (typeof storeUrl === 'string' && storeUrl) {
    const block = await assertUrlField(storeUrl, 'storeUrl');
    if (block) return block;
  }
  return adapt(woocommerceTestCredentials)(fields);
}

async function canvasTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return adapt(canvasTestCredentials)(fields);
}

async function magentoTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const domain = fields.domain;
  if (typeof domain === 'string' && domain) {
    const block = await assertHostField(domain, 'domain');
    if (block) return block;
  }
  return adapt(magentoTestCredentials)(fields);
}

async function connectwiseTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const siteUrl = fields.siteUrl;
  if (typeof siteUrl === 'string' && siteUrl) {
    const block = await assertUrlField(siteUrl, 'siteUrl');
    if (block) return block;
  }
  return adapt(connectwiseTestCredentials)(fields);
}

async function elasticsearchTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(elasticsearchTestCredentials)(fields);
}

async function splunkTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(splunkTestCredentials)(fields);
}

async function shopwareTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(shopwareTestCredentials)(fields);
}

async function sugarcrmTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const instanceUrl = fields.instanceUrl;
  if (typeof instanceUrl === 'string' && instanceUrl) {
    const block = await assertUrlField(instanceUrl, 'instanceUrl');
    if (block) return block;
  }
  return adapt(sugarcrmTestCredentials)(fields);
}
