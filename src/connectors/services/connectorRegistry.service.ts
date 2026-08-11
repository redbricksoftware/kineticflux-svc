import { BadRequestException, Injectable, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { CredentialTestResponseDTO, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import {
  activecampaignCredentialSchema,
  activecampaignTestCredentials,
  adpCredentialSchema,
  adpTestCredentials,
  adrollCredentialSchema,
  adrollTestCredentials,
  aircallCredentialSchema,
  aircallTestCredentials,
  airtableCredentialSchema,
  airtableTestCredentials,
  algoliaCredentialSchema,
  algoliaTestCredentials,
  amplitudeCredentialSchema,
  amplitudeTestCredentials,
  anaplanCredentialSchema,
  anaplanTestCredentials,
  anthropicCredentialSchema,
  anthropicTestCredentials,
  asanaCredentialSchema,
  asanaTestCredentials,
  auth0CredentialSchema,
  auth0TestCredentials,
  awsBedrockCredentialSchema,
  awsComprehendCredentialSchema,
  awsDynamodbCredentialSchema,
  awsKinesisCredentialSchema,
  awsLambdaCredentialSchema,
  awsRedshiftCredentialSchema,
  awsSnsCredentialSchema,
  azureBlobCredentialSchema,
  azureCosmosCredentialSchema,
  azureOpenaiCredentialSchema,
  azureOpenaiTestCredentials,
  bamboohrCredentialSchema,
  bamboohrTestCredentials,
  bigcommerceCredentialSchema,
  bigcommerceTestCredentials,
  bigqueryCredentialSchema,
  bitbucketCredentialSchema,
  bitbucketTestCredentials,
  bitlyCredentialSchema,
  bitlyTestCredentials,
  boxCredentialSchema,
  boxTestCredentials,
  braintreeCredentialSchema,
  braintreeTestCredentials,
  calendlyCredentialSchema,
  calendlyTestCredentials,
  campaignMonitorCredentialSchema,
  campaignMonitorTestCredentials,
  canvasCredentialSchema,
  canvasTestCredentials,
  chargebeeCredentialSchema,
  chargebeeTestCredentials,
  chartmogulCredentialSchema,
  chartmogulTestCredentials,
  circleciCredentialSchema,
  circleciTestCredentials,
  clearbitCredentialSchema,
  clearbitTestCredentials,
  clickupCredentialSchema,
  clickupTestCredentials,
  cloudflareCredentialSchema,
  cloudflareTestCredentials,
  codaCredentialSchema,
  codaTestCredentials,
  cohereCredentialSchema,
  cohereTestCredentials,
  confluenceCredentialSchema,
  confluenceTestCredentials,
  connectwiseCredentialSchema,
  connectwiseTestCredentials,
  constantcontactCredentialSchema,
  constantcontactTestCredentials,
  contentfulCredentialSchema,
  contentfulTestCredentials,
  copperCredentialSchema,
  copperTestCredentials,
  coupaCredentialSchema,
  coupaTestCredentials,
  cventCredentialSchema,
  cventTestCredentials,
  databricksCredentialSchema,
  databricksTestCredentials,
  datadogCredentialSchema,
  datadogTestCredentials,
  deepgramCredentialSchema,
  deepgramTestCredentials,
  digitaloceanCredentialSchema,
  digitaloceanTestCredentials,
  discordCredentialSchema,
  docparserCredentialSchema,
  docparserTestCredentials,
  docusignCredentialSchema,
  docusignTestCredentials,
  domoCredentialSchema,
  domoTestCredentials,
  driftCredentialSchema,
  driftTestCredentials,
  dropboxCredentialSchema,
  dropboxTestCredentials,
  dynamics365CredentialSchema,
  dynamics365TestCredentials,
  elasticsearchCredentialSchema,
  elasticsearchTestCredentials,
  elevenlabsCredentialSchema,
  elevenlabsTestCredentials,
  eventbriteCredentialSchema,
  eventbriteTestCredentials,
  facebookCredentialSchema,
  facebookTestCredentials,
  formstackCredentialSchema,
  formstackTestCredentials,
  freshdeskCredentialSchema,
  freshdeskTestCredentials,
  freshserviceCredentialSchema,
  freshserviceTestCredentials,
  frontCredentialSchema,
  frontTestCredentials,
  gcsCredentialSchema,
  geminiCredentialSchema,
  geminiTestCredentials,
  genericHttpCredentialSchema,
  githubCredentialSchema,
  gitlabCredentialSchema,
  gitlabTestCredentials,
  googleCredentialSchema,
  googleTestCredentials,
  greenhouseCredentialSchema,
  greenhouseTestCredentials,
  groqCredentialSchema,
  groqTestCredentials,
  gustoCredentialSchema,
  gustoTestCredentials,
  harvestCredentialSchema,
  harvestTestCredentials,
  helpscoutCredentialSchema,
  helpscoutTestCredentials,
  hubspotCredentialSchema,
  huggingfaceCredentialSchema,
  huggingfaceTestCredentials,
  hunterCredentialSchema,
  hunterTestCredentials,
  instagramCredentialSchema,
  instagramTestCredentials,
  intercomCredentialSchema,
  ironcladCredentialSchema,
  ironcladTestCredentials,
  iterableCredentialSchema,
  iterableTestCredentials,
  jiraCredentialSchema,
  jobviteCredentialSchema,
  jobviteTestCredentials,
  jumpcloudCredentialSchema,
  jumpcloudTestCredentials,
  kafkaCredentialSchema,
  klaviyoCredentialSchema,
  klaviyoTestCredentials,
  launchdarklyCredentialSchema,
  launchdarklyTestCredentials,
  ldapCredentialSchema,
  leverCredentialSchema,
  leverTestCredentials,
  linearCredentialSchema,
  linkedinCredentialSchema,
  linkedinTestCredentials,
  m365CredentialSchema,
  m365TestCredentials,
  magentoCredentialSchema,
  magentoTestCredentials,
  mailchimpCredentialSchema,
  mailchimpTestCredentials,
  mailgunCredentialSchema,
  mailgunTestCredentials,
  marketoCredentialSchema,
  marketoTestCredentials,
  maxioCredentialSchema,
  maxioTestCredentials,
  mcpCredentialSchema,
  mistralCredentialSchema,
  mistralTestCredentials,
  mixpanelCredentialSchema,
  mixpanelTestCredentials,
  mondayCredentialSchema,
  mondayTestCredentials,
  mongodbCredentialSchema,
  mongodbTestCredentials,
  mssqlCredentialSchema,
  mysqlCredentialSchema,
  newrelicCredentialSchema,
  newrelicTestCredentials,
  notionCredentialSchema,
  oktaCredentialSchema,
  oktaTestCredentials,
  ollamaCredentialSchema,
  ollamaTestCredentials,
  oneloginCredentialSchema,
  oneloginTestCredentials,
  openrouterCredentialSchema,
  openrouterTestCredentials,
  openaiCredentialSchema,
  openaiTestCredentials,
  orderfulCredentialSchema,
  orderfulTestCredentials,
  orttoCredentialSchema,
  orttoTestCredentials,
  outreachCredentialSchema,
  outreachTestCredentials,
  pagerdutyCredentialSchema,
  pagerdutyTestCredentials,
  pandadocCredentialSchema,
  pandadocTestCredentials,
  paylocityCredentialSchema,
  paylocityTestCredentials,
  paypalCredentialSchema,
  paypalTestCredentials,
  pendoCredentialSchema,
  pendoTestCredentials,
  perplexityCredentialSchema,
  perplexityTestCredentials,
  pineconeCredentialSchema,
  pineconeTestCredentials,
  pinterestCredentialSchema,
  pinterestTestCredentials,
  pipedriveCredentialSchema,
  pipedriveTestCredentials,
  postgresCredentialSchema,
  postmarkCredentialSchema,
  postmarkTestCredentials,
  powerBiCredentialSchema,
  powerBiTestCredentials,
  pubsubCredentialSchema,
  qdrantCredentialSchema,
  qdrantTestCredentials,
  qualarooCredentialSchema,
  qualarooTestCredentials,
  qualtricsCredentialSchema,
  qualtricsTestCredentials,
  quickbaseCredentialSchema,
  quickbaseTestCredentials,
  quickbooksCredentialSchema,
  quickbooksTestCredentials,
  rabbitmqCredentialSchema,
  recurlyCredentialSchema,
  recurlyTestCredentials,
  redisStreamsCredentialSchema,
  renderCredentialSchema,
  renderTestCredentials,
  ringcentralCredentialSchema,
  ringcentralTestCredentials,
  s3CredentialSchema,
  salesforceCredentialSchema,
  salesloftCredentialSchema,
  salesloftTestCredentials,
  segmentCredentialSchema,
  segmentTestCredentials,
  sendgridCredentialSchema,
  sendgridTestCredentials,
  sentryCredentialSchema,
  sentryTestCredentials,
  serpapiCredentialSchema,
  serpapiTestCredentials,
  servicenowCredentialSchema,
  servicenowTestCredentials,
  sfmcCredentialSchema,
  sfmcTestCredentials,
  sftpCredentialSchema,
  shipstationCredentialSchema,
  shipstationTestCredentials,
  shopifyCredentialSchema,
  shopifyTestCredentials,
  shopwareCredentialSchema,
  shopwareTestCredentials,
  slackCredentialSchema,
  smartrecruitersCredentialSchema,
  smartrecruitersTestCredentials,
  smartsheetCredentialSchema,
  smartsheetTestCredentials,
  smtpCredentialSchema,
  smtpTestCredentials,
  snowflakeCredentialSchema,
  splunkCredentialSchema,
  splunkTestCredentials,
  squareCredentialSchema,
  squareTestCredentials,
  sqsCredentialSchema,
  stripeCredentialSchema,
  sugarcrmCredentialSchema,
  sugarcrmTestCredentials,
  surveymonkeyCredentialSchema,
  surveymonkeyTestCredentials,
  tableauCredentialSchema,
  tableauTestCredentials,
  telegramCredentialSchema,
  telegramTestCredentials,
  todoistCredentialSchema,
  todoistTestCredentials,
  togglCredentialSchema,
  togglTestCredentials,
  treasuredataCredentialSchema,
  treasuredataTestCredentials,
  trelloCredentialSchema,
  trelloTestCredentials,
  twilioCredentialSchema,
  twilioTestCredentials,
  typeformCredentialSchema,
  typeformTestCredentials,
  unbounceCredentialSchema,
  unbounceTestCredentials,
  vercelCredentialSchema,
  vercelTestCredentials,
  vertexAiCredentialSchema,
  webflowCredentialSchema,
  whatsappCredentialSchema,
  whatsappTestCredentials,
  webflowTestCredentials,
  weaviateCredentialSchema,
  weaviateTestCredentials,
  woocommerceCredentialSchema,
  woocommerceTestCredentials,
  workableCredentialSchema,
  workableTestCredentials,
  wrikeCredentialSchema,
  wrikeTestCredentials,
  wufooCredentialSchema,
  wufooTestCredentials,
  xeroCredentialSchema,
  xeroTestCredentials,
  yotpoCredentialSchema,
  yotpoTestCredentials,
  youtubeCredentialSchema,
  youtubeTestCredentials,
  zendeskCredentialSchema,
  zerobounceCredentialSchema,
  zerobounceTestCredentials,
  zohoBooksCredentialSchema,
  zohoBooksTestCredentials,
  zohoCrmCredentialSchema,
  zohoCrmTestCredentials,
  zohoDeskCredentialSchema,
  zohoDeskTestCredentials,
  zoomCredentialSchema,
  zoomTestCredentials,
  zoominfoCredentialSchema,
  zoominfoTestCredentials,
  zuoraCredentialSchema,
  zuoraTestCredentials,
} from '@kineticflux/runner/credentials';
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

/**
 * `adapt` for the 35 SDK-backed probes, which live behind
 * `@kineticflux/runner/credentials/probes/<vendor>` instead of the driver-free
 * `/credentials` entry (F4).
 *
 * A credential test is user-initiated and one vendor at a time, so the vendor
 * SDK is paid for only when someone actually tests that vendor — where it used
 * to be ~572 MB of jsforce/googleapis/snowflake-sdk/@aws-sdk evaluated in svc's
 * boot path, in the internet-facing tier, next to the JWT secrets and the DB
 * writer. Node's module cache makes repeat tests free.
 *
 * The returned adapter is a drop-in for `adapt(...)`, INCLUDING inside the
 * `<vendor>TestWithSsrfGate` wrappers: those await their `assertUrlField` /
 * `assertHostField` gate and only then call this, so the gate still runs before
 * the SDK is even loaded.
 */
function lazyProbe<M, F extends object>(
  load: () => Promise<M>,
  pick: (module: M) => (fields: F) => Promise<TestAdapterResult>,
): TestAdapter {
  return async (fields: Record<string, unknown>) => pick(await load())(fields as F);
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
    ['s3', { schema: s3CredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/s3'), (m) => m.s3TestCredentials) }],
    ['sftp', { schema: sftpCredentialSchema, testAdapter: sftpTestWithSsrfGate }],
    ['stripe', { schema: stripeCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/stripe'), (m) => m.stripeTestCredentials) }],
    ['hubspot', { schema: hubspotCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/hubspot'), (m) => m.hubspotTestCredentials) }],
    ['pipedrive', { schema: pipedriveCredentialSchema, testAdapter: adapt(pipedriveTestCredentials) }],
    ['calendly', { schema: calendlyCredentialSchema, testAdapter: adapt(calendlyTestCredentials) }],
    ['azure-blob', { schema: azureBlobCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/azure-blob'), (m) => m.azureBlobTestCredentials) }],
    ['salesforce', { schema: salesforceCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/salesforce'), (m) => m.salesforceTestCredentials) }],
    ['anthropic', { schema: anthropicCredentialSchema, testAdapter: adapt(anthropicTestCredentials) }],
    ['openai', { schema: openaiCredentialSchema, testAdapter: adapt(openaiTestCredentials) }],
    ['ollama', { schema: ollamaCredentialSchema, testAdapter: ollamaTestWithSsrfGate }],
    ['cohere', { schema: cohereCredentialSchema, testAdapter: adapt(cohereTestCredentials) }],
    ['deepgram', { schema: deepgramCredentialSchema, testAdapter: adapt(deepgramTestCredentials) }],
    ['elevenlabs', { schema: elevenlabsCredentialSchema, testAdapter: adapt(elevenlabsTestCredentials) }],
    ['twilio', { schema: twilioCredentialSchema, testAdapter: adapt(twilioTestCredentials) }],
    ['aws-sns', { schema: awsSnsCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-sns'), (m) => m.awsSnsTestCredentials) }],
    ['discord', { schema: discordCredentialSchema }],
    ['sendgrid', { schema: sendgridCredentialSchema, testAdapter: adapt(sendgridTestCredentials) }],
    ['smtp', { schema: smtpCredentialSchema, testAdapter: adapt(smtpTestCredentials) }],
    ['postgres', { schema: postgresCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/postgres'), (m) => m.postgresTestCredentials) }],
    ['mysql', { schema: mysqlCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/mysql'), (m) => m.mysqlTestCredentials) }],
    ['mssql', { schema: mssqlCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/mssql'), (m) => m.mssqlTestCredentials) }],
    ['google', { schema: googleCredentialSchema, testAdapter: adapt(googleTestCredentials) }],
    ['slack', { schema: slackCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/slack'), (m) => m.slackTestCredentials) }],
    ['generic_http', { schema: genericHttpCredentialSchema }],
    ['zendesk', { schema: zendeskCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/zendesk'), (m) => m.zendeskTestCredentials) }],
    ['gcs', { schema: gcsCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/gcs'), (m) => m.gcsTestCredentials) }],
    ['bigquery', { schema: bigqueryCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/bigquery'), (m) => m.bigqueryTestCredentials) }],
    ['github', { schema: githubCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/github'), (m) => m.githubTestCredentials) }],
    ['m365', { schema: m365CredentialSchema, testAdapter: adapt(m365TestCredentials) }],
    ['snowflake', { schema: snowflakeCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/snowflake'), (m) => m.snowflakeTestCredentials) }],
    ['databricks', { schema: databricksCredentialSchema, testAdapter: databricksTestWithSsrfGate }],
    ['sqs', { schema: sqsCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/sqs'), (m) => m.sqsTestCredentials) }],
    ['kafka', { schema: kafkaCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/kafka'), (m) => m.kafkaTestCredentials) }],
    ['pubsub', { schema: pubsubCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/pubsub'), (m) => m.pubsubTestCredentials) }],
    ['airtable', { schema: airtableCredentialSchema, testAdapter: adapt(airtableTestCredentials) }],
    ['notion', { schema: notionCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/notion'), (m) => m.notionTestCredentials) }],
    ['mcp', { schema: mcpCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/mcp'), (m) => m.mcpTestCredentials) }],
    ['intercom', { schema: intercomCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/intercom'), (m) => m.intercomTestCredentials) }],
    ['shopify', { schema: shopifyCredentialSchema, testAdapter: adapt(shopifyTestCredentials) }],
    ['jira', { schema: jiraCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/jira'), (m) => m.jiraTestCredentials) }],
    ['linear', { schema: linearCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/linear'), (m) => m.linearTestCredentials) }],
    ['redis-streams', { schema: redisStreamsCredentialSchema, testAdapter: redisStreamsTestWithSsrfGate }],
    ['rabbitmq', { schema: rabbitmqCredentialSchema, testAdapter: rabbitmqTestWithSsrfGate }],
    ['mistral', { schema: mistralCredentialSchema, testAdapter: adapt(mistralTestCredentials) }],
    ['perplexity', { schema: perplexityCredentialSchema, testAdapter: adapt(perplexityTestCredentials) }],
    ['groq', { schema: groqCredentialSchema, testAdapter: adapt(groqTestCredentials) }],
    ['openrouter', { schema: openrouterCredentialSchema, testAdapter: adapt(openrouterTestCredentials) }],
    ['gemini', { schema: geminiCredentialSchema, testAdapter: adapt(geminiTestCredentials) }],
    ['azure-openai', { schema: azureOpenaiCredentialSchema, testAdapter: adapt(azureOpenaiTestCredentials) }],
    ['aws-bedrock', { schema: awsBedrockCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-bedrock'), (m) => m.awsBedrockTestCredentials) }],
    ['vertex-ai', { schema: vertexAiCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/vertex-ai'), (m) => m.vertexAiTestCredentials) }],
    ['pinecone', { schema: pineconeCredentialSchema, testAdapter: adapt(pineconeTestCredentials) }],
    ['qdrant', { schema: qdrantCredentialSchema, testAdapter: qdrantTestWithSsrfGate }],
    ['weaviate', { schema: weaviateCredentialSchema, testAdapter: weaviateTestWithSsrfGate }],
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
    ['aws-lambda', { schema: awsLambdaCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-lambda'), (m) => m.awsLambdaTestCredentials) }],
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
    ['huggingface', { schema: huggingfaceCredentialSchema, testAdapter: adapt(huggingfaceTestCredentials) }],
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
    ['aws-dynamodb', { schema: awsDynamodbCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-dynamodb'), (m) => m.awsDynamodbTestCredentials) }],
    ['aws-kinesis', { schema: awsKinesisCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-kinesis'), (m) => m.awsKinesisTestCredentials) }],
    ['aws-comprehend', { schema: awsComprehendCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-comprehend'), (m) => m.awsComprehendTestCredentials) }],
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
    ['aws-redshift', { schema: awsRedshiftCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/aws-redshift'), (m) => m.awsRedshiftTestCredentials) }],
    ['cvent', { schema: cventCredentialSchema, testAdapter: adapt(cventTestCredentials) }],
    ['coupa', { schema: coupaCredentialSchema, testAdapter: adapt(coupaTestCredentials) }],
    ['azure-cosmos-db', { schema: azureCosmosCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/azure-cosmos-db'), (m) => m.azureCosmosTestCredentials) }],
    ['domo', { schema: domoCredentialSchema, testAdapter: adapt(domoTestCredentials) }],
    ['sugarcrm', { schema: sugarcrmCredentialSchema, testAdapter: sugarcrmTestWithSsrfGate }],
    ['zoominfo', { schema: zoominfoCredentialSchema, testAdapter: adapt(zoominfoTestCredentials) }],
    ['anaplan', { schema: anaplanCredentialSchema, testAdapter: adapt(anaplanTestCredentials) }],
    ['ldap', { schema: ldapCredentialSchema, testAdapter: lazyProbe(() => import('@kineticflux/runner/credentials/probes/ldap'), (m) => m.ldapTestCredentials) }],
    ['adroll', { schema: adrollCredentialSchema, testAdapter: adapt(adrollTestCredentials) }],
    ['onelogin', { schema: oneloginCredentialSchema, testAdapter: adapt(oneloginTestCredentials) }],
    ['gusto', { schema: gustoCredentialSchema, testAdapter: adapt(gustoTestCredentials) }],
    ['square', { schema: squareCredentialSchema, testAdapter: adapt(squareTestCredentials) }],
    ['whatsapp', { schema: whatsappCredentialSchema, testAdapter: adapt(whatsappTestCredentials) }],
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
  return lazyProbe(() => import('@kineticflux/runner/credentials/probes/redis-streams'), (m) => m.redisStreamsTestCredentials)(fields);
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
  return lazyProbe(() => import('@kineticflux/runner/credentials/probes/rabbitmq'), (m) => m.rabbitmqTestCredentials)(fields);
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
  return lazyProbe(() => import('@kineticflux/runner/credentials/probes/sftp'), (m) => m.sftpTestCredentials)(fields);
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

async function qdrantTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(qdrantTestCredentials)(fields);
}

async function weaviateTestWithSsrfGate(fields: Record<string, unknown>): Promise<{ ok: true } | { ok: false; reason: string }> {
  const baseUrl = fields.baseUrl;
  if (typeof baseUrl === 'string' && baseUrl) {
    const block = await assertUrlField(baseUrl, 'baseUrl');
    if (block) return block;
  }
  return adapt(weaviateTestCredentials)(fields);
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
