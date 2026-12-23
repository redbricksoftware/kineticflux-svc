import { BadRequestException, Injectable, Logger, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { DeadlineExceededError, withDeadline } from '../../shared/withDeadline.js';
import { kafkaUsesTls } from '../utils/kafkaTls.js';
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
  webflowTestCredentials,
  weaviateCredentialSchema,
  weaviateTestCredentials,
  whatsappCredentialSchema,
  whatsappTestCredentials,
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
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { CredentialSsrfGuardService, isMalformedUrlError } from './credentialSsrfGuard.service.js';
import { matchesRequiredWhen } from '../utils/credsRemoval.util.js';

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
export type TestAdapter = (fields: Record<string, unknown>) => Promise<TestAdapterResult>;

/**
 * Runtime shape check for an adapter's return value. Adapters are third-party-ish
 * code (runner probes reached through a dynamic import), so `run()` verifies the
 * contract instead of trusting the type — a probe that resolves `undefined` or a
 * `{ ok: false }` with no reason would otherwise produce a malformed
 * CredentialTestResponseDTO (CONNREG-1-5).
 */
function isTestAdapterResult(value: unknown): value is TestAdapterResult {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { ok?: unknown; reason?: unknown };
  if (candidate.ok === true) return true;
  return candidate.ok === false && typeof candidate.reason === 'string';
}

/**
 * The reason surfaced when the ADAPTER (not the vendor) is what failed. Kept
 * detail-free on purpose — see `run()`.
 */
const ADAPTER_FAILURE_REASON = 'The connector test could not be completed. This is a problem with the connector itself, not with the credentials — please retry, and report it if it persists.';

/** For all of a test. The probes that have a limit of their own stop earlier, after 30 seconds at most. (svc-035-03) */
const ADAPTER_DEADLINE_MS = 35_000;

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
 * The gate lets a choice through as the string that the form sends: a probe that takes
 * a boolean for it needs a conversion here, as kafka has.
 *
 * Adapters that already accept `Record<string, unknown>` are assigned directly
 * without `adapt()`; SSRF-gated vendors wrap theirs in `withSsrfGate(...)`.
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
 * The returned adapter is a drop-in for `adapt(...)`, INCLUDING as the inner
 * adapter of `withSsrfGate(...)`: the gate awaits its `assertUrlField` /
 * `assertHostField` check and only then calls this, so a blocked host never
 * loads the SDK at all.
 */
function lazyProbe<M, F extends object>(load: () => Promise<M>, pick: (module: M) => (fields: F) => Promise<TestAdapterResult>): TestAdapter {
  return async (fields: Record<string, unknown>) => pick(await load())(fields as F);
}

export interface ConnectorRegistration {
  schema: CredentialSchemaDTO;
  /** Absent for vendors with `schema.testable === false` (verified by the
   *  completeness spec). */
  testAdapter?: TestAdapter;
}

/**
 * The public, iteration-safe projection of a registration returned by
 * `entries()`. Deliberately OMITS the callable `testAdapter`.
 *
 * `entries()` used to hand back the raw `ConnectorRegistration`, whose
 * `testAdapter` is a public function — so any holder of the service could call
 * `reg.testAdapter(fields)` directly and bypass BOTH gates `validateAndRun`
 * owns (the shape gate AND the layer-1 `CredentialSsrfGuardService`). For a
 * URL-bearing vendor with no `withSsrfGate` wrapper of its own (salesforce, s3,
 * mcp, azure-openai, sqs, ldap, dynamics365, tableau, ortto, docusign) that was
 * ungated SSRF from svc's internet-facing process, and it made the
 * "one chokepoint / no way to reach an adapter without passing the guard" claim
 * on `validateAndRun` an aspiration rather than a structural guarantee (C-F2).
 *
 * Running an adapter is now reachable ONLY through `validateAndRun`. This view
 * carries just what read-only consumers legitimately need: the schema, whether a
 * test adapter exists at all, and the SSRF gate the adapter carries (so the CI
 * alignment invariant can assert the table and the registry agree).
 */
export interface ConnectorRegistrationView {
  readonly schema: CredentialSchemaDTO;
  /** True iff a test adapter is registered — mirrors `schema.testable`. */
  readonly testable: boolean;
  /** The SSRF gate the registered adapter carries, or `undefined`. */
  readonly ssrfGate?: SsrfGateSpec;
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
 *
 * WHY THE ~190 ROWS ARE STILL HAND-WRITTEN (CONNREG-1-6). Every field of a row
 * is derivable from what the runner already publishes, and the runner generates
 * its own side (`scripts/generate-credentials-entry.ts`, gated by
 * `npm run check:credentials`):
 *   - the Map KEY is `schema.vendor` (the completeness spec already pins key ===
 *     schema.vendor), so a generator importing `@kineticflux/runner/credentials`
 *     can read it off the schema object instead of guessing a slug from an
 *     export name;
 *   - `testAdapter` is present iff `schema.testable`, also already pinned;
 *   - `lazyProbe` vs `adapt` follows purely from whether the runner emitted a
 *     `credentials/probes/<vendor>` module (its HEAVY_PROBE_VENDORS set).
 * Two things would stay hand-written OVERLAYS: `SSRF_GATED_VENDORS` below, and
 * any vendor needing a bespoke adapter. Deferred rather than rejected: the
 * generator's payoff is line count and merge-conflict frequency, not
 * correctness — the two CI invariants (testable<->testAdapter, and the gate-table
 * alignment added with CONNREG-1-2) already make the omissions that matter fail
 * the build — and switching over lands a ~1000-line mechanical diff through a
 * security-sensitive file, which wants its own review pass, not a ride-along.
 */
@Injectable()
export class ConnectorRegistryService {
  private readonly logger = new Logger(ConnectorRegistryService.name);

  /**
   * `CredentialSsrfGuardService` is injected — not optional — because
   * `validateAndRun` is the credential-test CHOKEPOINT and the guard is one of
   * the three gates it owns (CONNREG-1-1). A caller that could construct this
   * service without the guard could construct an ungated chokepoint, which is
   * the exact hazard the fold was made to remove. Both services are providers of
   * `ConnectorsModule`, and the guard imports nothing from this file, so there is
   * no module cycle.
   */
  constructor(private readonly ssrfGuard: CredentialSsrfGuardService) {}

  private readonly registry: ReadonlyMap<string, ConnectorRegistration> = new Map([
    ['adp', { schema: adpCredentialSchema, testAdapter: adapt(adpTestCredentials) }],
    [
      's3',
      {
        schema: s3CredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/s3'),
          (m) => m.s3TestCredentials,
        ),
      },
    ],
    [
      'sftp',
      {
        schema: sftpCredentialSchema,
        testAdapter: withSsrfGate(
          'sftp',
          lazyProbe(
            () => import('@kineticflux/runner/credentials/probes/sftp'),
            (m) => m.sftpTestCredentials,
          ),
        ),
      },
    ],
    [
      'stripe',
      {
        schema: stripeCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/stripe'),
          (m) => m.stripeTestCredentials,
        ),
      },
    ],
    [
      'hubspot',
      {
        schema: hubspotCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/hubspot'),
          (m) => m.hubspotTestCredentials,
        ),
      },
    ],
    ['pipedrive', { schema: pipedriveCredentialSchema, testAdapter: adapt(pipedriveTestCredentials) }],
    ['calendly', { schema: calendlyCredentialSchema, testAdapter: adapt(calendlyTestCredentials) }],
    [
      'azure-blob',
      {
        schema: azureBlobCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/azure-blob'),
          (m) => m.azureBlobTestCredentials,
        ),
      },
    ],
    [
      'salesforce',
      {
        schema: salesforceCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/salesforce'),
          (m) => m.salesforceTestCredentials,
        ),
      },
    ],
    ['anthropic', { schema: anthropicCredentialSchema, testAdapter: adapt(anthropicTestCredentials) }],
    ['openai', { schema: openaiCredentialSchema, testAdapter: adapt(openaiTestCredentials) }],
    ['ollama', { schema: ollamaCredentialSchema, testAdapter: withSsrfGate('ollama', adapt(ollamaTestCredentials)) }],
    ['cohere', { schema: cohereCredentialSchema, testAdapter: adapt(cohereTestCredentials) }],
    ['deepgram', { schema: deepgramCredentialSchema, testAdapter: adapt(deepgramTestCredentials) }],
    ['elevenlabs', { schema: elevenlabsCredentialSchema, testAdapter: adapt(elevenlabsTestCredentials) }],
    ['twilio', { schema: twilioCredentialSchema, testAdapter: adapt(twilioTestCredentials) }],
    [
      'aws-sns',
      {
        schema: awsSnsCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-sns'),
          (m) => m.awsSnsTestCredentials,
        ),
      },
    ],
    ['discord', { schema: discordCredentialSchema }],
    ['sendgrid', { schema: sendgridCredentialSchema, testAdapter: adapt(sendgridTestCredentials) }],
    ['smtp', { schema: smtpCredentialSchema, testAdapter: adapt(smtpTestCredentials) }],
    [
      'postgres',
      {
        schema: postgresCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/postgres'),
          (m) => m.postgresTestCredentials,
        ),
      },
    ],
    [
      'mysql',
      {
        schema: mysqlCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/mysql'),
          (m) => m.mysqlTestCredentials,
        ),
      },
    ],
    [
      'mssql',
      {
        schema: mssqlCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/mssql'),
          (m) => m.mssqlTestCredentials,
        ),
      },
    ],
    ['google', { schema: googleCredentialSchema, testAdapter: adapt(googleTestCredentials) }],
    [
      'slack',
      {
        schema: slackCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/slack'),
          (m) => m.slackTestCredentials,
        ),
      },
    ],
    ['generic_http', { schema: genericHttpCredentialSchema }],
    [
      'zendesk',
      {
        schema: zendeskCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/zendesk'),
          (m) => m.zendeskTestCredentials,
        ),
      },
    ],
    [
      'gcs',
      {
        schema: gcsCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/gcs'),
          (m) => m.gcsTestCredentials,
        ),
      },
    ],
    [
      'bigquery',
      {
        schema: bigqueryCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/bigquery'),
          (m) => m.bigqueryTestCredentials,
        ),
      },
    ],
    [
      'github',
      {
        schema: githubCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/github'),
          (m) => m.githubTestCredentials,
        ),
      },
    ],
    ['m365', { schema: m365CredentialSchema, testAdapter: adapt(m365TestCredentials) }],
    [
      'snowflake',
      {
        schema: snowflakeCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/snowflake'),
          (m) => m.snowflakeTestCredentials,
        ),
      },
    ],
    ['databricks', { schema: databricksCredentialSchema, testAdapter: withSsrfGate('databricks', adapt(databricksTestCredentials)) }],
    [
      'sqs',
      {
        schema: sqsCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/sqs'),
          (m) => m.sqsTestCredentials,
        ),
      },
    ],
    [
      'kafka',
      {
        schema: kafkaCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/kafka'),
          (m) => (fields: Parameters<typeof m.kafkaTestCredentials>[0]) => m.kafkaTestCredentials({ ...fields, ssl: kafkaUsesTls(fields.ssl) }),
        ),
      },
    ],
    [
      'pubsub',
      {
        schema: pubsubCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/pubsub'),
          (m) => m.pubsubTestCredentials,
        ),
      },
    ],
    ['airtable', { schema: airtableCredentialSchema, testAdapter: adapt(airtableTestCredentials) }],
    [
      'notion',
      {
        schema: notionCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/notion'),
          (m) => m.notionTestCredentials,
        ),
      },
    ],
    [
      'mcp',
      {
        schema: mcpCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/mcp'),
          (m) => m.mcpTestCredentials,
        ),
      },
    ],
    [
      'intercom',
      {
        schema: intercomCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/intercom'),
          (m) => m.intercomTestCredentials,
        ),
      },
    ],
    ['shopify', { schema: shopifyCredentialSchema, testAdapter: adapt(shopifyTestCredentials) }],
    [
      'jira',
      {
        schema: jiraCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/jira'),
          (m) => m.jiraTestCredentials,
        ),
      },
    ],
    [
      'linear',
      {
        schema: linearCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/linear'),
          (m) => m.linearTestCredentials,
        ),
      },
    ],
    [
      'redis-streams',
      {
        schema: redisStreamsCredentialSchema,
        testAdapter: withSsrfGate(
          'redis-streams',
          lazyProbe(
            () => import('@kineticflux/runner/credentials/probes/redis-streams'),
            (m) => m.redisStreamsTestCredentials,
          ),
        ),
      },
    ],
    [
      'rabbitmq',
      {
        schema: rabbitmqCredentialSchema,
        testAdapter: withSsrfGate(
          'rabbitmq',
          lazyProbe(
            () => import('@kineticflux/runner/credentials/probes/rabbitmq'),
            (m) => m.rabbitmqTestCredentials,
          ),
        ),
      },
    ],
    ['mistral', { schema: mistralCredentialSchema, testAdapter: adapt(mistralTestCredentials) }],
    ['perplexity', { schema: perplexityCredentialSchema, testAdapter: adapt(perplexityTestCredentials) }],
    ['groq', { schema: groqCredentialSchema, testAdapter: adapt(groqTestCredentials) }],
    ['openrouter', { schema: openrouterCredentialSchema, testAdapter: adapt(openrouterTestCredentials) }],
    ['gemini', { schema: geminiCredentialSchema, testAdapter: adapt(geminiTestCredentials) }],
    ['azure-openai', { schema: azureOpenaiCredentialSchema, testAdapter: adapt(azureOpenaiTestCredentials) }],
    [
      'aws-bedrock',
      {
        schema: awsBedrockCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-bedrock'),
          (m) => m.awsBedrockTestCredentials,
        ),
      },
    ],
    [
      'vertex-ai',
      {
        schema: vertexAiCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/vertex-ai'),
          (m) => m.vertexAiTestCredentials,
        ),
      },
    ],
    ['pinecone', { schema: pineconeCredentialSchema, testAdapter: adapt(pineconeTestCredentials) }],
    ['qdrant', { schema: qdrantCredentialSchema, testAdapter: withSsrfGate('qdrant', adapt(qdrantTestCredentials)) }],
    ['weaviate', { schema: weaviateCredentialSchema, testAdapter: withSsrfGate('weaviate', adapt(weaviateTestCredentials)) }],
    ['mailchimp', { schema: mailchimpCredentialSchema, testAdapter: adapt(mailchimpTestCredentials) }],
    ['klaviyo', { schema: klaviyoCredentialSchema, testAdapter: adapt(klaviyoTestCredentials) }],
    ['mailgun', { schema: mailgunCredentialSchema, testAdapter: adapt(mailgunTestCredentials) }],
    ['freshdesk', { schema: freshdeskCredentialSchema, testAdapter: adapt(freshdeskTestCredentials) }],
    ['bamboohr', { schema: bamboohrCredentialSchema, testAdapter: adapt(bamboohrTestCredentials) }],
    ['activecampaign', { schema: activecampaignCredentialSchema, testAdapter: adapt(activecampaignTestCredentials) }],
    ['datadog', { schema: datadogCredentialSchema, testAdapter: adapt(datadogTestCredentials) }],
    ['okta', { schema: oktaCredentialSchema, testAdapter: withSsrfGate('okta', adapt(oktaTestCredentials)) }],
    ['mongodb', { schema: mongodbCredentialSchema, testAdapter: adapt(mongodbTestCredentials) }],
    ['dropbox', { schema: dropboxCredentialSchema, testAdapter: adapt(dropboxTestCredentials) }],
    ['asana', { schema: asanaCredentialSchema, testAdapter: adapt(asanaTestCredentials) }],
    ['confluence', { schema: confluenceCredentialSchema, testAdapter: adapt(confluenceTestCredentials) }],
    [
      'aws-lambda',
      {
        schema: awsLambdaCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-lambda'),
          (m) => m.awsLambdaTestCredentials,
        ),
      },
    ],
    ['surveymonkey', { schema: surveymonkeyCredentialSchema, testAdapter: adapt(surveymonkeyTestCredentials) }],
    ['box', { schema: boxCredentialSchema, testAdapter: adapt(boxTestCredentials) }],
    ['servicenow', { schema: servicenowCredentialSchema, testAdapter: adapt(servicenowTestCredentials) }],
    ['trello', { schema: trelloCredentialSchema, testAdapter: adapt(trelloTestCredentials) }],
    ['docusign', { schema: docusignCredentialSchema, testAdapter: adapt(docusignTestCredentials) }],
    ['smartsheet', { schema: smartsheetCredentialSchema, testAdapter: adapt(smartsheetTestCredentials) }],
    ['iterable', { schema: iterableCredentialSchema, testAdapter: adapt(iterableTestCredentials) }],
    ['salesloft', { schema: salesloftCredentialSchema, testAdapter: adapt(salesloftTestCredentials) }],
    ['zuora', { schema: zuoraCredentialSchema, testAdapter: withSsrfGate('zuora', adapt(zuoraTestCredentials)) }],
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
    ['gitlab', { schema: gitlabCredentialSchema, testAdapter: withSsrfGate('gitlab', adapt(gitlabTestCredentials)) }],
    ['zoho-crm', { schema: zohoCrmCredentialSchema, testAdapter: adapt(zohoCrmTestCredentials) }],
    ['woocommerce', { schema: woocommerceCredentialSchema, testAdapter: withSsrfGate('woocommerce', adapt(woocommerceTestCredentials)) }],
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
    ['canvas', { schema: canvasCredentialSchema, testAdapter: withSsrfGate('canvas', adapt(canvasTestCredentials)) }],
    ['magento', { schema: magentoCredentialSchema, testAdapter: withSsrfGate('magento', adapt(magentoTestCredentials)) }],
    ['ironclad', { schema: ironcladCredentialSchema, testAdapter: adapt(ironcladTestCredentials) }],
    ['treasuredata', { schema: treasuredataCredentialSchema, testAdapter: adapt(treasuredataTestCredentials) }],
    ['zoho-books', { schema: zohoBooksCredentialSchema, testAdapter: adapt(zohoBooksTestCredentials) }],
    ['connectwise', { schema: connectwiseCredentialSchema, testAdapter: withSsrfGate('connectwise', adapt(connectwiseTestCredentials)) }],
    ['elasticsearch', { schema: elasticsearchCredentialSchema, testAdapter: withSsrfGate('elasticsearch', adapt(elasticsearchTestCredentials)) }],
    ['splunk', { schema: splunkCredentialSchema, testAdapter: withSsrfGate('splunk', adapt(splunkTestCredentials)) }],
    ['shopware', { schema: shopwareCredentialSchema, testAdapter: withSsrfGate('shopware', adapt(shopwareTestCredentials)) }],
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
    [
      'aws-dynamodb',
      {
        schema: awsDynamodbCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-dynamodb'),
          (m) => m.awsDynamodbTestCredentials,
        ),
      },
    ],
    [
      'aws-kinesis',
      {
        schema: awsKinesisCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-kinesis'),
          (m) => m.awsKinesisTestCredentials,
        ),
      },
    ],
    [
      'aws-comprehend',
      {
        schema: awsComprehendCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-comprehend'),
          (m) => m.awsComprehendTestCredentials,
        ),
      },
    ],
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
    [
      'aws-redshift',
      {
        schema: awsRedshiftCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/aws-redshift'),
          (m) => m.awsRedshiftTestCredentials,
        ),
      },
    ],
    ['cvent', { schema: cventCredentialSchema, testAdapter: adapt(cventTestCredentials) }],
    ['coupa', { schema: coupaCredentialSchema, testAdapter: adapt(coupaTestCredentials) }],
    [
      'azure-cosmos-db',
      {
        schema: azureCosmosCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/azure-cosmos-db'),
          (m) => m.azureCosmosTestCredentials,
        ),
      },
    ],
    ['domo', { schema: domoCredentialSchema, testAdapter: adapt(domoTestCredentials) }],
    ['sugarcrm', { schema: sugarcrmCredentialSchema, testAdapter: withSsrfGate('sugarcrm', adapt(sugarcrmTestCredentials)) }],
    ['zoominfo', { schema: zoominfoCredentialSchema, testAdapter: adapt(zoominfoTestCredentials) }],
    ['anaplan', { schema: anaplanCredentialSchema, testAdapter: adapt(anaplanTestCredentials) }],
    [
      'ldap',
      {
        schema: ldapCredentialSchema,
        testAdapter: lazyProbe(
          () => import('@kineticflux/runner/credentials/probes/ldap'),
          (m) => m.ldapTestCredentials,
        ),
      },
    ],
    ['adroll', { schema: adrollCredentialSchema, testAdapter: adapt(adrollTestCredentials) }],
    ['onelogin', { schema: oneloginCredentialSchema, testAdapter: adapt(oneloginTestCredentials) }],
    ['gusto', { schema: gustoCredentialSchema, testAdapter: adapt(gustoTestCredentials) }],
    ['square', { schema: squareCredentialSchema, testAdapter: adapt(squareTestCredentials) }],
    ['whatsapp', { schema: whatsappCredentialSchema, testAdapter: adapt(whatsappTestCredentials) }],
  ]);

  /**
   * Iterator over `[vendor, view]` pairs for read-only consumers. Yields the
   * metadata-only {@link ConnectorRegistrationView} — NOT the callable
   * `testAdapter` the internal registration carries (C-F2). To RUN an adapter,
   * go through `validateAndRun`, the sole gated entrypoint.
   */
  *entries(): IterableIterator<[string, ConnectorRegistrationView]> {
    for (const [vendor, reg] of this.registry) {
      yield [vendor, { schema: reg.schema, testable: reg.testAdapter !== undefined, ssrfGate: ssrfGateOf(reg.testAdapter) }];
    }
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
   * Public credential-test entrypoint — runs the shape gate, then the
   * schema-driven SSRF guard, then dispatches to the runner adapter. Combining
   * the gates into one call eliminates the validate-then-guard-then-run dance at
   * every caller (HTTP controller + assist tool) and guarantees the order is
   * never inverted.
   *
   * CONNREG-1-1: the SSRF dispatch used to be the CALLER's job, and only
   * `credentialTest.controller.ts` did it — `src/assist/tools/mutation/
   * test-credentials.tool.ts` called straight through, so any vendor whose only
   * svc-side gate is `CredentialSsrfGuardService`'s switch (i.e. every vendor
   * without a `withSsrfGate` adapter below) was dialable ungated from svc's
   * internet-facing process via Assist. Folding the dispatch in here makes the
   * "one chokepoint" claim structurally true instead of a convention: running an
   * adapter is reachable ONLY through this method. The controller's own call was
   * REMOVED rather than left as a redundant no-op — the guard resolves DNS, so a
   * second identical dispatch is a second DNS round-trip per test and leaves a
   * reader unable to tell which layer is load-bearing.
   *
   * C-F2: the claim is enforced by the type surface, not just documented. The
   * callable `testAdapter` lives on the PRIVATE `registry` and never leaves the
   * service — `entries()` yields a metadata-only `ConnectorRegistrationView`, so
   * a holder cannot pull a raw adapter off an iteration result and dial it
   * around this chokepoint. `getTestAdapter`/`run` are private and reached only
   * from here.
   *
   * `ConnectorInstanceService.testInstance` keeps its own explicit dispatch on
   * purpose: it guards the vault-MERGED credsJson before the shape gate runs, so
   * a merged payload that is both SSRF-blocked and shape-invalid still reports
   * the blocked host (the precedence its specs pin). This call is idempotent
   * with that one.
   *
   * Order — shape gate FIRST: it is local and allocation-cheap, whereas the
   * guard issues DNS queries, so a malformed payload is rejected without any
   * network I/O. It also means the guard only ever reads keys that are declared
   * in the vendor's schema and carry the schema's primitive kind. Both gates
   * precede every adapter dispatch, which is the property that matters.
   *
   * Throws:
   *   - `NotFoundException` for an unregistered vendor (distinguished from
   *     "vendor known but request invalid"),
   *   - `BadRequestException` when the shape gate rejects the payload OR the
   *     SSRF guard rejects a URL/host field (deployed envs only — see
   *     `isDeployedEnv`),
   *   - `MethodNotAllowedException` when the vendor has `testable === false`
   *     OR no test adapter registered.
   */
  async validateAndRun(vendor: string, fields: Record<string, unknown>): Promise<CredentialTestResponseDTO> {
    this.validateFieldsShape(vendor, fields);
    await this.ssrfGuard.enforceCredentialFieldsSsrfGuard(vendor, fields);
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
   *
   * CONNREG-1-5: adapters DOCUMENT a never-throw contract, but nothing enforced
   * it. Two real failure modes broke through as an unhandled 500 from the HTTP
   * controller (which has no catch) and a generic `tool_error` in Assist:
   *   - a rejected `lazyProbe` dynamic import — a missing `dist` probe file or a
   *     stale runner pin, which this project has actually hit; and
   *   - a probe that throws or returns something that is not a `TestResult`.
   * Both are now mapped to a FAILED response with a generic reason, so the
   * endpoint's error surface stays intentional. The reason deliberately carries
   * no detail: it is rendered in the canvas auth modal and forwarded to the
   * Assist model, and an adapter's raw failure text is exactly the string most
   * likely to echo a submitted credential. The detail goes to the log, as an
   * Error object so KFLogger caps the stack and scrubs Axios diagnostics (same
   * rationale as `exception.filter.ts`).
   */
  private async run(vendor: string, fields: Record<string, unknown>): Promise<CredentialTestResponseDTO> {
    const adapter = this.getTestAdapter(vendor);
    const start = Date.now();
    let result: unknown;
    try {
      result = await withDeadline(adapter(fields), ADAPTER_DEADLINE_MS, `credential test of ${vendor}`);
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        this.logger.warn(err.message);
        return { status: CredentialTestStatusENUM.FAILED, durationMs: Date.now() - start, reason: 'The service did not answer in time. Check the address and the port, and whether a firewall is in between.' };
      }
      // `vendor` is a REGISTERED slug by this point (getTestAdapter throws for
      // anything else), so interpolating it cannot forge a log line the way a
      // raw path param could.
      this.logger.error(`credential-test adapter threw for vendor "${vendor}"`, err instanceof Error ? err : new Error(`non-Error thrown: ${typeof err}`));
      return { status: CredentialTestStatusENUM.FAILED, durationMs: Date.now() - start, reason: ADAPTER_FAILURE_REASON };
    }
    const durationMs = Date.now() - start;
    if (!isTestAdapterResult(result)) {
      this.logger.error(`credential-test adapter for vendor "${vendor}" returned a value that is not a TestResult`);
      return { status: CredentialTestStatusENUM.FAILED, durationMs, reason: ADAPTER_FAILURE_REASON };
    }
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

      // 3) SELECT membership. A select field's (string) value must be one of the
      //    vendor's declared option values. Without this, a bogus-but-string
      //    discriminator (e.g. sftp authMode:'bogus') clears the shape gate,
      //    matches no `requiredWhen.equals` clause, and makes EVERY gated sibling
      //    read as not-required — so an under-specified payload reaches the
      //    adapter with its conditionally-required fields silently dropped.
      //    Rejecting the unknown discriminator here turns that into a clean 400.
      //    Guarded on `typeof value === 'string'` so a non-string value (already
      //    flagged by the type check above) is not double-reported.
      if (field.type === 'select' && typeof value === 'string') {
        const allowed = (field.options ?? []).map((o) => o.value);
        if (!allowed.includes(value)) {
          errors.push({
            property: field.key,
            constraints: { oneOf: `'${field.key}' must be one of: ${allowed.map((v) => `'${v}'`).join(', ')}` },
          });
        }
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

// ─── SSRF gates for self-hosted / URL-bearing connectors (G6/G7) ─────────────
//
// A second, adapter-level SSRF gate for the vendors whose credentials carry a
// user-supplied URL or hostname. It is deliberately REDUNDANT with
// `CredentialSsrfGuardService`'s schema-driven dispatch, which `validateAndRun`
// now always runs (CONNREG-1-1) and which covers a superset of these vendors:
// two independently-maintained lists mean removing a case from the guard's
// switch does not silently un-gate a vendor here, and vice versa. What makes
// the redundancy worth its cost is that this half is machine-checked — see the
// alignment invariants in `connectorRegistry.service.spec.ts`.
//
// CONNREG-1-2: this used to be 18 near-identical hand-written
// `<vendor>TestWithSsrfGate` functions, each guarding with
// `if (typeof field === 'string' && field)` — so a schema that renamed its URL
// field (baseUrl -> url) made the wrapper read `undefined`, SKIP the gate, and
// dial the new field ungated, with no failing signal anywhere. The gate is now
// a table (the field key and its kind are DATA) consumed by one factory, and it
// fails CLOSED: a declared-required field that is absent or non-string is a
// test failure, not a skipped gate. The table is pinned to the vendor schemas
// by a CI alignment spec, so the drift fails at build time too.

/**
 * How the gated field's value must be read.
 *   - `url`  — the field holds a full URL (`https://es.example.com:9200`).
 *   - `host` — the field holds a BARE hostname (`adb-1234.5.azuredatabricks.net`),
 *              which is wrapped as `https://<host>` before validation. Getting
 *              this wrong is not cosmetic: `assertPublicUrlAsync` cannot parse a
 *              bare host, so a `host` field validated as a `url` fails EVERY
 *              test with "not a valid URL" (which is how connectwise's `siteUrl`
 *              was mis-gated until CONNREG-1-2 turned the kind into data).
 */
export type SsrfGateKind = 'url' | 'host';

export interface SsrfGateSpec {
  /** Credential-schema field key holding the egress target. */
  readonly field: string;
  readonly kind: SsrfGateKind;
  /**
   * True when the vendor's schema declares the field NOT required — an absent
   * value is legitimate (gitlab defaults to gitlab.com) and delegates ungated
   * because there is no target to guard. Asserted against the schema by the
   * alignment spec, so it cannot be used to opt a required field out of the
   * fail-closed branch.
   */
  readonly optional?: boolean;
}

/**
 * The (vendor -> gated field) table. Every entry must name a field the vendor's
 * credential schema actually declares, with `optional` matching that field's
 * `required` flag — both directions are enforced by the alignment spec, which
 * also asserts that no vendor is gated without an entry here (and no entry
 * exists without a gated adapter).
 *
 * The field keys mirror `CredentialSsrfGuardService`'s switch cases; where the
 * two ever disagree, that switch is the one the save/egress paths use.
 */
export const SSRF_GATED_VENDORS: ReadonlyMap<string, SsrfGateSpec> = new Map<string, SsrfGateSpec>([
  ['sftp', { field: 'host', kind: 'host' }],
  ['ollama', { field: 'baseUrl', kind: 'url' }],
  ['redis-streams', { field: 'host', kind: 'host' }],
  ['rabbitmq', { field: 'host', kind: 'host' }],
  ['databricks', { field: 'host', kind: 'host' }],
  ['okta', { field: 'domain', kind: 'host' }],
  ['zuora', { field: 'baseUrl', kind: 'url' }],
  // gitlab: baseUrl is optional — absent means gitlab.com, which needs no gate.
  ['gitlab', { field: 'baseUrl', kind: 'url', optional: true }],
  ['woocommerce', { field: 'storeUrl', kind: 'url' }],
  ['canvas', { field: 'domain', kind: 'host' }],
  ['magento', { field: 'domain', kind: 'host' }],
  // connectwise: siteUrl is a BARE hostname despite the name — runner builds
  // `https://${siteUrl}/v4_6_release/apis/3.0` and guards it with
  // assertPublicHost (runner/src/connectors/connectwise/_shared.ts). The
  // hand-written wrapper this table replaced ran it through the URL gate, so
  // every legitimate connectwise "Test connection" was rejected as unreachable.
  ['connectwise', { field: 'siteUrl', kind: 'host' }],
  ['elasticsearch', { field: 'baseUrl', kind: 'url' }],
  ['qdrant', { field: 'baseUrl', kind: 'url' }],
  ['weaviate', { field: 'baseUrl', kind: 'url' }],
  ['splunk', { field: 'baseUrl', kind: 'url' }],
  ['shopware', { field: 'baseUrl', kind: 'url' }],
  ['sugarcrm', { field: 'instanceUrl', kind: 'url' }],
]);

/**
 * Gate spec of a registered adapter, or undefined when it carries no gate.
 * Backed by a WeakMap rather than a property on the function so the tag cannot
 * be spoofed by an adapter and does not widen `TestAdapter` for every caller.
 * Read by the alignment spec to prove the table and the registry agree.
 */
const GATED_ADAPTERS = new WeakMap<TestAdapter, SsrfGateSpec>();

export function ssrfGateOf(adapter: TestAdapter | undefined): SsrfGateSpec | undefined {
  return adapter ? GATED_ADAPTERS.get(adapter) : undefined;
}

/**
 * Shared helper: run `assertPublicUrlAsync` over a URL-bearing field. Returns
 * `null` when the URL passes the SSRF gate, or `{ ok: false, reason }` when it
 * does not — so the adapter result shape stays consistent with the rest of the
 * registry.
 *
 * NEVER throws. The `try/catch` is deliberately broad: it catches BOTH an
 * SSRF-gate violation AND an invalid-URL parse error, and CONNREG-1-4 splits
 * them into two messages instead of telling a user with a typo'd URL that their
 * network is at fault. The split is safe for the same reason it is in
 * `CredentialSsrfGuardService` (whose `isMalformedUrlError` this reuses rather
 * than re-deriving): a parse failure is decided entirely by the string the
 * caller supplied, so the answer carries nothing they did not already know,
 * while every DNS-LEVEL outcome — blocked address, nonexistent host, resolver
 * timeout — stays collapsed into one message so the gate cannot enumerate
 * internal DNS.
 */
async function assertUrlField(rawUrl: string, field: string): Promise<{ ok: false; reason: string } | null> {
  try {
    await assertPublicUrlAsync(rawUrl, field);
    return null;
  } catch (err) {
    if (isMalformedUrlError(err, field)) {
      return { ok: false, reason: `${field} is not a valid URL` };
    }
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
 * Wrap a vendor's test adapter in its declared SSRF gate.
 *
 * CONNREG-1-3 — environment policy. The gate enforces in DEPLOYED envs only,
 * via the same `isDeployedEnv()` predicate `CredentialSsrfGuardService` uses on
 * every host check (CONNSAVE-SSRF D3, and the ASSIST-OLLAMA-LOCAL carve-out for
 * the assist-config probe). These wrappers used to run in every environment
 * ("every environment, no NODE_ENV gate", sec G6), which meant the two layers
 * guarding the same request encoded OPPOSITE policies: a localhost Ollama /
 * Elasticsearch / RabbitMQ SAVED fine in local dev and then failed "Test
 * connection" with "not reachable from this host" — the exact usability bug
 * ASSIST-OLLAMA-LOCAL fixed elsewhere. Deployed-env posture is unchanged; the
 * relaxation is inert in production and staging, and unset/unrecognized
 * NODE_ENV counts as deployed (SVC-SEC-009 fail-safe allowlist).
 *
 * Exported as the adapter-level-gate FACTORY so the gate's block/delegate/
 * fail-closed behaviour can be unit-tested in isolation without pulling the
 * registered adapter off `entries()` (C-F2 narrowed that surface to metadata).
 * This is a pure wrapper over a caller-supplied `inner`; it exposes no registry
 * adapter, so it is not a bypass of the `validateAndRun` chokepoint.
 */
export function withSsrfGate(vendor: string, inner: TestAdapter): TestAdapter {
  const spec = SSRF_GATED_VENDORS.get(vendor);
  if (!spec) {
    // Module-load failure, not a silent pass-through: an un-tabled gate would be
    // a gate nothing checks.
    throw new Error(`withSsrfGate("${vendor}"): no entry in SSRF_GATED_VENDORS. Add one (field + kind), or drop the wrapper.`);
  }
  const gated: TestAdapter = async (fields: Record<string, unknown>) => {
    if (!isDeployedEnv()) return inner(fields);

    const raw = fields[spec.field];
    if (typeof raw !== 'string' || raw === '') {
      // Fail CLOSED. For a required field this branch is unreachable through
      // `validateAndRun` (the shape gate rejects the payload first), so reaching
      // it means the schema and this table have drifted apart — exactly the case
      // the old `if (typeof field === 'string' && field)` guard turned into a
      // silently skipped gate.
      if (spec.optional && (raw === undefined || raw === null || raw === '')) return inner(fields);
      return { ok: false, reason: `${spec.field} is missing from the submitted credentials, so its target could not be verified` };
    }

    const block = spec.kind === 'host' ? await assertHostField(raw, spec.field) : await assertUrlField(raw, spec.field);
    if (block) return block;
    return inner(fields);
  };
  GATED_ADAPTERS.set(gated, spec);
  return gated;
}
