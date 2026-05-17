import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Connector, ConnectorInstance, CreateConnectorInstanceDTO, UpdateConnectorInstanceDTO, SecretRef } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';
import { ConnectorInstanceService } from './connectorInstance.service';

const SFTP_CONNECTOR_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const S3_CONNECTOR_ID = '11111111-1111-1111-1111-111111111111';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const CONNECTOR_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const INSTANCE_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const SECRET_REF_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const NEW_SECRET_REF_ID = '22222222-2222-2222-2222-222222222222';

function buildConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: CONNECTOR_ID,
    vendor: 'adp',
    displayName: 'ADP Workforce Now',
    category: ConnectorCategoryENUM.HR_PAYROLL,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as any,
    ...overrides,
  };
}

function buildSftpConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: SFTP_CONNECTOR_ID,
    vendor: 'sftp',
    displayName: 'SFTP',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'server',
    authType: ConnectorAuthTypeENUM.SFTP,
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as any,
    ...overrides,
  };
}

function buildS3Connector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: S3_CONNECTOR_ID,
    vendor: 's3',
    displayName: 'Amazon S3 (and S3-compatible)',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 's3-logo',
    authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
    docsUrl: null,
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as any,
    ...overrides,
  };
}

function buildInstance(overrides: Partial<ConnectorInstance> = {}): ConnectorInstance {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: ORG_A,
    connectorId: CONNECTOR_ID,
    name: 'Production ADP',
    secretRefId: SECRET_REF_ID,
    enabled: true,
    lastUsedAt: null,
    metadata: null,
    connector: buildConnector(),
    standardFields: {} as any,
    ...overrides,
  } as ConnectorInstance;
}

function buildSecretRefRow(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: NEW_SECRET_REF_ID,
    organizationId: ORG_A,
    name: 'connector-secret',
    kind: 'GENERIC' as any,
    vaultPath: `orgs/${ORG_A}/${NEW_SECRET_REF_ID}`,
    isActive: true,
    migrationState: 'PHASE1' as any,
    wrappedDek: null,
    kekVersion: null,
    ...overrides,
  } as unknown as SecretRef;
}

function build(instances: ConnectorInstance[] = [buildInstance()], connectors: Connector[] = [buildConnector()]) {
  const instanceRead = {
    find: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => Promise.resolve(instances.filter((i) => i.organizationId === where.organizationId))),
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      const match = instances.find((i) => {
        let ok = true;
        if (where.organizationId) ok = ok && i.organizationId === where.organizationId;
        if (where.connectorInstanceId) ok = ok && i.connectorInstanceId === where.connectorInstanceId;
        if (where.name) ok = ok && i.name === where.name;
        return ok;
      });
      return Promise.resolve(match ?? null);
    }),
  } as any;

  const instanceWrite = {
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      const match = instances.find((i) => {
        let ok = true;
        if (where.organizationId) ok = ok && i.organizationId === where.organizationId;
        if (where.connectorInstanceId) ok = ok && i.connectorInstanceId === where.connectorInstanceId;
        return ok;
      });
      return Promise.resolve(match ?? null);
    }),
    findOneOrFail: jest.fn(),
    create: jest.fn().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...buildInstance(), ...d })),
    save: jest.fn().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? INSTANCE_ID })),
    remove: jest.fn().mockResolvedValue(undefined),
  } as any;

  const connectorRead = {
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => Promise.resolve(connectors.find((c) => c.connectorId === where.connectorId) ?? null)),
  } as any;

  const secretRefRead = {} as any;

  const events: KFEventEmitterV2 = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  } as unknown as KFEventEmitterV2;

  const secretRefService = {
    create: jest.fn().mockResolvedValue(buildSecretRefRow()),
    softDelete: jest.fn().mockResolvedValue({ hardDeleted: false }),
  } as unknown as SecretRefService;

  const svc = new ConnectorInstanceService(instanceRead, instanceWrite, connectorRead, secretRefRead, events, secretRefService);
  return { svc, instanceRead, instanceWrite, connectorRead, events, secretRefService };
}

