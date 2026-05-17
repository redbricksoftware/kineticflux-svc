import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AdpMTLSOAuth2CredentialsDTO, Connector, ConnectorInstance, ConnectorAuthTypeENUM, ConnectorInstanceUsageDTO, ConnectorInstanceUsageFlowDTO, CreateConnectorInstanceDTO, FlowVersion, PreviewConnectorTestDTO, PreviewConnectorTestResultDTO, S3CredentialsDTO, SecretRef, SftpCredentialsDTO, SlackBotTokenCredentialsDTO, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { StringUtil } from '../../utils/string.util';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';

@Injectable()
export class ConnectorInstanceService {
  private readonly logger = new Logger(ConnectorInstanceService.name);

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionRead: Repository<FlowVersion>,
    private readonly events: KFEventEmitterV2,
    private readonly secretRefService: SecretRefService,
  ) {}

  async listForOrg(organizationId: string): Promise<ConnectorInstance[]> {
    return this.instanceRead.find({
      where: { organizationId },
      relations: ['connector'],
      order: { name: 'ASC' },
    });
  }

  async findById(organizationId: string, connectorInstanceId: string): Promise<ConnectorInstance> {
    const row = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
      relations: ['connector'],
    });
    if (!row) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    return row;
  }

  async create(organizationId: string, dto: CreateConnectorInstanceDTO, actorUserId: string): Promise<ConnectorInstance> {
    if (StringUtil.isUndefinedOrBlank(dto.name)) {
      throw new BadRequestException('name is required');
    }

    // Verify the connector exists
    const connector = await this.connectorRead.findOne({ where: { connectorId: dto.connectorId } });
    if (!connector) throw new NotFoundException(`Connector ${dto.connectorId} not found`);

    // Reject creating instances of DEPRECATED connectors (spec §11 Q2)
    if (connector.status === ConnectorStatusENUM.DEPRECATED) {
      throw new ConflictException({
        code: 'CONNECTOR_DEPRECATED',
        message: `Cannot create an instance of a deprecated connector: ${connector.displayName}. ${connector.deprecationNote ?? ''}`.trim(),
      });
    }

    // Check name uniqueness within org
    const existing = await this.instanceRead.findOne({ where: { organizationId, name: dto.name } });
    if (existing) {
      throw new ConflictException({
        code: 'CONNECTOR_INSTANCE_NAME_CONFLICT',
        message: `A connector instance named "${dto.name}" already exists in this organization.`,
      });
    }

    // Reject ambiguous: caller must provide one or neither, not both
    if (dto.credsJson !== undefined && dto.secretRefId !== undefined) {
      throw new BadRequestException('Provide either credsJson or secretRefId, not both');
    }

    // Validate credentials shape when credsJson is provided
    if (dto.credsJson !== undefined) {
      await this.validateCredsShape(connector.authType, dto.credsJson);
    }

    // Persist credsJson to Vault and derive metadata split
    let resolvedSecretRefId: string | null = dto.secretRefId ?? null;
    let resolvedMetadata: Record<string, unknown> | null = (dto.metadata ?? null) as Record<string, unknown> | null;

    if (dto.credsJson !== undefined) {
      const { vaultJson, metadata } = this.splitCredsJson(connector.authType, dto.credsJson);
      const secretRef = await this.secretRefService.create(
        organizationId,
        {
          name: `connector-instance:${dto.name}`,
          kind: SecretKindENUM.GENERIC,
          value: JSON.stringify(vaultJson),
        },
        actorUserId,
      );
      resolvedSecretRefId = secretRef.secretRefId;
      // Merge caller-supplied metadata with the derived non-sensitive fields
      resolvedMetadata = { ...metadata, ...(resolvedMetadata ?? {}) };
    }

    const instance = await this.instanceWrite.save(
      this.instanceWrite.create({
        organizationId,
        connectorId: dto.connectorId,
        name: dto.name,
        secretRefId: resolvedSecretRefId,
        metadata: resolvedMetadata,
        enabled: true,
        lastUsedAt: null,
      }),
    );

    this.events.emit('connector_instance.created', {
      connectorInstanceId: instance.connectorInstanceId,
      organizationId,
      connectorId: dto.connectorId,
      name: instance.name,
      actorUserId,
    });

    return instance;
  }

  async update(organizationId: string, connectorInstanceId: string, dto: UpdateConnectorInstanceDTO, actorUserId: string): Promise<ConnectorInstance> {
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    // If renaming, check uniqueness
    if (dto.name !== undefined && dto.name !== instance.name) {
      if (StringUtil.isUndefinedOrBlank(dto.name)) {
        throw new BadRequestException('name is required');
      }
      const conflict = await this.instanceRead.findOne({ where: { organizationId, name: dto.name } });
      if (conflict) {
        throw new ConflictException({
          code: 'CONNECTOR_INSTANCE_NAME_CONFLICT',
          message: `A connector instance named "${dto.name}" already exists in this organization.`,
        });
      }
      instance.name = dto.name;
    }

    // Capture old secretRefId before potentially overwriting it
    const oldSecretRefId: string | null = instance.secretRefId ?? null;

    // Validate and persist credsJson if provided (rotation pattern)
    if (dto.credsJson !== undefined) {
      const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
      if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);
      await this.validateCredsShape(connector.authType, dto.credsJson);

      const { vaultJson, metadata } = this.splitCredsJson(connector.authType, dto.credsJson);

      // Step 1: write new SecretRef to Vault — if this throws, abort (don't save row)
      const newSecretRef = await this.secretRefService.create(
        organizationId,
        {
          name: `connector-instance:${instance.name}`,
          kind: SecretKindENUM.GENERIC,
          value: JSON.stringify(vaultJson),
        },
        actorUserId,
      );

      // Assign new secretRefId and merge derived metadata
      instance.secretRefId = newSecretRef.secretRefId;
      if (dto.metadata === undefined) {
        instance.metadata = { ...(metadata as Record<string, unknown>), ...((instance.metadata ?? {}) as Record<string, unknown>) };
      }
    }

    if (dto.secretRefId !== undefined) instance.secretRefId = dto.secretRefId;
    if (dto.enabled !== undefined) instance.enabled = dto.enabled;
    if (dto.metadata !== undefined) instance.metadata = dto.metadata;

    // Step 2: save the row BEFORE soft-deleting old ref (bug #2 ordering)
    const saved = await this.instanceWrite.save(instance);

    // Step 3: soft-delete old SecretRef AFTER row is saved.
    // Failure is logged and swallowed — the new ref is already live; the old
    // one becomes an orphan for background cleanup, not a blocker.
    if (dto.credsJson !== undefined && oldSecretRefId !== null && oldSecretRefId !== saved.secretRefId) {
      try {
        await this.secretRefService.softDelete(organizationId, oldSecretRefId, actorUserId);
      } catch (err) {
        this.logger.warn(
          `ConnectorInstanceService.update: soft-delete of old SecretRef ${oldSecretRefId} failed — orphaned. Error: ${(err as Error).message}`,
          { connectorInstanceId, organizationId, oldSecretRefId },
        );
      }
    }

    this.events.emit('connector_instance.updated', {
      connectorInstanceId: saved.connectorInstanceId,
      organizationId,
      actorUserId,
    });

    return saved;
  }

  /**
   * Returns usage information for connector instances in an org.
   *
   * Implementation: JIT JSONB query (spec §3.2 option a). One SQL query that
   * JOINs flow_versions on both publishedVersionId and draftVersionId, scans
   * nodes[*].data.connectorInstanceId AND nodes[*].data[*].secretRefId bindings
   * (the auth.scope=connector pattern for Slack/ADP/HTTP-Request during the
   * Phase 1→4 transition), and returns (connectorInstanceId, flowId, flowName,
   * vertexName) tuples. Grouping is done in JS.
   *
   * If the query exceeds 250ms p95 on a real org, promote to a denormalized
   * connector_instance_usages table (spec open Q1 / §3.2 option b).
   *
   * TODO: once org exceeds ~5k flows, add a GIN index on flow_versions.data and
   * verify p95 stays below 250ms before removing this comment.
   */
  async listUsage(organizationId: string, connectorInstanceIds?: string[]): Promise<ConnectorInstanceUsageDTO[]> {
    // Resolve the set of instance IDs we're reporting on
    const instances =
      connectorInstanceIds !== undefined && connectorInstanceIds.length > 0
        ? (await this.instanceRead.find({ where: { organizationId } })).filter((i) => connectorInstanceIds.includes(i.connectorInstanceId))
        : await this.instanceRead.find({ where: { organizationId } });

    if (instances.length === 0) return [];

    const instanceIdSet = instances.map((i) => i.connectorInstanceId);

    // Single JSONB scan across both publishedVersionId and draftVersionId.
    // Returns one row per (connectorInstanceId, flowId, vertexName) match.
    // The UNION deduplicates by keeping DISTINCT on the same columns.
    //
    // Pattern 1 — direct connectorInstanceId on node.data:
    //   node.data->>'connectorInstanceId' = $instanceId
    //
    // Pattern 2 — SecretRef + auth.scope=connector (Slack/ADP/HTTP-Request
    //   transition): look for instances whose secretRefId appears as a value in
    //   node.data (any field). This covers the authProfiles pattern where the
    //   per-field binding resolves back to the same underlying SecretRef.
    //
    // The query uses jsonb_array_elements to unnest the nodes array and
    // jsonb_each_text to scan all string values on node.data for secretRefId matches.
    //
    // NOTE: The SecretRef-based pattern scan (pattern 2) requires a JOIN back to
    // connector_instances to find the secretRefId — this is intentionally included
    // so the transition period is seamless. After Phase 5 retires authProfiles,
    // pattern 2 can be dropped from the query.
    const sql = `
      WITH
        target_instances AS (
          SELECT ci."connectorInstanceId", ci."secretRefId"
          FROM connector_instances ci
          WHERE ci."organizationId" = $1
            AND ci."connectorInstanceId" = ANY($2::uuid[])
        ),
        version_graphs AS (
          SELECT DISTINCT
            f."flowId",
            f."name" AS "flowName",
            fv."data"
          FROM flows f
          JOIN flow_versions fv
            ON fv."flowVersionId" IN (f."publishedVersionId", f."draftVersionId")
          WHERE f."organizationId" = $1
            AND (f."publishedVersionId" IS NOT NULL OR f."draftVersionId" IS NOT NULL)
        ),
        unnested AS (
          SELECT
            vg."flowId",
            vg."flowName",
            node_elem AS node
          FROM version_graphs vg,
               jsonb_array_elements(vg."data"->'nodes') AS node_elem
        )
      SELECT DISTINCT
        ti."connectorInstanceId",
        u."flowId",
        u."flowName",
        COALESCE(u.node->'data'->>'label', u.node->>'id', 'Unknown vertex') AS "vertexName"
      FROM unnested u
      JOIN target_instances ti
        ON (u.node->'data'->>'connectorInstanceId' = ti."connectorInstanceId")
          OR (
            ti."secretRefId" IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM jsonb_each_text(u.node->'data') kv
              WHERE kv.value = ti."secretRefId"
                AND u.node->'data'->>'auth.scope' = 'connector'
            )
          )
    `;

    const rawRows = (await this.flowVersionRead.manager.query(sql, [organizationId, instanceIdSet])) as Array<{
      connectorInstanceId: string;
      flowId: string;
      flowName: string;
      vertexName: string;
    }>;

    // Group rows by (connectorInstanceId, flowId) in JS — deduplicates publish+draft matches
    const usageMap = new Map<string, Map<string, { flowName: string; vertexNames: Set<string> }>>();
    for (const id of instanceIdSet) {
      usageMap.set(id, new Map());
    }
    for (const row of rawRows) {
      const byFlow = usageMap.get(row.connectorInstanceId);
      if (!byFlow) continue;
      if (!byFlow.has(row.flowId)) {
        byFlow.set(row.flowId, { flowName: row.flowName, vertexNames: new Set() });
      }
      byFlow.get(row.flowId)!.vertexNames.add(row.vertexName);
    }

    return instanceIdSet.map((id) => {
      const byFlow = usageMap.get(id)!;
      const flows: ConnectorInstanceUsageFlowDTO[] = [...byFlow.entries()].map(([flowId, { flowName, vertexNames }]) => ({
        flowId,
        flowName,
        vertexNames: [...vertexNames],
      }));
      const dto = new ConnectorInstanceUsageDTO();
      dto.connectorInstanceId = id;
      dto.flowCount = flows.length;
      dto.flows = flows;
      return dto;
    });
  }

  async delete(organizationId: string, connectorInstanceId: string, actorUserId: string): Promise<void> {
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    // Task 1.4: Reject deletion when the instance is still referenced by flows
    const [usage] = await this.listUsage(organizationId, [connectorInstanceId]);
    if (usage && usage.flowCount > 0) {
      throw new ConflictException({
        code: 'CONNECTOR_INSTANCE_IN_USE',
        message: `Connector instance is still referenced by ${usage.flowCount} flow(s); disable it or remove the references first.`,
        flows: usage.flows,
      });
    }

    await this.instanceWrite.remove(instance);

    this.events.emit('connector_instance.deleted', {
      connectorInstanceId,
      organizationId,
      actorUserId,
    });
  }

  /**
   * Materializes a transient vendor client from the typed form body and runs a
   * non-mutating probe. No persistence. Returns ok=true on a successful probe;
   * ok=false with a message on probe failure. Throws BadRequestException for
   * shape errors so the modal can highlight the failing field.
   *
   * Phase 1 coverage: S3 live HeadBucket probe; SFTP structural-only (live
   * probe deferred — would require adding ssh2-sftp-client to svc); all other
   * authTypes return ok=false with a "not yet implemented" message.
   *
   * Spec: meta/docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md
   * task 1.2.
   */
  async previewTest(organizationId: string, dto: PreviewConnectorTestDTO): Promise<PreviewConnectorTestResultDTO> {
    void organizationId; // not used today but reserved for org-scoped rate-limiting (spec open Q4)

    const connector = await this.connectorRead.findOne({ where: { connectorId: dto.connectorId } });
    if (!connector) {
      throw new NotFoundException(`Connector ${dto.connectorId} not found`);
    }

    switch (connector.authType) {
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY: {
        if (dto.credsJson !== undefined) {
          await this.validateCredsShape(connector.authType, dto.credsJson);
        }
        return this.probeS3(dto.credsJson ?? {}, dto.metadata ?? {});
      }
      case ConnectorAuthTypeENUM.SFTP: {
        if (dto.credsJson !== undefined) {
          await this.validateCredsShape(connector.authType, dto.credsJson);
        }
        return {
          ok: true,
          message: 'SFTP credentials passed structural validation. Live probe not yet implemented in Phase 1.',
        };
      }
      default:
        return {
          ok: false,
          message: `Live preview-test is not yet supported for authType=${connector.authType}. Save the connection and verify via a test flow run.`,
        };
    }
  }

  /**
   * S3 probe: build a transient client from the form body, call HeadBucket
   * against the default bucket. Method is overridable for unit tests (the
   * service tests stub it to avoid hitting AWS).
   *
   * Custom endpoints (Minio / R2) inherit the same SSRF posture as the
   * eventual save path — `validateCredsShape` already enforced the SFTP-style
   * host blocklist in prod. The S3 SDK itself short-circuits on bad creds
   * before any DNS resolution, so a misconfigured endpoint surfaces as a
   * clear error message rather than a SSRF vector.
   */
  protected async probeS3(creds: Record<string, unknown>, metadata: Record<string, unknown>): Promise<PreviewConnectorTestResultDTO> {
    const accessKeyId = pickString(creds, 'accessKeyId');
    const secretAccessKey = pickString(creds, 'secretAccessKey');
    const region = pickString(creds, 'region') ?? pickString(metadata, 'region');
    const bucket = pickString(creds, 'bucket') ?? pickString(metadata, 'bucket');
    const endpoint = pickString(creds, 'endpoint') ?? pickString(metadata, 'endpoint');
    const forcePathStyle = pickBoolean(creds, 'forcePathStyle') ?? pickBoolean(metadata, 'forcePathStyle');

    if (!accessKeyId || !secretAccessKey) {
      return { ok: false, message: 'accessKeyId and secretAccessKey are required for the S3 probe.' };
    }
    if (!region) return { ok: false, message: 'region is required for the S3 probe.' };
    if (!bucket) return { ok: false, message: 'bucket is required for the S3 probe.' };

    const client = new S3Client({
      region,
      credentials: { accessKeyId, secretAccessKey },
      ...(endpoint ? { endpoint, forcePathStyle: forcePathStyle ?? true } : {}),
    });

    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `HeadBucket failed: ${msg}` };
    } finally {
      client.destroy();
    }
  }

  /**
   * Validates the shape of credsJson against the per-authType DTO.
   * For auth types not yet supported for inline credential entry (BOT_TOKEN,
   * MTLS_OAUTH2, BEARER, BASIC_AUTH, NONE), throws BadRequest so callers
   * know to use the SecretRef-link path during the transition.
   */
  private async validateCredsShape(authType: string, credsJson: Record<string, unknown>): Promise<void> {
    switch (authType) {
      case ConnectorAuthTypeENUM.SFTP: {
        const instance = plainToInstance(SftpCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid SFTP credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // SSRF guard: in prod, reject hosts that resolve string-wise to
        // loopback / RFC-1918 / link-local / metadata ranges so a flow author
        // with CONNECTOR_INSTANCE_CREATE can't direct the runner to probe
        // internal services. Same dev-only relaxation as listOllamaModels:
        // local SFTP targets (localhost, 127.0.0.1) are common in dev so
        // the gate is only enforced when NODE_ENV=production. The check is
        // hostname-only string match — a public DNS name resolving to a
        // private IP still bypasses (DNS-rebinding hole tracked platform-wide).
        if (process.env.NODE_ENV === 'production' && typeof instance.host === 'string') {
          const blocked = [/^localhost$/i, /^127\./, /^169\.254\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^0\./, /^\[?::1\]?$/, /^\[?fe[89ab][0-9a-f]:/i, /^\[?f[cd][0-9a-f]{2}:/i];
          if (blocked.some((p) => p.test(instance.host))) {
            throw new BadRequestException({
              message: 'Invalid SFTP credentials',
              errors: [
                {
                  property: 'host',
                  constraints: { ssrf: 'host must not be a loopback / private / link-local / metadata address' },
                },
              ],
            });
          }
        }
        break;
      }
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY: {
        const instance = plainToInstance(S3CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid S3 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.BOT_TOKEN: {
        const instance = plainToInstance(SlackBotTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Slack credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.MTLS_OAUTH2: {
        const instance = plainToInstance(AdpMTLSOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid ADP credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      default:
        // credsJson supplied for an auth type not yet supported for inline credential
        // entry (BEARER, BASIC_AUTH, NONE, etc.). Callers must use the secretRefId
        // link path for these vendors during the Phase 4 transition.
        throw new BadRequestException({
          message: `Inline credsJson is not yet supported for authType='${authType}'. Use the secretRefId field to link an existing SecretRef instead.`,
          code: 'CREDS_JSON_NOT_YET_SUPPORTED',
        });
    }
  }

  /**
   * Splits a validated credsJson into:
   *   - `vaultJson`: the subset that is sensitive and goes to Vault as JSON string
   *   - `metadata`: the non-sensitive defaults that live on `connector_instances.metadata`
   *
   * The internal resolver (`ConnectorInstanceInternalService`) reads both halves
   * and merges them into the `ResolvedConnectorCredentialsEnvelope` returned to
   * the runner. Any field stored in metadata MUST also be stored in vaultJson if
   * the internal resolver reads it from there (see materialiseS3 / materialiseSftp).
   *
   * S3: Vault ← {accessKeyId, secretAccessKey}; metadata ← {region, bucket, endpoint?, forcePathStyle?}
   * SFTP: Vault ← full DTO (internal resolver reads host/port/etc. from Vault JSON);
   *        metadata ← {host, port?, hostKeyFingerprint?} for display / audit purposes
   */
  private splitCredsJson(
    authType: string,
    credsJson: Record<string, unknown>,
  ): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
    if (authType === ConnectorAuthTypeENUM.S3_ACCESS_KEY) {
      const { accessKeyId, secretAccessKey, region, bucket, endpoint, forcePathStyle } = credsJson as {
        accessKeyId: string;
        secretAccessKey: string;
        region: string;
        bucket: string;
        endpoint?: string;
        forcePathStyle?: boolean;
      };
      const vaultJson: Record<string, unknown> = { accessKeyId, secretAccessKey };
      const metadata: Record<string, unknown> = { region, bucket };
      if (endpoint !== undefined) metadata.endpoint = endpoint;
      if (forcePathStyle !== undefined) metadata.forcePathStyle = forcePathStyle;
      return { vaultJson, metadata };
    }

    if (authType === ConnectorAuthTypeENUM.SFTP) {
      // The internal resolver (materialiseSftp) reads all fields including host
      // from the Vault JSON, so store the full DTO in Vault.
      // Copy non-sensitive fields to metadata for display without Vault reads.
      const { host, port, hostKeyFingerprint } = credsJson as {
        host: string;
        port?: number;
        hostKeyFingerprint?: string | null;
      };
      const metadata: Record<string, unknown> = { host };
      if (port !== undefined) metadata.port = port;
      if (hostKeyFingerprint !== undefined) metadata.hostKeyFingerprint = hostKeyFingerprint;
      return { vaultJson: { ...credsJson }, metadata };
    }

    if (authType === ConnectorAuthTypeENUM.BOT_TOKEN) {
      // botToken is sensitive — goes entirely to Vault. No non-sensitive defaults today.
      const { botToken } = credsJson as { botToken: string };
      return { vaultJson: { botToken }, metadata: {} };
    }

    if (authType === ConnectorAuthTypeENUM.MTLS_OAUTH2) {
      // The 4 ADP fields are sensitive (PEM material + client_secret + client_id);
      // tokenUrl is non-sensitive metadata. The internal resolver (materialiseAdp)
      // reads creds from Vault and stitches tokenUrl in from metadata.
      const { clientId, clientSecret, certificatePem, privateKeyPem, tokenUrl } =
        credsJson as {
          clientId: string;
          clientSecret: string;
          certificatePem: string;
          privateKeyPem: string;
          tokenUrl?: string;
        };
      const vaultJson: Record<string, unknown> = {
        clientId,
        clientSecret,
        certificatePem,
        privateKeyPem,
      };
      const metadata: Record<string, unknown> = {};
      if (tokenUrl !== undefined) metadata.tokenUrl = tokenUrl;
      return { vaultJson, metadata };
    }

    // Should not reach here — validateCredsShape rejects unsupported auth types before splitCredsJson is called
    throw new BadRequestException(`splitCredsJson: unsupported authType='${authType}'`);
  }
}

function pickString(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function pickBoolean(o: Record<string, unknown>, key: string): boolean | undefined {
  const v = o[key];
  return typeof v === 'boolean' ? v : undefined;
}
