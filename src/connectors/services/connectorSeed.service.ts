import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';

type SeedConnector = Omit<Connector, 'connectorId' | 'standardFields'>;

const KNOWN_CONNECTORS: SeedConnector[] = [
  {
    vendor: 'adp',
    displayName: 'ADP Workforce Now',
    category: ConnectorCategoryENUM.HR_PAYROLL,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.adp.com/',
    deprecationNote: null,
  },
  {
    vendor: 'system',
    displayName: 'System (built-in)',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'cog',
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
    status: ConnectorStatusENUM.GA,
    docsUrl: null,
    deprecationNote: null,
  },
  {
    vendor: 'anthropic',
    displayName: 'Anthropic',
    category: ConnectorCategoryENUM.LLM,
    icon: 'anthropic-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.anthropic.com/',
    deprecationNote: null,
  },
  {
    vendor: 'sftp',
    displayName: 'SFTP',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 'server',
    authType: ConnectorAuthTypeENUM.SFTP,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SFTP],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.rfc-editor.org/rfc/rfc4253',
    deprecationNote: null,
  },
  {
    vendor: 's3',
    displayName: 'Amazon S3 (and S3-compatible)',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 's3-logo',
    authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.S3_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html',
    deprecationNote: null,
  },
  {
    vendor: 'slack',
    displayName: 'Slack',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'slack-logo',
    authType: ConnectorAuthTypeENUM.BOT_TOKEN,
    // OAUTH2 ships as a co-equal option behind the SLACK_CLIENT_ID env gate
    // (see docs/superpowers/specs/2026-05-17-slack-oauth-design.md). The web
    // modal hides the "Connect with Slack" button when the deployment hasn't
    // configured the platform Slack App, so leaving OAUTH2 in the catalog is
    // safe even on deployments that only use BOT_TOKEN.
    allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN, ConnectorAuthTypeENUM.OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.slack.com/apps',
    deprecationNote: null,
  },
  {
    vendor: 'stripe',
    displayName: 'Stripe',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'stripe-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://stripe.com/docs/api',
    deprecationNote: null,
  },
  {
    vendor: 'hubspot',
    displayName: 'HubSpot',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'hubspot-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.hubspot.com/docs/api/overview',
    deprecationNote: null,
  },
  {
    vendor: 'pipedrive',
    displayName: 'Pipedrive',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'pipedrive-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.pipedrive.com/docs/api/v1',
    deprecationNote: null,
  },
  {
    vendor: 'calendly',
    displayName: 'Calendly',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'calendly-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.calendly.com/api-docs',
    deprecationNote: null,
  },
  {
    vendor: 'azure-blob',
    displayName: 'Azure Blob Storage',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 'azure-blob-logo',
    authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AZURE_BLOB_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/azure/storage/blobs/',
    deprecationNote: null,
  },
  {
    vendor: 'salesforce',
    displayName: 'Salesforce',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'salesforce-logo',
    authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SALESFORCE_USERPASS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.salesforce.com/docs/atlas.en-us.api.meta/api/',
    deprecationNote: null,
  },
  {
    vendor: 'generic_http',
    displayName: 'HTTP',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'globe',
    // The catalog default is NONE so the wizard step 2 has a sensible initial
    // radio state. The resolver reads instance.authType for actual dispatch;
    // connector.authType is unused for multi-auth vendors.
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [
      ConnectorAuthTypeENUM.NONE,
      ConnectorAuthTypeENUM.BEARER,
      ConnectorAuthTypeENUM.BASIC,
      ConnectorAuthTypeENUM.API_KEY,
      ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
    ],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP',
    deprecationNote: null,
  },
];

@Injectable()
export class ConnectorSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConnectorSeedService.name);

  constructor(
    @InjectRepository(Connector)
    private readonly connectorWrite: Repository<Connector>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.seedCatalog();
  }

  async seedCatalog(): Promise<void> {
    for (const data of KNOWN_CONNECTORS) {
      const existing = await this.connectorWrite.findOne({ where: { vendor: data.vendor } });
      if (existing) {
        this.logger.debug(`Connector "${data.vendor}" already exists — skipping seed.`);
        continue;
      }
      await this.connectorWrite.save(this.connectorWrite.create(data));
      this.logger.log(`ConnectorSeedService: seeded connector "${data.vendor}" (${data.displayName}).`);
    }
    this.logger.log(`ConnectorSeedService: catalog seed complete. ${KNOWN_CONNECTORS.length} vendors checked.`);
  }

  /** Exposed for testing idempotency: returns the list of expected vendors. */
  static get knownVendors(): string[] {
    return KNOWN_CONNECTORS.map((c) => c.vendor);
  }
}
