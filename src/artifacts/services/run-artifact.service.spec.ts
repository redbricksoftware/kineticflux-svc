import { BadGatewayException, BadRequestException, MethodNotAllowedException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import { type FindManyOptions, type Relation } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { User, Organization, FlowRun as FlowRunEntity } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { S3DeleteTimeoutError, SignedUrlService } from './signed-url.service.js';
import { PLATFORM_S3_SENTINEL } from '../artifact.constants.js';
import { internalArtifactLockKey, RunArtifactService, SWEEP_CROSS_ORG_COMMENT } from './run-artifact.service.js';
import { CROSS_ORG_MARKER_RX, ORG_PREDICATE_RX } from '../../assist/guards/missing-org-filter.guard.js';

// Typed mock bags so unbound-method does not fire and `.mock.calls` reads typed.
interface WriteRepoMock {
  query: jest.Mock;
  save: jest.Mock<Promise<RunArtifact[]>, [RunArtifact[]]>;
  delete: jest.Mock<Promise<{ affected: number }>, [Record<string, unknown>]>;
  find: jest.Mock<Promise<RunArtifact[]>, [FindManyOptions<RunArtifact>?]>;
  findOne: jest.Mock;
  manager: { transaction: jest.Mock };
}

/**
 * Stand-in for the EntityManager handed to `manager.transaction(cb)`. Records
 * the raw `query()` calls so the specs can assert statement ORDER — the
 * timeouts and the advisory lock must both precede the existence check.
 */
interface QueryBuilderMock {
  where: jest.Mock<QueryBuilderMock, [string, Record<string, unknown>?]>;
  andWhere: jest.Mock<QueryBuilderMock, [string, Record<string, unknown>?]>;
  getOne: jest.Mock<Promise<RunArtifact | null>, []>;
}
interface TxManagerMock {
  query: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
  createQueryBuilder: jest.Mock<QueryBuilderMock, [unknown, string]>;
  getRepository: jest.Mock<{ save: jest.Mock }, [unknown]>;
}

function makeQueryBuilderMock(getOne: jest.Mock<Promise<RunArtifact | null>, []>): QueryBuilderMock {
  const qb: Partial<QueryBuilderMock> = { getOne };
  // Chainable: every where/andWhere returns the same builder, so the specs can
  // read back the full predicate list off one object.
  const chain = (_sql: string, _params?: Record<string, unknown>): QueryBuilderMock => qb as QueryBuilderMock;
  qb.where = jest.fn(chain);
  qb.andWhere = jest.fn(chain);
  return qb as QueryBuilderMock;
}
interface ReadRepoMock {
  find: jest.Mock<Promise<RunArtifact[]>, [FindManyOptions<RunArtifact>?]>;
  findOne: jest.Mock;
  createQueryBuilder: jest.Mock;
}
interface EventsMock {
  emit: jest.Mock;
  sendMessage: jest.Mock;
}
interface SignedUrlMock {
  mint: jest.Mock;
  deleteObject: jest.Mock;
}

const ORG_A = 'aaaa0000-0000-0000-0000-000000000001';
const ORG_B = 'bbbb0000-0000-0000-0000-000000000002';
const RUN_ID = 'cccc0000-0000-0000-0000-000000000003';
const ARTIFACT_ID = 'dddd0000-0000-0000-0000-000000000004';

function makeArtifact(overrides: Partial<RunArtifact> = {}): RunArtifact {
  return {
    runArtifactId: ARTIFACT_ID,
    organizationId: ORG_A,
    flowRunId: RUN_ID,
    vertexId: 'vertex-1',
    destinationKind: DestinationKindENUM.S3,
    destinationRef: {
      bucketKey: 'exports/run-1/output.csv',
      bucket: 'test-bucket',
      region: 'us-east-1',
      connectorInstanceId: 'ci-001',
    },
    filename: 'output.csv',
    mimeType: 'text/csv',
    sizeBytes: '1024',
    checksum: 'abc123',
    createdAt: new Date('2026-05-09T00:00:00Z'),
    expiresAt: new Date(Date.now() + 86_400_000), // 24h from now
    metadataJson: null,
    standardFields: {
      createdDate: new Date(),
      updatedDate: new Date(),
      modifiedByUser: null as unknown as Relation<User>,
    },
    organization: null as unknown as Relation<Organization>,
    flowRun: null as unknown as Relation<FlowRunEntity>,
    ...overrides,
  };
}

interface FlowRunWriteRepoMock {
  createQueryBuilder: jest.Mock;
  update: jest.Mock;
}

describe('RunArtifactService', () => {
  let service: RunArtifactService;
  let writeRepo: WriteRepoMock;
  let readRepo: ReadRepoMock;
  let flowRunWriteRepo: FlowRunWriteRepoMock;
  let flowRunGetOne: jest.Mock;
  let events: EventsMock;
  let signedUrlService: SignedUrlMock;
  let txManager: TxManagerMock;
  let txGetOne: jest.Mock<Promise<RunArtifact | null>, []>;
  let txSave: jest.Mock;

  beforeEach(async () => {
    txGetOne = jest.fn().mockResolvedValue(null) as jest.Mock<Promise<RunArtifact | null>, []>;
    txSave = jest.fn();
    txManager = {
      query: jest.fn().mockResolvedValue([]) as TxManagerMock['query'],
      createQueryBuilder: jest.fn((_entity: unknown, _alias: string) => makeQueryBuilderMock(txGetOne)),
      getRepository: jest.fn((_entity: unknown) => ({ save: txSave })),
    };
    writeRepo = {
      query: jest.fn().mockResolvedValue([]),
      save: jest.fn() as WriteRepoMock['save'],
      delete: jest.fn() as WriteRepoMock['delete'],
      find: jest.fn() as WriteRepoMock['find'],
      findOne: jest.fn(),
      manager: {
        transaction: jest.fn((cb: (m: TxManagerMock) => Promise<unknown>) => cb(txManager)),
      },
    };
    flowRunGetOne = jest.fn();
    flowRunWriteRepo = {
      createQueryBuilder: jest.fn().mockReturnValue({
        comment: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: flowRunGetOne,
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    readRepo = {
      find: jest.fn() as ReadRepoMock['find'],
      findOne: jest.fn(),
      // Overridden per-suite by the sweep specs; unused elsewhere.
      createQueryBuilder: jest.fn(),
    };
    events = {
      emit: jest.fn().mockReturnValue(true),
      sendMessage: jest.fn().mockResolvedValue(undefined),
    };
    signedUrlService = {
      mint: jest.fn().mockResolvedValue('https://signed-url.example.com/test'),
      deleteObject: jest.fn().mockResolvedValue('deleted'),
    };

    const module = await Test.createTestingModule({
      providers: [
        RunArtifactService,
        { provide: getRepositoryToken(RunArtifact), useValue: writeRepo },
        { provide: getRepositoryToken(RunArtifact, 'read'), useValue: readRepo },
        { provide: getRepositoryToken(FlowRun), useValue: flowRunWriteRepo },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: SignedUrlService, useValue: signedUrlService },
        { provide: PlatformSettingsService, useValue: { getInt: (_key: string, fallback: number) => Promise.resolve(fallback) } },
      ],
    }).compile();

    service = module.get<RunArtifactService>(RunArtifactService);
  });

  // -------------------------------------------------------------------------
  // createBatch
  // -------------------------------------------------------------------------
  describe('createBatch', () => {
    // Helper DTO for artifact rows
    function makeDto(overrides: Partial<CreateRunArtifactDTO> = {}): CreateRunArtifactDTO {
      return {
        flowRunId: RUN_ID,
        vertexId: 'v1',
        destinationKind: DestinationKindENUM.S3,
        destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1' },
        destination: { kind: 'S3' as const, connectorInstanceId: 'ci-1', bucketKey: 'k' },
        filename: 'out.csv',
        mimeType: 'text/csv',
        sizeBytes: 500,
        checksum: 'abc',
        ...overrides,
      };
    }

    // The re-read fixtures below MUST carry the same (vertexId, checksum,
    // filename) as the DTOs that produced them — the service correlates the
    // re-read rows back to the insert set by that dedup key to decide what it
    // may emit for (F3). A fixture whose keys don't line up silently tests
    // nothing.
    const savedForDto = (o: Partial<RunArtifact> = {}): RunArtifact => makeArtifact({ vertexId: 'v1', checksum: 'abc', filename: 'out.csv', ...o });

    it('takes the time of deletion from expirySeconds only', async () => {
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([savedForDto()]);
      writeRepo.save.mockResolvedValue([savedForDto()]);
      await service.createBatch(ORG_A, RUN_ID, [makeDto({ expiresAt: '2020-01-01T00:00:00Z', destination: { kind: 'S3', connectorInstanceId: 'ci-1', bucketKey: 'k', expirySeconds: 3600 } })]);
      const [[row]] = writeRepo.save.mock.calls[0] as [Array<Partial<RunArtifact>>];
      expect(Math.abs(row.expiresAt!.getTime() - Date.now() - 3_600_000)).toBeLessThan(60_000);
    });

    it('saves new rows and emits artifact.created per row', async () => {
      const saved = [savedForDto()];
      // First find() = existence check (no existing rows); second find() = re-read stable PKs.
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce(saved);
      writeRepo.save.mockResolvedValue(saved);

      const result = await service.createBatch(ORG_A, RUN_ID, [makeDto()]);

      // save() called once (new rows)
      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<Partial<RunArtifact>>];
      expect(savedRows[0].organizationId).toBe(ORG_A);
      expect(savedRows[0].flowRunId).toBe(RUN_ID);

      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith(
        'artifact.created',
        expect.objectContaining({
          runArtifactId: ARTIFACT_ID,
          organizationId: ORG_A,
        }),
      );

      expect(result).toEqual(saved);
    });

    describe('S3 endpoint (svc-006-02)', () => {
      const withEndpoint = (endpoint: unknown) => makeDto({ destinationRef: { bucketKey: 'k', bucket: 'b', region: 'us-east-1', endpoint } });
      const originalEnv = process.env.NODE_ENV;
      afterEach(() => {
        process.env.NODE_ENV = originalEnv;
      });

      it.each(['http://127.0.0.1:9200', 'http://169.254.169.254/latest', 'http://localhost:6379'])('rejects %s in a deployed environment and stores nothing', async (endpoint) => {
        process.env.NODE_ENV = 'production';
        writeRepo.find.mockResolvedValue([]);
        await expect(service.createBatch(ORG_A, RUN_ID, [makeDto({ vertexId: 'ok' }), withEndpoint(endpoint)])).rejects.toMatchObject({ response: { code: 'CONNECTOR_HOST_NOT_ALLOWED' } });
        expect(writeRepo.save).not.toHaveBeenCalled();
      });

      it('rejects an endpoint that is not a string', async () => {
        writeRepo.find.mockResolvedValue([]);
        await expect(service.createBatch(ORG_A, RUN_ID, [withEndpoint({ hostname: '127.0.0.1' })])).rejects.toBeInstanceOf(BadRequestException);
        expect(writeRepo.save).not.toHaveBeenCalled();
      });

      // The bytes are already in S3 and this row is the only pointer to them. The
      // name is checked again before every use.
      it('stores the row when the name cannot be resolved right now', async () => {
        process.env.NODE_ENV = 'production';
        writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([savedForDto()]);
        await service.createBatch(ORG_A, RUN_ID, [withEndpoint('https://s3.does-not-exist.invalid')]);
        expect(writeRepo.save).toHaveBeenCalledTimes(1);
      });

      it('stores a public endpoint', async () => {
        process.env.NODE_ENV = 'production';
        writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([savedForDto()]);
        await service.createBatch(ORG_A, RUN_ID, [withEndpoint('https://8.8.8.8')]);
        expect(writeRepo.save).toHaveBeenCalledTimes(1);
      });
    });

    it('emits artifact.created once per row in batch', async () => {
      const saved = [savedForDto({ runArtifactId: 'id1' }), savedForDto({ runArtifactId: 'id2', vertexId: 'v2', checksum: 'def' })];
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce(saved);
      writeRepo.save.mockResolvedValue(saved);

      await service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto({ vertexId: 'v2', checksum: 'def' })]);
      expect(events.emit).toHaveBeenCalledTimes(2);
    });

    it('skips already-existing rows AND does not re-emit for them (PATTERN-IDEMPOTENT — runner retry dedup, F3)', async () => {
      // makeDto() uses vertexId='v1', checksum='abc', filename='out.csv' — match exactly.
      const existing = makeArtifact({ vertexId: 'v1', checksum: 'abc', filename: 'out.csv' });
      // First find() = existence check returns the existing row
      writeRepo.find.mockResolvedValueOnce([existing]).mockResolvedValueOnce([existing]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto()]);

      // save() must NOT be called for the duplicate artifact row
      expect(writeRepo.save).not.toHaveBeenCalled();
      // F3: emit-on-mutation. Nothing was inserted, so nothing may be emitted —
      // a runner retry must not replay artifact.created to every consumer.
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('emits only for the genuinely-new rows in a partially-deduped batch (F3)', async () => {
      const existingArtifact = makeArtifact({ runArtifactId: 'id-existing', vertexId: 'v1', checksum: 'abc', filename: 'out.csv' });
      const insertedArtifact = makeArtifact({ runArtifactId: 'id-new', vertexId: 'v2', checksum: 'def', filename: 'new.csv' });
      writeRepo.find
        .mockResolvedValueOnce([existingArtifact]) // existence check
        .mockResolvedValueOnce([existingArtifact, insertedArtifact]); // re-read returns both
      writeRepo.save.mockResolvedValue([insertedArtifact]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto({ vertexId: 'v2', checksum: 'def', filename: 'new.csv' })]);

      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('artifact.created', expect.objectContaining({ runArtifactId: 'id-new' }));
      expect(events.emit).not.toHaveBeenCalledWith('artifact.created', expect.objectContaining({ runArtifactId: 'id-existing' }));
    });

    // -----------------------------------------------------------------------
    // runart-4 — WITHIN-batch duplicates. The existence filter only knows rows
    // already in the DB; two identical-key records in ONE batch both survive it,
    // both get saved (no unique index arbitrates on the RANGE-partitioned
    // table), and the emit loop fires artifact.created twice for one logical
    // artifact. They must be collapsed to one BEFORE the save + emit.
    // -----------------------------------------------------------------------

    it('collapses within-batch duplicate records to ONE saved row and ONE artifact.created emit (runart-4 — PATTERN-IDEMPOTENT)', async () => {
      // Model the DB honestly: every row handed to save() becomes a DISTINCT
      // persisted row (no unique index), and the re-read returns exactly those.
      // So if the batch dedup regresses, save sees 2 and the re-read yields 2 →
      // 2 emits — which is precisely the bug.
      let persisted: RunArtifact[] = [];
      writeRepo.save.mockImplementation((toSave) => {
        persisted = toSave.map((r, i) => ({ ...r, runArtifactId: `saved-${i}` }));
        return Promise.resolve(persisted);
      });
      writeRepo.find
        .mockResolvedValueOnce([]) // existence check: nothing pre-exists
        .mockImplementationOnce(() => Promise.resolve(persisted)); // re-read = what was persisted

      // Two records sharing (flowRunId, vertexId='v1', checksum='abc', filename='out.csv').
      await service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto()]);

      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const [savedRows] = writeRepo.save.mock.calls[0];
      expect(savedRows).toHaveLength(1);
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('artifact.created', expect.objectContaining({ organizationId: ORG_A }));
    });

    it('returns one row per request record, in request order (svc-005-02, svc-006-07)', async () => {
      // The runner and the agent pair their placeholders with this response by
      // index, and a find() with no ORDER BY promises nothing.
      const a = savedForDto({ runArtifactId: 'id-a' });
      const b = savedForDto({ runArtifactId: 'id-b', vertexId: 'v2', checksum: 'def' });
      const duplicateOfA = savedForDto({ runArtifactId: 'id-a2' });
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([b, a, duplicateOfA]);

      const result = await service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto({ vertexId: 'v2', checksum: 'def' }), makeDto()]);

      expect(result.map((r) => r.runArtifactId)).toEqual(['id-a', 'id-b', 'id-a']);
    });

    it('persists and emits EVERY record when a batch has all-distinct dedupeKeys (runart-4 negative control)', async () => {
      let persisted: RunArtifact[] = [];
      writeRepo.save.mockImplementation((toSave) => {
        persisted = toSave.map((r, i) => ({ ...r, runArtifactId: `saved-${i}` }));
        return Promise.resolve(persisted);
      });
      writeRepo.find.mockResolvedValueOnce([]).mockImplementationOnce(() => Promise.resolve(persisted));

      await service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto({ vertexId: 'v2', checksum: 'def', filename: 'other.csv' })]);

      const [savedRows] = writeRepo.save.mock.calls[0];
      expect(savedRows).toHaveLength(2);
      expect(events.emit).toHaveBeenCalledTimes(2);
    });

    // -----------------------------------------------------------------------
    // F4 — vertexId='run' is reserved by spec §7.3 for svc-side run-scoped
    // artifacts (createInternal's step-trace sentinel). Accepting it from the
    // runner/agent ingress path bypassed dedup entirely AND let a caller
    // permanently suppress the real step-trace flush.
    // -----------------------------------------------------------------------

    it("rejects a batch containing the reserved vertexId='run' sentinel (F4)", async () => {
      await expect(service.createBatch(ORG_A, RUN_ID, [makeDto({ vertexId: 'run' })])).rejects.toBeInstanceOf(BadRequestException);
      expect(writeRepo.save).not.toHaveBeenCalled();
      expect(writeRepo.find).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("rejects the whole batch when only ONE record carries vertexId='run' (F4)", async () => {
      await expect(service.createBatch(ORG_A, RUN_ID, [makeDto(), makeDto({ vertexId: 'run', checksum: 'zzz' })])).rejects.toBeInstanceOf(BadRequestException);
      // Fails BEFORE any write — the legitimate sibling row is not half-applied.
      expect(writeRepo.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('rejects a forged step-trace sentinel that would suppress the real flush (F4 — the suppression scenario)', async () => {
      // A caller-supplied vertexId='run' row with metadata {kind:'step-trace'}
      // makes findStepTraceKey() find one forever, so StepTraceFlushService
      // permanently skips writing the genuine trace for this run.
      const forged = makeDto({
        vertexId: 'run',
        metadata: { kind: 'step-trace' } as unknown as CreateRunArtifactDTO['metadata'],
      });

      await expect(service.createBatch(ORG_A, RUN_ID, [forged])).rejects.toBeInstanceOf(BadRequestException);
      expect(writeRepo.save).not.toHaveBeenCalled();
    });

    it("negative control: a vertexId that merely CONTAINS 'run' is still accepted (F4)", async () => {
      const saved = [savedForDto({ vertexId: 'run-summary' })];
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce(saved);
      writeRepo.save.mockResolvedValue(saved);

      await expect(service.createBatch(ORG_A, RUN_ID, [makeDto({ vertexId: 'run-summary' })])).resolves.toEqual(saved);
      expect(writeRepo.save).toHaveBeenCalledTimes(1);
    });

    it('inserts genuinely new rows when some are duplicates', async () => {
      const existingArtifact = savedForDto();
      const newArtifact = savedForDto({ runArtifactId: 'id2', vertexId: 'v2', checksum: 'def', filename: 'new.csv' });
      // Existence check: v1/abc/out.csv already exists; v2/def/new.csv does not
      writeRepo.find
        .mockResolvedValueOnce([existingArtifact]) // existence check
        .mockResolvedValueOnce([existingArtifact, newArtifact]); // re-read
      writeRepo.save.mockResolvedValue([newArtifact]);

      const dtos = [makeDto(), makeDto({ vertexId: 'v2', checksum: 'def', filename: 'new.csv' })];
      await service.createBatch(ORG_A, RUN_ID, dtos);

      // Only the new row should be saved
      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<Partial<RunArtifact>>];
      expect(savedRows).toHaveLength(1);
      expect(savedRows[0].vertexId).toBe('v2');
    });

    it('stores a truncation marker (not null) when metadata exceeds the 8 KB cap (M17)', async () => {
      const oversized = { blob: 'x'.repeat(9000) };
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([makeArtifact()]);
      writeRepo.save.mockResolvedValue([makeArtifact()]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto({ metadata: oversized as unknown as CreateRunArtifactDTO['metadata'] })]);

      // save() receives the built rows with the truncation marker
      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<{ metadataJson: unknown }>];
      expect(savedRows[0].metadataJson).toMatchObject({ truncated: true });
      // Must NOT be silently dropped to null.
      expect(savedRows[0].metadataJson).not.toBeNull();
    });

    it('stores metadata as-is when under the 8 KB cap (M17)', async () => {
      const small = { ok: true };
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([makeArtifact()]);
      writeRepo.save.mockResolvedValue([makeArtifact()]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto({ metadata: small as unknown as CreateRunArtifactDTO['metadata'] })]);

      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<{ metadataJson: unknown }>];
      expect(savedRows[0].metadataJson).toEqual(small);
    });

    // -----------------------------------------------------------------------
    // F7 — MAX_METADATA_BYTES is a BYTE cap, not a UTF-16 code-unit cap.
    // -----------------------------------------------------------------------

    it('truncates multi-byte metadata that is under the cap in UTF-16 units but over it in bytes (F7 — emoji)', async () => {
      // 2500 × '😀' = 5000 UTF-16 code units (under 8192) but 10000 UTF-8 bytes
      // (over 8192). A `raw.length` check passes this straight into the column.
      const emoji = { blob: '😀'.repeat(2500) };
      const raw = JSON.stringify(emoji);
      expect(raw.length).toBeLessThan(8 * 1024);
      expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(8 * 1024);

      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([makeArtifact()]);
      writeRepo.save.mockResolvedValue([makeArtifact()]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto({ metadata: emoji as unknown as CreateRunArtifactDTO['metadata'] })]);

      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<{ metadataJson: { truncated?: boolean; originalBytes?: number } | null }>];
      expect(savedRows[0].metadataJson).toMatchObject({ truncated: true });
      // originalBytes must report BYTES, not code units.
      expect(savedRows[0].metadataJson?.originalBytes).toBe(Buffer.byteLength(raw, 'utf8'));
    });

    it('truncates multi-byte metadata that is under the cap in UTF-16 units but over it in bytes (F7 — CJK)', async () => {
      // '中' is 1 UTF-16 code unit but 3 UTF-8 bytes.
      const cjk = { blob: '中'.repeat(4000) };
      const raw = JSON.stringify(cjk);
      expect(raw.length).toBeLessThan(8 * 1024);
      expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(8 * 1024);

      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([makeArtifact()]);
      writeRepo.save.mockResolvedValue([makeArtifact()]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto({ metadata: cjk as unknown as CreateRunArtifactDTO['metadata'] })]);

      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<{ metadataJson: unknown }>];
      expect(savedRows[0].metadataJson).toMatchObject({ truncated: true });
    });

    it('negative control: ASCII metadata just under the byte cap is still stored verbatim (F7)', async () => {
      const ascii = { blob: 'x'.repeat(8 * 1024 - 32) };
      expect(Buffer.byteLength(JSON.stringify(ascii), 'utf8')).toBeLessThan(8 * 1024);

      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([makeArtifact()]);
      writeRepo.save.mockResolvedValue([makeArtifact()]);

      await service.createBatch(ORG_A, RUN_ID, [makeDto({ metadata: ascii as unknown as CreateRunArtifactDTO['metadata'] })]);

      const [savedRows] = writeRepo.save.mock.calls[0] as [Array<{ metadataJson: unknown }>];
      expect(savedRows[0].metadataJson).toEqual(ascii);
    });
  });

  // -------------------------------------------------------------------------
  // reconcileResult (61-F1)
  // -------------------------------------------------------------------------
  describe('reconcileResult', () => {
    const PLACEHOLDER = '019e4c58-96b3-7104-baf5-ce998faaa507';
    const REAL_ID = 'eeee0000-0000-0000-0000-000000000005';
    const SUBS = [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }];

    it('throws NotFoundException when the FlowRun is absent (org-scoped)', async () => {
      flowRunGetOne.mockResolvedValueOnce(null);
      await expect(service.reconcileResult(ORG_A, RUN_ID, SUBS)).rejects.toBeInstanceOf(NotFoundException);
      expect(flowRunWriteRepo.update).not.toHaveBeenCalled();
    });

    it('is a no-op when result is null (nothing persisted yet)', async () => {
      flowRunGetOne.mockResolvedValueOnce({ flowRunId: RUN_ID, organizationId: ORG_A, result: null });
      const out = await service.reconcileResult(ORG_A, RUN_ID, SUBS);
      expect(out).toEqual({ changed: false });
      expect(flowRunWriteRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('substitutes the placeholder in result, saves org-scoped, and emits run.artifacts_reconciled', async () => {
      flowRunGetOne.mockResolvedValueOnce({
        flowRunId: RUN_ID,
        organizationId: ORG_A,
        result: { outputs: { vA: { artifactId: PLACEHOLDER } }, status: 'SUCCEEDED' },
      });

      const out = await service.reconcileResult(ORG_A, RUN_ID, SUBS);

      expect(out).toEqual({ changed: true });
      expect(flowRunWriteRepo.update).toHaveBeenCalledWith({ flowRunId: RUN_ID, organizationId: ORG_A }, { result: { outputs: { vA: { artifactId: REAL_ID } }, status: 'SUCCEEDED' } });
      expect(events.emit).toHaveBeenCalledWith('run.artifacts_reconciled', expect.objectContaining({ flowRunId: RUN_ID, organizationId: ORG_A, substitutionCount: 1 }));
    });

    it('is an idempotent no-op when the placeholder is already absent', async () => {
      flowRunGetOne.mockResolvedValueOnce({
        flowRunId: RUN_ID,
        organizationId: ORG_A,
        // result already carries the real id — replay scenario.
        result: { outputs: { vA: { artifactId: REAL_ID } } },
      });

      const out = await service.reconcileResult(ORG_A, RUN_ID, SUBS);
      expect(out).toEqual({ changed: false });
      expect(flowRunWriteRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // listForRun
  // -------------------------------------------------------------------------
  describe('listForRun', () => {
    it('uses read replica and scopes by organizationId', async () => {
      readRepo.find.mockResolvedValue([makeArtifact()]);
      signedUrlService.mint.mockResolvedValue(null);

      await service.listForRun(ORG_A, RUN_ID);

      expect(readRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: ORG_A, flowRunId: RUN_ID },
        }),
      );
      // Org B query would use a different where — we verify the actual org is passed
    });

    it('does NOT return rows from a different org (query scoping)', async () => {
      readRepo.find.mockResolvedValue([]);
      await service.listForRun(ORG_B, RUN_ID);
      expect(readRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: ORG_B, flowRunId: RUN_ID },
        }),
      );
    });

    it('includes signed URLs for S3 rows', async () => {
      readRepo.find.mockResolvedValue([makeArtifact()]);
      signedUrlService.mint.mockResolvedValue('https://signed.url');

      const result = await service.listForRun(ORG_A, RUN_ID);

      // SVC-PERF-004: listForRun threads a shared per-batch creds cache into mint().
      expect(signedUrlService.mint).toHaveBeenCalledWith(ORG_A, expect.objectContaining({ runArtifactId: ARTIFACT_ID }), expect.any(Map));
      expect(result[0].signedUrl).toBe('https://signed.url');
    });

    // M21: the query must request at most MAX + 1 rows (the +1 lets the service
    // detect truncation) so a run with thousands of per-iteration artifacts
    // can't trigger an unbounded find() + signed-URL fan-out.
    it('caps the find() take so the fan-out is bounded (M21)', async () => {
      readRepo.find.mockResolvedValue([]);
      await service.listForRun(ORG_A, RUN_ID);
      const arg = readRepo.find.mock.calls[0][0] as { take?: number };
      expect(arg.take).toBe(201);
    });

    it('truncates the returned rows to the cap when over the limit (M21)', async () => {
      const overCap = Array.from({ length: 201 }, (_, i) => makeArtifact({ runArtifactId: `art-${i}` }));
      readRepo.find.mockResolvedValue(overCap);
      signedUrlService.mint.mockResolvedValue(null);
      const result = await service.listForRun(ORG_A, RUN_ID);
      expect(result).toHaveLength(200);
    });
  });

  // -------------------------------------------------------------------------
  // deleteOne
  // -------------------------------------------------------------------------
  describe('deleteOne', () => {
    it('S3 path: deletes S3 object and row, emits artifact.deleted', async () => {
      const artifact = makeArtifact({ destinationKind: DestinationKindENUM.S3 });
      readRepo.findOne.mockResolvedValue(artifact);
      signedUrlService.deleteObject.mockResolvedValue('deleted');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1');

      expect(signedUrlService.deleteObject).toHaveBeenCalledWith(ORG_A, artifact);
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(events.emit).toHaveBeenCalledWith(
        'artifact.deleted',
        expect.objectContaining({
          runArtifactId: ARTIFACT_ID,
          actorUserId: 'user-1',
        }),
      );
    });

    it('SFTP path: throws 405 MethodNotAllowedException', async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.SFTP }));
      await expect(service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1')).rejects.toThrow(MethodNotAllowedException);
      expect(signedUrlService.deleteObject).not.toHaveBeenCalled();
    });

    it('LOCAL_FS path: throws 405 MethodNotAllowedException', async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.LOCAL_FS }));
      await expect(service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1')).rejects.toThrow(MethodNotAllowedException);
    });

    it('throws 404 when artifact not found', async () => {
      readRepo.findOne.mockResolvedValue(null);
      await expect(service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1')).rejects.toThrow(NotFoundException);
    });

    // -----------------------------------------------------------------------
    // F8 — a failed S3 DeleteObject must NOT drop the metadata row. The row is
    // the only pointer to those bytes; deleting it orphans them permanently and
    // inverts the retention sweep's stated invariant.
    // -----------------------------------------------------------------------

    it('does NOT delete the row (and 502s) when S3 DeleteObject throws (F8)', async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.S3 }));
      signedUrlService.deleteObject.mockRejectedValue(new Error('AccessDenied'));

      await expect(service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1')).rejects.toBeInstanceOf(BadGatewayException);

      expect(writeRepo.delete).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("treats 'not_found' as success — the bytes are already gone (F8 negative control)", async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.S3 }));
      signedUrlService.deleteObject.mockResolvedValue('not_found');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1');

      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(events.emit).toHaveBeenCalledWith('artifact.deleted', expect.any(Object));
    });

    it("removes the row on 'connector_gone' — no retry can ever reach the object (F8)", async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.S3 }));
      signedUrlService.deleteObject.mockResolvedValue('connector_gone');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1');

      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(events.emit).toHaveBeenCalledWith('artifact.deleted', expect.any(Object));
    });

    // Used to assert the opposite. A Vault outage or a locked vault also answers
    // 'creds_failed', and dropping the row then loses the only pointer to an
    // object that still exists. (svc-006-01, svc-006-05)
    it("keeps the row and answers 503 on 'creds_failed'", async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.S3 }));
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      await expect(service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1')).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(writeRepo.delete).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('deletes a step trace, which the platform stores, like any other (svc-006-06)', async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationRef: { bucket: 'b', bucketKey: 'k', region: 'us-east-1', connectorInstanceId: PLATFORM_S3_SENTINEL } }));
      signedUrlService.deleteObject.mockResolvedValue('deleted');

      await service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1');

      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
    });
  });

  // -------------------------------------------------------------------------
  // createInternal (F2 — svc-30-F3 duplicate step-trace race)
  //
  // The 23505 catch this replaced was unreachable: the only unique index on
  // run_artifacts is PK (runArtifactId, createdAt) — a server-generated uuidv7
  // plus a timestamp — so two concurrent inserts never conflict.
  // -------------------------------------------------------------------------
  describe('createInternal', () => {
    const STEP_TRACE_INPUT = {
      organizationId: ORG_A,
      flowRunId: RUN_ID,
      vertexId: 'run',
      destinationKind: DestinationKindENUM.S3,
      destination: { bucket: 'b', key: 'step-traces/x/steps.jsonl', region: 'us-east-1' },
      filename: 'steps.jsonl',
      mimeType: 'application/x-ndjson',
      sizeBytes: 42,
      checksum: 'deadbeef',
      metadataJson: { kind: 'step-trace', schemaVersion: 1 },
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    };

    const queryStatements = (): string[] => txManager.query.mock.calls.map((c) => String(c[0]));

    it('takes the advisory lock inside a transaction, before the existence check', async () => {
      const created = makeArtifact({ runArtifactId: 'trace-1', vertexId: 'run' });
      txSave.mockResolvedValue(created);

      await service.createInternal(STEP_TRACE_INPUT);

      expect(txSave).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: STEP_TRACE_INPUT.expiresAt }));
      expect(writeRepo.manager.transaction).toHaveBeenCalledTimes(1);
      const stmts = queryStatements();
      // Timeouts first (they bound the lock wait), then the lock.
      expect(stmts[0]).toContain('set_config');
      expect(stmts[0]).toContain('lock_timeout');
      expect(stmts[0]).toContain('statement_timeout');
      expect(stmts[1]).toContain('pg_advisory_xact_lock');
      // The existence check runs after the lock, never before it.
      expect(txManager.createQueryBuilder).toHaveBeenCalled();
      expect(txManager.query.mock.invocationCallOrder[1]).toBeLessThan(txManager.createQueryBuilder.mock.invocationCallOrder[0]);
    });

    it('keys the lock on (organizationId, flowRunId) with no NUL byte (SVC-BUG-NUL)', async () => {
      txSave.mockResolvedValue(makeArtifact({ vertexId: 'run' }));

      await service.createInternal(STEP_TRACE_INPUT);

      const lockCall = txManager.query.mock.calls.find((c) => c[0].includes('pg_advisory_xact_lock'));
      const key = String((lockCall?.[1] ?? [])[0]);
      expect(key).toContain(ORG_A);
      expect(key).toContain(RUN_ID);
      // Postgres rejects 0x00 in text params — a literal NUL separator would
      // make every call throw.
      expect(key).not.toContain('\u0000');
      expect(key).toContain('\u001F');
      // Distinct runs must not alias each other.
      expect(key).not.toBe(internalArtifactLockKey(ORG_A, ARTIFACT_ID));
    });

    it('re-checks existence on the WRITER inside the lock, not the read replica', async () => {
      txSave.mockResolvedValue(makeArtifact({ vertexId: 'run' }));

      await service.createInternal(STEP_TRACE_INPUT);

      // The caller's own guard (findStepTraceKey) reads the replica; that lag
      // window is exactly what this re-check closes, so it must not use it.
      expect(readRepo.findOne).not.toHaveBeenCalled();
      expect(txManager.createQueryBuilder).toHaveBeenCalledWith(RunArtifact, 'a');
    });

    it('returns the winner row without inserting or emitting when a concurrent flush already wrote it', async () => {
      const winner = makeArtifact({ runArtifactId: 'trace-winner', vertexId: 'run' });
      txGetOne.mockResolvedValue(winner);

      const out = await service.createInternal(STEP_TRACE_INPUT);

      expect(out).toBe(winner);
      expect(txSave).not.toHaveBeenCalled();
      // Emit-on-MUTATION: the loser mutated nothing.
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('inserts and emits artifact.created when no row exists yet', async () => {
      const created = makeArtifact({ runArtifactId: 'trace-new', vertexId: 'run' });
      txSave.mockResolvedValue(created);

      const out = await service.createInternal(STEP_TRACE_INPUT);

      expect(out).toBe(created);
      expect(txSave).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('artifact.created', expect.objectContaining({ runArtifactId: 'trace-new', organizationId: ORG_A }));
    });

    /** Every WHERE/AND-WHERE fragment the in-lock existence check built. */
    const predicatesOf = (qb: QueryBuilderMock): string[] => [...qb.where.mock.calls, ...qb.andWhere.mock.calls].map((c) => c[0]);

    it('matches a step-trace sentinel by the SAME predicate findStepTraceKey uses (not the batch dedup key)', async () => {
      txSave.mockResolvedValue(makeArtifact({ vertexId: 'run' }));
      const qb = makeQueryBuilderMock(txGetOne);
      txManager.createQueryBuilder.mockReturnValue(qb);

      await service.createInternal(STEP_TRACE_INPUT);

      const predicates = predicatesOf(qb);
      expect(predicates.some((p) => p.includes('organizationId'))).toBe(true);
      expect(predicates.some((p) => p.includes('flowRunId'))).toBe(true);
      expect(predicates.some((p) => p.includes(`metadataJson"->>'kind'`))).toBe(true);
      // Two racing flushes capture different content, so checksum/filename
      // cannot be the arbiter for a step trace.
      expect(predicates.some((p) => p.includes('checksum'))).toBe(false);
    });

    it('negative control: a NON-sentinel internal row falls back to the (vertexId, checksum, filename) dedup key', async () => {
      txSave.mockResolvedValue(makeArtifact());
      const qb = makeQueryBuilderMock(txGetOne);
      txManager.createQueryBuilder.mockReturnValue(qb);

      await service.createInternal({ ...STEP_TRACE_INPUT, vertexId: 'vertex-7', metadataJson: { kind: 'export' } });

      const predicates = predicatesOf(qb);
      expect(predicates.some((p) => p.includes('checksum'))).toBe(true);
      expect(predicates.some((p) => p.includes('filename'))).toBe(true);
      expect(predicates.some((p) => p.includes(`metadataJson"->>'kind'`))).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // sweepExpired
  //
  // F1: `run_artifacts` is in TENANT_SCOPED_TABLES and the sweep is cross-org by
  // design, so every candidate query MUST carry the `@cross-org:` marker or the
  // MissingOrgFilter guard throws on the first SELECT in every non-production
  // environment — which the scheduler catches and logs, silently turning the
  // whole sweep into a no-op. The per-row DELETEs must carry organizationId.
  // -------------------------------------------------------------------------
  describe('sweepExpired', () => {
    /** Recorded shape of one fetchSweepPage() query-builder invocation. */
    interface SweepQuery {
      comment?: string;
      predicates: string[];
      params: Record<string, unknown>;
      orderBy: string[];
      limit?: number;
    }
    let sweepQueries: SweepQuery[];

    /**
     * Pages returned in order, keyed by destination kind — the service walks S3
     * first, then SFTP, then LOCAL_FS.
     */
    let pagesByKind: Map<DestinationKindENUM, RunArtifact[][]>;

    /**
     * Stand-in for the read-replica query builder used by fetchSweepPage.
     * Records the built query, then serves the next queued page for whichever
     * destinationKind the query bound — so the specs can drive multi-page walks
     * without caring about call ordering across phases.
     */
    interface SweepQbMock {
      comment: (c: string) => SweepQbMock;
      addSelect: (expr: string, alias: string) => SweepQbMock;
      where: (sql: string, params?: Record<string, unknown>) => SweepQbMock;
      andWhere: (sql: string, params?: Record<string, unknown>) => SweepQbMock;
      orderBy: (col: string, dir: string) => SweepQbMock;
      addOrderBy: (col: string, dir: string) => SweepQbMock;
      limit: (n: number) => SweepQbMock;
      select: () => SweepQbMock;
      groupBy: () => SweepQbMock;
      getRawMany: () => Promise<Array<{ organizationId: string }>>;
      getRawAndEntities: () => Promise<{ entities: RunArtifact[]; raw: Array<Record<string, string>> }>;
    }

    function installSweepQueryBuilder(): void {
      sweepQueries = [];
      readRepo.createQueryBuilder = jest.fn(() => {
        const q: SweepQuery = { predicates: [], params: {}, orderBy: [] };
        sweepQueries.push(q);
        const qb: SweepQbMock = {
          comment: jest.fn((c: string) => {
            q.comment = c;
            return qb;
          }),
          addSelect: jest.fn(() => qb),
          where: jest.fn((sql: string, params?: Record<string, unknown>) => {
            q.predicates.push(sql);
            Object.assign(q.params, params ?? {});
            return qb;
          }),
          andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => {
            q.predicates.push(sql);
            Object.assign(q.params, params ?? {});
            return qb;
          }),
          orderBy: jest.fn((c: string) => {
            q.orderBy.push(c);
            return qb;
          }),
          addOrderBy: jest.fn((c: string) => {
            q.orderBy.push(c);
            return qb;
          }),
          limit: jest.fn((n: number) => {
            q.limit = n;
            return qb;
          }),
          select: jest.fn(() => qb),
          groupBy: jest.fn(() => qb),
          getRawMany: jest.fn(() => {
            const rows = (pagesByKind.get(q.params.kind as DestinationKindENUM) ?? []).flat();
            return Promise.resolve([...new Set(rows.map((row) => row.organizationId))].map((organizationId) => ({ organizationId })));
          }),
          getRawAndEntities: jest.fn(() => {
            const kind = q.params.kind as DestinationKindENUM;
            const pages = pagesByKind.get(kind) ?? [];
            // A page is of one organization, or it is for all.
            const next = pages.findIndex((page) => q.params.organizationId === undefined || page[0]?.organizationId === q.params.organizationId);
            const entities = next < 0 ? [] : pages.splice(next, 1)[0];
            // Mirror the DB: the raw alias carries microsecond precision that
            // the entity's JS Date cannot represent.
            const raw = entities.map((e) => ({ sweep_cursor_created_at: `${e.createdAt.toISOString().replace('Z', '')}123+00` }));
            return Promise.resolve({ entities, raw });
          }),
        };
        return qb;
      });
    }

    /** Queue `pages` as the successive result sets for one destination kind. */
    function queuePages(kind: DestinationKindENUM, pages: RunArtifact[][]): void {
      pagesByKind.set(kind, pages);
    }

    const s3Queries = (): SweepQuery[] => sweepQueries.filter((q) => q.params.kind === DestinationKindENUM.S3 && q.params.organizationId !== undefined);

    beforeEach(() => {
      pagesByKind = new Map();
      installSweepQueryBuilder();
    });

    // -----------------------------------------------------------------------
    // F1 — the sweep must survive the MissingOrgFilter guard.
    // -----------------------------------------------------------------------

    it('marks EVERY query across organizations @cross-org so the org-filter guard does not kill the sweep (F1)', async () => {
      await service.sweepExpired();

      // One query per phase: the organizations with S3 rows, SFTP, LOCAL_FS.
      expect(sweepQueries).toHaveLength(3);
      for (const q of sweepQueries) {
        expect(q.comment).toBeDefined();
        // Bind to the guard's own marker contract, not a copy of the string.
        expect(CROSS_ORG_MARKER_RX.test(q.comment as string)).toBe(true);
      }
      expect(SWEEP_CROSS_ORG_COMMENT).toMatch(CROSS_ORG_MARKER_RX);
    });

    it('scopes every per-row DELETE by organizationId so it satisfies the guard too (F1)', async () => {
      const s3Artifact = makeArtifact({ organizationId: ORG_B, expiresAt: new Date(Date.now() - 1000) });
      queuePages(DestinationKindENUM.S3, [[s3Artifact]]);
      signedUrlService.deleteObject.mockResolvedValue('deleted');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.sweepExpired();

      const criteria = writeRepo.delete.mock.calls[0][0];
      expect(criteria).toEqual({ runArtifactId: ARTIFACT_ID, organizationId: ORG_B });
      // The org comes from the swept ROW, not from any ambient context — the
      // sweep spans orgs.
      expect(ORG_PREDICATE_RX.test(`WHERE "organizationId" = $1`)).toBe(true);
    });

    it('sweeps rows belonging to DIFFERENT orgs in one pass (cross-org is the point)', async () => {
      const a = makeArtifact({ runArtifactId: 'a', organizationId: ORG_A, expiresAt: new Date(Date.now() - 1000) });
      const b = makeArtifact({ runArtifactId: 'b', organizationId: ORG_B, expiresAt: new Date(Date.now() - 1000) });
      queuePages(DestinationKindENUM.S3, [[a], [b]]);
      signedUrlService.deleteObject.mockResolvedValue('deleted');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(result.deletedCount).toBe(2);
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: 'a', organizationId: ORG_A });
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: 'b', organizationId: ORG_B });
    });

    // -----------------------------------------------------------------------
    // Behaviour preserved from before the query-builder conversion.
    // -----------------------------------------------------------------------

    it('deletes expired S3 rows after S3 object deletion', async () => {
      const s3Artifact = makeArtifact({ expiresAt: new Date(Date.now() - 1000) });
      queuePages(DestinationKindENUM.S3, [[s3Artifact]]);
      signedUrlService.deleteObject.mockResolvedValue('deleted');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      // SVC-PERF-004: sweepExpired threads a shared per-sweep creds cache into deleteObject().
      expect(signedUrlService.deleteObject).toHaveBeenCalledWith(ORG_A, s3Artifact, expect.any(Map));
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(events.emit).toHaveBeenCalledWith('artifact.expired', expect.any(Object));
      expect(result.deletedCount).toBe(1);
    });

    it('asks an endpoint that does not answer twice per sweep and org, and keeps its rows', async () => {
      const row = (id: string, organizationId: string, endpoint?: string) => makeArtifact({ runArtifactId: id, organizationId, expiresAt: new Date(Date.now() - 1000), destinationRef: { bucket: 'b', bucketKey: id, region: 'us-east-1', endpoint } });
      const dead = 'https://dead.example.com';
      queuePages(DestinationKindENUM.S3, [[row('a1', ORG_A, dead), row('a2', ORG_A, dead), row('a3', ORG_A, dead), row('a4', ORG_A, 'https://live.example.com'), row('a5', ORG_A)], [row('b1', ORG_B, dead)]]);
      signedUrlService.deleteObject.mockImplementation((_org: string, r: RunArtifact) => ((r.destinationRef as { endpoint?: string }).endpoint === dead ? Promise.reject(new S3DeleteTimeoutError(20_000)) : Promise.resolve('deleted')));
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.sweepExpired();

      expect((signedUrlService.deleteObject.mock.calls as Array<[string, RunArtifact]>).map(([, r]) => r.runArtifactId)).toEqual(['a1', 'a2', 'a4', 'a5', 'b1']);
      expect(writeRepo.delete.mock.calls.map(([c]) => (c as { runArtifactId: string }).runArtifactId)).toEqual(['a4', 'a5']);
      expect(events.emit).toHaveBeenCalledWith('artifact.sweep_failed', expect.objectContaining({ runArtifactId: 'a3', reason: 'delete_error' }));
    });

    it('lets the organizations take turns, so that a slow one costs the others one turn (svc-936-03)', async () => {
      const slow = makeFullFailingS3Batch(0).slice(0, 5);
      const quick = [0, 1].map((i) => makeArtifact({ runArtifactId: `quick${i}`, organizationId: ORG_B, expiresAt: new Date(Date.now() - 1000) }));
      queuePages(DestinationKindENUM.S3, [slow, quick, ...[1, 2, 3, 4].map((n) => slow.slice(n))]);
      const clock = jest.spyOn(Date, 'now');
      let now = 0;
      clock.mockImplementation(() => now);
      signedUrlService.deleteObject.mockImplementation((org: string) => {
        now += org === ORG_A ? 90_000 : 10;
        return Promise.resolve('deleted');
      });
      writeRepo.delete.mockResolvedValue({ affected: 1 });
      try {
        await expect(service.sweepExpired()).resolves.toEqual({ deletedCount: 7, s3SweepAborted: false });
      } finally {
        clock.mockRestore();
      }
      const ids = writeRepo.delete.mock.calls.map(([c]) => (c as { runArtifactId: string }).runArtifactId);
      expect(ids).toEqual([slow[0], ...quick, ...slow.slice(1)].map((r) => r.runArtifactId));
    });

    it.each(['creds_failed', 'connector_gone', 'incomplete_ref'])('leaves S3 row in place on %s, emits sweep_failed', async (outcome) => {
      const s3Artifact = makeArtifact({ expiresAt: new Date(Date.now() - 1000) });
      queuePages(DestinationKindENUM.S3, [[s3Artifact]]);
      signedUrlService.deleteObject.mockResolvedValue(outcome);

      const result = await service.sweepExpired();

      expect(writeRepo.delete).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith(
        'artifact.sweep_failed',
        expect.objectContaining({
          runArtifactId: ARTIFACT_ID,
          reason: outcome,
        }),
      );
      expect(result.deletedCount).toBe(0);
    });

    it('deletes SFTP rows older than retention window (row only, no destination call)', async () => {
      const old = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000);
      const sftpArtifact = makeArtifact({ destinationKind: DestinationKindENUM.SFTP, createdAt: old, expiresAt: null });
      queuePages(DestinationKindENUM.SFTP, [[sftpArtifact]]);
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(signedUrlService.deleteObject).not.toHaveBeenCalled();
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(result.deletedCount).toBe(1);
    });

    it('bounds the S3 phase by expiresAt < now and the passive phase by createdAt < cutoff', async () => {
      queuePages(DestinationKindENUM.S3, [[makeArtifact({ expiresAt: new Date(Date.now() - 1000) })]]);
      await service.sweepExpired();

      const s3 = s3Queries()[0];
      expect(s3.predicates.some((p) => p.includes('"expiresAt" <'))).toBe(true);
      expect(s3.params.expiredBefore).toBeInstanceOf(Date);
      expect(s3.limit).toBe(500);

      const sftp = sweepQueries.find((q) => q.params.kind === DestinationKindENUM.SFTP) as SweepQuery;
      expect(sftp.predicates.some((p) => p.includes('"createdAt" <'))).toBe(true);
      expect(sftp.params.passiveCutoff).toBeInstanceOf(Date);
    });

    // -----------------------------------------------------------------------
    // runart-2 — passive-metadata retention must FAIL CLOSED on malformed
    // config. This value feeds a DESTRUCTIVE delete; a silent 365-day default on
    // a typo (e.g. "30 days" → NaN) keeps passive metadata far longer than
    // intended — a retention/compliance miss. Reuses the file's fail-closed
    // requirePosIntEnv posture (same as the lock/statement timeouts).
    // -----------------------------------------------------------------------
    describe('passive retention config (runart-2 — fail-closed)', () => {
      const ENV_KEY = 'ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS';
      let original: string | undefined;
      beforeEach(() => {
        original = process.env[ENV_KEY];
      });
      afterEach(() => {
        if (original === undefined) delete process.env[ENV_KEY];
        else process.env[ENV_KEY] = original;
      });

      it('THROWS instead of silently defaulting to 365 when the retention value is malformed', async () => {
        process.env[ENV_KEY] = '30 days';
        await expect(service.sweepExpired()).rejects.toThrow(/ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS/);
      });

      it('THROWS on a non-positive retention value', async () => {
        process.env[ENV_KEY] = '0';
        await expect(service.sweepExpired()).rejects.toThrow(/ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS/);
      });

      it('uses a valid configured retention value for the passive cutoff', async () => {
        process.env[ENV_KEY] = '30';
        const lower = Date.now() - 30 * 24 * 60 * 60 * 1000;
        await service.sweepExpired();
        const upper = Date.now() - 30 * 24 * 60 * 60 * 1000;
        const sftp = sweepQueries.find((q) => q.params.kind === DestinationKindENUM.SFTP) as SweepQuery;
        const cutoff = (sftp.params.passiveCutoff as Date).getTime();
        expect(cutoff).toBeGreaterThanOrEqual(lower - 1000);
        expect(cutoff).toBeLessThanOrEqual(upper + 1000);
      });

      it('falls back to the 365-day default when the retention value is unset', async () => {
        delete process.env[ENV_KEY];
        const expected = Date.now() - 365 * 24 * 60 * 60 * 1000;
        await service.sweepExpired();
        const sftp = sweepQueries.find((q) => q.params.kind === DestinationKindENUM.SFTP) as SweepQuery;
        const cutoff = (sftp.params.passiveCutoff as Date).getTime();
        expect(Math.abs(cutoff - expected)).toBeLessThan(5000);
      });
    });

    // -----------------------------------------------------------------------
    // SVC-PERF-001 — livelock fix: a full page of persistently-failing S3
    // rows must not re-query the identical page forever.
    // -----------------------------------------------------------------------

    /**
     * A full S3_BATCH-sized page where every row will fail creds resolution.
     * Every row in a batch shares one createdAt MILLISECOND — that is the real
     * shape (a single createBatch() insert) and the case F6's tie-break has to
     * survive.
     */
    function makeFullFailingS3Batch(batchIndex: number): RunArtifact[] {
      const sharedCreatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, batchIndex));
      return Array.from({ length: 500 }, (_, i) =>
        makeArtifact({
          runArtifactId: `batch-${batchIndex}-row-${i}`,
          createdAt: sharedCreatedAt,
          expiresAt: new Date(Date.now() - 1000),
        }),
      );
    }

    it('walks every page however many rows fail, asks the broken destination once and never gives up on the others (svc-902-01)', async () => {
      const ok = makeArtifact({ runArtifactId: 'ok-row', organizationId: ORG_B, expiresAt: new Date(Date.now() - 1000) });
      queuePages(DestinationKindENUM.S3, [makeFullFailingS3Batch(0), makeFullFailingS3Batch(1), makeFullFailingS3Batch(2), makeFullFailingS3Batch(3), [ok]]);
      signedUrlService.deleteObject.mockImplementation((_org: string, a: RunArtifact) => Promise.resolve(a.runArtifactId === 'ok-row' ? 'deleted' : 'creds_failed'));
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(s3Queries()).toHaveLength(6); // The first org has 4 full pages and so a fifth, empty one.
      expect(signedUrlService.deleteObject).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ deletedCount: 1, s3SweepAborted: false });
    });

    it('stops at its time limit, says so, and still sweeps the passive rows', async () => {
      queuePages(DestinationKindENUM.S3, [makeFullFailingS3Batch(0), makeFullFailingS3Batch(1)]);
      (service as unknown as { s3SweepTimeLimitMs: number }).s3SweepTimeLimitMs = 0;

      const result = await service.sweepExpired();

      expect(result.s3SweepAborted).toBe(true);
      expect(s3Queries()).toHaveLength(0);
      expect(signedUrlService.deleteObject).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith('artifact.sweep_aborted', { reason: 'time_limit', deletedCount: 0 });
      expect(sweepQueries.some((q) => q.params.kind === DestinationKindENUM.SFTP)).toBe(true);
    });

    it('advances the keyset cursor between S3 pages rather than re-issuing the identical query', async () => {
      queuePages(DestinationKindENUM.S3, [makeFullFailingS3Batch(0), makeFullFailingS3Batch(1), makeFullFailingS3Batch(2)]);
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      await service.sweepExpired();

      const queries = s3Queries();
      // First page: no cursor yet.
      expect(queries[0].predicates.some((p) => p.includes('cursorCreatedAt'))).toBe(false);
      // Every later page is bounded strictly past the previous page's last row.
      for (let i = 1; i < queries.length; i++) {
        expect(queries[i].predicates.some((p) => p.includes('cursorCreatedAt') && p.includes('cursorId'))).toBe(true);
        expect(queries[i].params.cursorId).toBe(`batch-${i - 1}-row-499`);
      }
    });

    // -----------------------------------------------------------------------
    // F6 — the (createdAt, runArtifactId) tie-break must be a REAL comparison.
    // -----------------------------------------------------------------------

    it('carries the cursor timestamp at full DB precision, not through a JS Date (F6)', async () => {
      queuePages(DestinationKindENUM.S3, [makeFullFailingS3Batch(0), makeFullFailingS3Batch(1)]);
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      await service.sweepExpired();

      const secondPage = s3Queries()[1];
      const cursorTs = secondPage.params.cursorCreatedAt;
      // A JS Date here would have silently truncated microseconds — the exact
      // bug. The value must be the DB's own rendering.
      expect(cursorTs).not.toBeInstanceOf(Date);
      expect(typeof cursorTs).toBe('string');
      expect(cursorTs as string).toMatch(/123\+00$/);
    });

    it('uses a SQL row comparison so same-millisecond rows are broken by runArtifactId (F6)', async () => {
      queuePages(DestinationKindENUM.S3, [makeFullFailingS3Batch(0), makeFullFailingS3Batch(1)]);
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      await service.sweepExpired();

      const cursorPredicate = s3Queries()[1].predicates.find((p) => p.includes('cursorCreatedAt')) as string;
      // Tuple comparison — NOT an OR of "later createdAt" / "same createdAt and
      // later id", which could not fire once the timestamp lost precision.
      expect(cursorPredicate.replace(/\s+/g, ' ')).toContain('(a."createdAt", a."runArtifactId") > (:cursorCreatedAt::timestamptz, :cursorId::uuid)');
      // And the ordering it depends on is the matching composite.
      expect(s3Queries()[1].orderBy).toEqual(['a."createdAt"', 'a."runArtifactId"']);
    });

    it('goes on after a page on which every row failed', async () => {
      const succeedingArtifact = makeArtifact({ runArtifactId: 'ok-row', expiresAt: new Date(Date.now() - 1000), destinationRef: { bucket: 'another', bucketKey: 'k', region: 'us-east-1' } });
      queuePages(DestinationKindENUM.S3, [
        makeFullFailingS3Batch(0), // page 1: all fail (full page)
        [succeedingArtifact], // page 2: one success, short page — loop exits naturally
      ]);
      // Every row fails except the lone second-page row.
      signedUrlService.deleteObject.mockImplementation((_orgId: string, artifact: RunArtifact) => Promise.resolve(artifact.runArtifactId === 'ok-row' ? 'deleted' : 'creds_failed'));
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(result.s3SweepAborted).toBe(false);
      expect(result.deletedCount).toBe(1);
      expect(events.emit).not.toHaveBeenCalledWith('artifact.sweep_aborted', expect.anything());
    });

    // -----------------------------------------------------------------------
    // F5 — the passive phase needs the same cursor. Its rows are always
    // deleted, but the fetch reads the REPLICA and the deletes go to the
    // WRITER: until replication catches up the identical query returns the
    // identical rows, so the old "re-fetch page 1 until it comes back short"
    // loop spun, re-emitting artifact.expired, until the 4h lock expired.
    // -----------------------------------------------------------------------

    it('advances a keyset cursor through the passive phase so replica lag cannot livelock it (F5)', async () => {
      const old = new Date(Date.UTC(2020, 0, 1));
      const fullPage = (batch: number): RunArtifact[] =>
        Array.from({ length: 500 }, (_, i) =>
          makeArtifact({
            runArtifactId: `sftp-${batch}-${i}`,
            destinationKind: DestinationKindENUM.SFTP,
            createdAt: old,
            expiresAt: null,
          }),
        );
      // Three FULL pages: a cursor-less loop would keep re-fetching page 1
      // forever because the writer's deletes are not visible on the replica.
      queuePages(DestinationKindENUM.SFTP, [fullPage(0), fullPage(1), []]);
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      const sftpQueries = sweepQueries.filter((q) => q.params.kind === DestinationKindENUM.SFTP);
      expect(sftpQueries).toHaveLength(3);
      expect(sftpQueries[0].predicates.some((p) => p.includes('cursorCreatedAt'))).toBe(false);
      expect(sftpQueries[1].params.cursorId).toBe('sftp-0-499');
      expect(sftpQueries[2].params.cursorId).toBe('sftp-1-499');
      expect(result.deletedCount).toBe(1000);
    });

    it('restarts the cursor for each passive destination kind (F5)', async () => {
      const old = new Date(Date.UTC(2020, 0, 1));
      queuePages(DestinationKindENUM.SFTP, [[makeArtifact({ runArtifactId: 'sftp-1', destinationKind: DestinationKindENUM.SFTP, createdAt: old, expiresAt: null })]]);
      queuePages(DestinationKindENUM.LOCAL_FS, [[makeArtifact({ runArtifactId: 'local-1', destinationKind: DestinationKindENUM.LOCAL_FS, createdAt: old, expiresAt: null })]]);
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.sweepExpired();

      // LOCAL_FS must not inherit SFTP's cursor — they are separate scans.
      const localQuery = sweepQueries.find((q) => q.params.kind === DestinationKindENUM.LOCAL_FS) as SweepQuery;
      expect(localQuery.predicates.some((p) => p.includes('cursorCreatedAt'))).toBe(false);
    });
  });
});
