import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector, ConnectorInstance, ConnectorAuthTypeENUM, CreateConnectorInstanceDTO, S3CredentialsDTO, SecretRef, SftpCredentialsDTO, UpdateConnectorInstanceDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { StringUtil } from '../../utils/string.util';

@Injectable()
export class ConnectorInstanceService {
  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly events: KFEventEmitterV2,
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

    // Validate credentials shape when credsJson is provided
    if (dto.credsJson !== undefined) {
      await this.validateCredsShape(connector.authType, dto.credsJson);
    }

    const instance = await this.instanceWrite.save(
      this.instanceWrite.create({
        organizationId,
        connectorId: dto.connectorId,
        name: dto.name,
        secretRefId: dto.secretRefId ?? null,
        metadata: dto.metadata ?? null,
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

    // Validate credentials shape when credsJson is provided
    if (dto.credsJson !== undefined) {
      const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
      if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);
      await this.validateCredsShape(connector.authType, dto.credsJson);
    }

    if (dto.secretRefId !== undefined) instance.secretRefId = dto.secretRefId;
    if (dto.enabled !== undefined) instance.enabled = dto.enabled;
    if (dto.metadata !== undefined) instance.metadata = dto.metadata;

    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connector_instance.updated', {
      connectorInstanceId: saved.connectorInstanceId,
      organizationId,
      actorUserId,
    });

    return saved;
  }

  async delete(organizationId: string, connectorInstanceId: string, actorUserId: string): Promise<void> {
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    await this.instanceWrite.remove(instance);

    this.events.emit('connector_instance.deleted', {
      connectorInstanceId,
      organizationId,
      actorUserId,
    });
  }

  /**
   * Validates the shape of credsJson against the per-authType DTO.
   * Currently only SFTP is validated; other auth types are no-ops until
   * their corresponding credential DTOs are added (e.g., S3_ACCESS_KEY in Spec C).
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
          const blocked = [
            /^localhost$/i,
            /^127\./,
            /^169\.254\./,
            /^10\./,
            /^172\.(1[6-9]|2\d|3[01])\./,
            /^192\.168\./,
            /^0\./,
            /^\[?::1\]?$/,
            /^\[?fe[89ab][0-9a-f]:/i,
            /^\[?f[cd][0-9a-f]{2}:/i,
          ];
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
      default:
        // No validation yet for other auth types
        break;
    }
  }
}