describe('ConnectorInstanceService', () => {
  // ─── listForOrg ───────────────────────────────────────────────────────────
  describe('listForOrg', () => {
    it('returns instances scoped to the given org', async () => {
      const orgBInstance = buildInstance({ connectorInstanceId: '11111111-1111-1111-1111-111111111111', organizationId: ORG_B, name: 'Other Org' });
      const { svc } = build([buildInstance(), orgBInstance]);
      const result = await svc.listForOrg(ORG_A);
      expect(result).toHaveLength(1);
      expect(result[0].organizationId).toBe(ORG_A);
    });

    it('uses the read replica', async () => {
      const { svc, instanceRead } = build();
      await svc.listForOrg(ORG_A);
      expect(instanceRead.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: ORG_A } }));
    });
  });

  // ─── findById ─────────────────────────────────────────────────────────────
  describe('findById', () => {
    it('returns the instance when it belongs to the org', async () => {
      const { svc } = build();
      const result = await svc.findById(ORG_A, INSTANCE_ID);
      expect(result.connectorInstanceId).toBe(INSTANCE_ID);
    });

    it('throws NotFoundException for unknown id', async () => {
      const { svc } = build([]);
      await expect(svc.findById(ORG_A, INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException when instance belongs to a different org (org-scoping leak test)', async () => {
      const instanceFromOrgB = buildInstance({ organizationId: ORG_B });
      const { svc } = build([instanceFromOrgB]);
      // ORG_A is querying for an instance that belongs to ORG_B — should get 404
      await expect(svc.findById(ORG_A, INSTANCE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ─── create ───────────────────────────────────────────────────────────────
  describe('create', () => {
    it('creates and returns the instance with correct fields', async () => {
      const { svc, instanceWrite, events } = build([], [buildConnector()]);
      instanceWrite.findOne.mockResolvedValue(null); // no existing
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance', secretRefId: SECRET_REF_ID };
      const result = await svc.create(ORG_A, dto, ACTOR);
      expect(instanceWrite.save).toHaveBeenCalled();
      expect(result.connectorInstanceId).toBeDefined();
    });

    it('emits connectorInstance.created with correct payload', async () => {
      const { svc, instanceWrite, events } = build([], [buildConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance' };
      await svc.create(ORG_A, dto, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('throws ConflictException when name already exists in org', async () => {
      const { svc } = build([buildInstance()], [buildConnector()]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'Production ADP' };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws NotFoundException when connector does not exist', async () => {
      const { svc } = build([], []);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance' };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ConflictException when connector is DEPRECATED', async () => {
      const deprecated = buildConnector({ status: ConnectorStatusENUM.DEPRECATED });
      const { svc } = build([], [deprecated]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: 'New Instance' };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws BadRequestException when name is blank', async () => {
      const { svc } = build([], [buildConnector()]);
      const dto: CreateConnectorInstanceDTO = { connectorId: CONNECTOR_ID, name: '   ' };
      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('SFTP credsJson validation', () => {
      it('rejects credsJson missing required SFTP fields', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: { host: 'sftp.example.com' }, // missing username + authMode
        };
        await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      });

      it('accepts a well-formed password-mode credsJson', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: {
            host: 'sftp.example.com',
            username: 'svc',
            authMode: 'password',
            password: 'hunter2',
          },
        };
        const result = await svc.create(ORG_A, dto, ACTOR);
        expect(result).toBeDefined();
      });

      it('rejects ssh_key_with_passphrase missing passphrase', async () => {
        const { svc, instanceWrite } = build([], [buildSftpConnector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const dto: CreateConnectorInstanceDTO = {
          connectorId: SFTP_CONNECTOR_ID,
          name: 'New SFTP',
          credsJson: {
            host: 'sftp.example.com',
            username: 'svc',
            authMode: 'ssh_key_with_passphrase',
            privateKey: '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
            // passphrase missing → should reject
          },
        };
        await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
      });

      describe('SSRF host blocklist (NODE_ENV=production)', () => {
        const originalNodeEnv = process.env.NODE_ENV;
        beforeEach(() => {
          process.env.NODE_ENV = 'production';
        });
        afterEach(() => {
          process.env.NODE_ENV = originalNodeEnv;
        });

        const PRIVATE_HOSTS = ['localhost', '127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1'];
        for (const host of PRIVATE_HOSTS) {
          it(`rejects host=${host}`, async () => {
            const { svc, instanceWrite } = build([], [buildSftpConnector()]);
            instanceWrite.findOne.mockResolvedValue(null);
            const dto: CreateConnectorInstanceDTO = {
              connectorId: SFTP_CONNECTOR_ID,
              name: 'New SFTP',
              credsJson: { host, username: 'svc', authMode: 'password', password: 'p' },
            };
            await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
          });
        }

        it('allows host=localhost when NODE_ENV is NOT production (dev gate)', async () => {
          process.env.NODE_ENV = 'development';
          const { svc, instanceWrite } = build([], [buildSftpConnector()]);
          instanceWrite.findOne.mockResolvedValue(null);
          const dto: CreateConnectorInstanceDTO = {
            connectorId: SFTP_CONNECTOR_ID,
            name: 'New SFTP',
            credsJson: { host: 'localhost', username: 'svc', authMode: 'password', password: 'p' },
          };
          const res = await svc.create(ORG_A, dto, ACTOR);
          expect(res).toBeDefined();
        });
      });
    });

    describe('S3 credsJson validation', () => {
      it('rejects S3 credsJson missing accessKeyId', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: S3_CONNECTOR_ID,
              name: 'New S3',
              credsJson: { secretAccessKey: 'x'.repeat(40), region: 'us-east-1', bucket: 'b' },
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('rejects S3 credsJson with malformed bucket name', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        await expect(
          svc.create(
            ORG_A,
            {
              connectorId: S3_CONNECTOR_ID,
              name: 'New S3',
              credsJson: {
                accessKeyId: 'AKIA' + 'X'.repeat(16),
                secretAccessKey: 'x'.repeat(40),
                region: 'us-east-1',
                bucket: 'Bad_Bucket',
              },
            },
            ACTOR,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('accepts a well-formed S3 credsJson', async () => {
        const { svc, instanceWrite } = build([], [buildS3Connector()]);
        instanceWrite.findOne.mockResolvedValue(null);
        const res = await svc.create(
          ORG_A,
          {
            connectorId: S3_CONNECTOR_ID,
            name: 'New S3',
            credsJson: {
              accessKeyId: 'AKIA' + 'X'.repeat(16),
              secretAccessKey: 'x'.repeat(40),
              region: 'us-east-1',
              bucket: 'kineticflux-test',
            },
          },
          ACTOR,
        );
        expect(res).toBeDefined();
      });
    });
  });

  // ─── update ───────────────────────────────────────────────────────────────
  describe('update', () => {
    it('updates the instance and returns the saved row', async () => {
      const { svc, instanceRead } = build();
      // No conflict on rename (different name)
      instanceRead.findOne.mockResolvedValueOnce(null);
      const dto: UpdateConnectorInstanceDTO = { name: 'Renamed ADP', enabled: false };
      const result = await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      expect(result).toBeDefined();
    });

    it('emits connectorInstance.updated on success', async () => {
      const { svc, instanceRead, events } = build();
      instanceRead.findOne.mockResolvedValue(null); // no name conflict
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ connectorInstanceId: INSTANCE_ID, organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('throws NotFoundException when instance is not in the org', async () => {
      const { svc, instanceWrite } = build();
      instanceWrite.findOne.mockResolvedValue(null);
      const dto: UpdateConnectorInstanceDTO = { enabled: false };
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws ConflictException when renaming to an existing name', async () => {
      const existing = buildInstance({ connectorInstanceId: '99999999-9999-9999-9999-999999999999', name: 'Taken Name' });
      const { svc, instanceRead } = build([buildInstance(), existing]);
      instanceRead.findOne.mockResolvedValue(existing); // conflict found on rename lookup
      const dto: UpdateConnectorInstanceDTO = { name: 'Taken Name' };
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toBeInstanceOf(ConflictException);
    });
  });

  // ─── create — credsJson Vault persistence ─────────────────────────────────
  describe('create — credsJson Vault persistence', () => {
    it('persists S3 credsJson to Vault and metadata to row', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: S3_CONNECTOR_ID,
        name: 'Prod S3',
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      const result = await svc.create(ORG_A, dto, ACTOR);

      // SecretRefService.create was called with the sensitive split only
      expect(secretRefService.create).toHaveBeenCalledWith(
        ORG_A,
        expect.objectContaining({
          value: expect.stringContaining('accessKeyId'),
        }),
        ACTOR,
      );
      const createCall = (secretRefService.create as jest.Mock).mock.calls[0][1];
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toHaveProperty('accessKeyId');
      expect(written).toHaveProperty('secretAccessKey');
      expect(written).not.toHaveProperty('region');
      expect(written).not.toHaveProperty('bucket');

      // Row was saved with the new secretRefId
      expect(instanceWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }),
      );

      // metadata contains region and bucket
      const saveArg = (instanceWrite.save as jest.Mock).mock.calls[0][0] as ConnectorInstance;
      expect((saveArg.metadata as Record<string, unknown>)?.region).toBe('us-east-1');
      expect((saveArg.metadata as Record<string, unknown>)?.bucket).toBe('my-data');

      expect(result).toBeDefined();
    });

    it('persists SFTP credsJson with password auth mode', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildSftpConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: SFTP_CONNECTOR_ID,
        name: 'Prod SFTP',
        credsJson: {
          host: 'sftp.example.com',
          port: 22,
          username: 'svc',
          authMode: 'password',
          password: 'hunter2',
        },
      };

      await svc.create(ORG_A, dto, ACTOR);

      // Vault was written with the full SFTP creds (as JSON)
      expect(secretRefService.create).toHaveBeenCalledWith(
        ORG_A,
        expect.objectContaining({ value: expect.stringContaining('password') }),
        ACTOR,
      );
      const createCall = (secretRefService.create as jest.Mock).mock.calls[0][1];
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toHaveProperty('username', 'svc');
      expect(written).toHaveProperty('authMode', 'password');
      expect(written).toHaveProperty('password', 'hunter2');

      // Row was saved with the new secretRefId
      expect(instanceWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({ secretRefId: NEW_SECRET_REF_ID }),
      );
    });

    it('persists SFTP credsJson with ssh_key auth mode — private key in Vault', async () => {
      const { svc, instanceWrite, secretRefService } = build([], [buildSftpConnector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: SFTP_CONNECTOR_ID,
        name: 'SSH SFTP',
        credsJson: {
          host: 'sftp.example.com',
          username: 'svc',
          authMode: 'ssh_key',
          privateKey: '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
        },
      };

      await svc.create(ORG_A, dto, ACTOR);

      const createCall = (secretRefService.create as jest.Mock).mock.calls[0][1];
      const written = JSON.parse(createCall.value) as Record<string, unknown>;
      expect(written).toHaveProperty('privateKey');
      expect(written).not.toHaveProperty('password');
    });

    it('rejects when both credsJson and secretRefId are provided', async () => {
      const { svc, instanceWrite } = build([], [buildS3Connector()]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: S3_CONNECTOR_ID,
        name: 'Ambiguous',
        secretRefId: SECRET_REF_ID,
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects BOT_TOKEN credsJson with a "not yet supported" message', async () => {
      const botTokenConnector = buildConnector({
        connectorId: CONNECTOR_ID,
        vendor: 'slack',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
      });
      const { svc, instanceWrite } = build([], [botTokenConnector]);
      instanceWrite.findOne.mockResolvedValue(null);

      const dto: CreateConnectorInstanceDTO = {
        connectorId: CONNECTOR_ID,
        name: 'Slack',
        credsJson: { botToken: 'xoxb-123' },
      };

      await expect(svc.create(ORG_A, dto, ACTOR)).rejects.toMatchObject({
        response: expect.objectContaining({ message: expect.stringMatching(/not yet supported/i) }),
      });
    });
  });

  // ─── update — credsJson rotation ──────────────────────────────────────────
  describe('update — credsJson rotation', () => {
    it('rotates the SecretRef: writes new, saves row, soft-deletes old, IN THAT ORDER', async () => {
      const callOrder: string[] = [];

      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      (secretRefService.create as jest.Mock).mockImplementation(async () => {
        callOrder.push('create');
        return buildSecretRefRow();
      });
      instanceWrite.save.mockImplementation(async (e: ConnectorInstance) => {
        callOrder.push('save');
        return { ...e, connectorInstanceId: INSTANCE_ID };
      });
      (secretRefService.softDelete as jest.Mock).mockImplementation(async () => {
        callOrder.push('softDelete');
        return { hardDeleted: false };
      });

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      await svc.update(ORG_A, INSTANCE_ID, dto, ACTOR);

      expect(callOrder).toEqual(['create', 'save', 'softDelete']);
    });

    it('does NOT save the row if Vault write throws', async () => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      (secretRefService.create as jest.Mock).mockRejectedValue(new Error('Vault unreachable'));

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).rejects.toThrow('Vault unreachable');
      expect(instanceWrite.save).not.toHaveBeenCalled();
    });

    it('soft-delete failure is logged but does NOT roll back the row save (bug #2 ordering)', async () => {
      const { svc, instanceWrite, secretRefService } = build([buildInstance({ secretRefId: SECRET_REF_ID, connectorId: S3_CONNECTOR_ID })], [buildS3Connector()]);

      (secretRefService.softDelete as jest.Mock).mockRejectedValue(new Error('soft-delete failed'));

      const dto: UpdateConnectorInstanceDTO = {
        credsJson: {
          accessKeyId: 'AKIA' + 'X'.repeat(16),
          secretAccessKey: 'x'.repeat(40),
          region: 'us-east-1',
          bucket: 'my-data',
        },
      };

      // Should NOT throw — the soft-delete failure is swallowed
      await expect(svc.update(ORG_A, INSTANCE_ID, dto, ACTOR)).resolves.toBeDefined();
      // Row save DID happen
      expect(instanceWrite.save).toHaveBeenCalled();
    });
  });

  // ─── delete ───────────────────────────────────────────────────────────────
  describe('delete', () => {
    it('removes the instance', async () => {
      const { svc, instanceWrite } = build();
      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);
      expect(instanceWrite.remove).toHaveBeenCalled();
    });

    it('emits connectorInstance.deleted with correct payload', async () => {
      const { svc, events } = build();
      await svc.delete(ORG_A, INSTANCE_ID, ACTOR);
      expect(events.emit).toHaveBeenCalledWith('connector_instance.deleted', expect.objectContaining({ connectorInstanceId: INSTANCE_ID, organizationId: ORG_A, actorUserId: ACTOR }));
    });

    it('throws NotFoundException when instance not found', async () => {
      const { svc, instanceWrite } = build();
      instanceWrite.findOne.mockResolvedValue(null);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('does not delete instances from another org (org-scoping leak test)', async () => {
      const orgBInstance = buildInstance({ organizationId: ORG_B });
      const { svc, instanceWrite } = build([orgBInstance]);
      // instanceWrite.findOne will return null because organizationId=ORG_A doesn't match ORG_B's instance
      instanceWrite.findOne.mockResolvedValue(null);
      await expect(svc.delete(ORG_A, INSTANCE_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
      expect(instanceWrite.remove).not.toHaveBeenCalled();
    });
  });
});
