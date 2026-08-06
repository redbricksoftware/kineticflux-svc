import { BadGatewayException, BadRequestException, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import { type FindManyOptions, type Relation } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import type { User, Organization, FlowRun as FlowRunEntity } from '@kineticflux/shared-dto';
import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import { DestinationKindENUM } from '@kineticflux/shared-dto/enums/index';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SignedUrlService } from './signed-url.service.js';
import { internalArtifactLockKey, RunArtifactService } from './run-artifact.service.js';

// Typed mock bags so unbound-method does not fire and `.mock.calls` reads typed.
interface WriteRepoMock {
  save: jest.Mock<Promise<RunArtifact[]>, [RunArtifact[]]>;
  delete: jest.Mock;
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
      save: jest.fn() as WriteRepoMock['save'],
      delete: jest.fn(),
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

      expect(result).toBe(saved);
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
      // makes existsStepTrace() return true forever, so StepTraceFlushService
      // permanently skips writing the genuine trace for this run.
      const forged = makeDto({
        vertexId: 'run',
        metadata: { kind: 'step-trace' } as unknown as CreateRunArtifactDTO['metadata'],
      });

      await expect(service.createBatch(ORG_A, RUN_ID, [forged])).rejects.toBeInstanceOf(BadRequestException);
      expect(writeRepo.save).not.toHaveBeenCalled();
    });

    it("negative control: a vertexId that merely CONTAINS 'run' is still accepted (F4)", async () => {
      const saved = [makeArtifact({ vertexId: 'run-summary' })];
      writeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce(saved);
      writeRepo.save.mockResolvedValue(saved);

      await expect(service.createBatch(ORG_A, RUN_ID, [makeDto({ vertexId: 'run-summary' })])).resolves.toBe(saved);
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

    it("still removes the row on 'creds_failed' — deliberate carve-out, no retry can ever reach the object (F8)", async () => {
      readRepo.findOne.mockResolvedValue(makeArtifact({ destinationKind: DestinationKindENUM.S3 }));
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      await service.deleteOne(ORG_A, ARTIFACT_ID, 'user-1');

      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID, organizationId: ORG_A });
      expect(events.emit).toHaveBeenCalledWith('artifact.deleted', expect.any(Object));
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
    };

    const queryStatements = (): string[] => txManager.query.mock.calls.map((c) => String(c[0]));

    it('takes the advisory lock inside a transaction, before the existence check', async () => {
      const created = makeArtifact({ runArtifactId: 'trace-1', vertexId: 'run' });
      txSave.mockResolvedValue(created);

      await service.createInternal(STEP_TRACE_INPUT);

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

      // The caller's own guard (existsStepTrace) reads the replica; that lag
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

    it('matches a step-trace sentinel by the SAME predicate existsStepTrace uses (not the batch dedup key)', async () => {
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
  // -------------------------------------------------------------------------
  describe('sweepExpired', () => {
    it('deletes expired S3 rows after S3 object deletion', async () => {
      const s3Artifact = makeArtifact({ expiresAt: new Date(Date.now() - 1000) });
      readRepo.find
        .mockResolvedValueOnce([s3Artifact]) // S3 sweep
        .mockResolvedValueOnce([]) // SFTP sweep
        .mockResolvedValueOnce([]); // LOCAL_FS sweep

      signedUrlService.deleteObject.mockResolvedValue('deleted');
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      // SVC-PERF-004: sweepExpired threads a shared per-sweep creds cache into deleteObject().
      expect(signedUrlService.deleteObject).toHaveBeenCalledWith(ORG_A, s3Artifact, expect.any(Map));
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID });
      expect(events.emit).toHaveBeenCalledWith('artifact.expired', expect.any(Object));
      expect(result.deletedCount).toBe(1);
    });

    it('leaves S3 row in place when creds fail, emits sweep_failed', async () => {
      const s3Artifact = makeArtifact({ expiresAt: new Date(Date.now() - 1000) });
      readRepo.find.mockResolvedValueOnce([s3Artifact]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      const result = await service.sweepExpired();

      expect(writeRepo.delete).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith(
        'artifact.sweep_failed',
        expect.objectContaining({
          runArtifactId: ARTIFACT_ID,
          reason: 'creds_failed',
        }),
      );
      expect(result.deletedCount).toBe(0);
    });

    it('deletes SFTP rows older than retention window (row only, no destination call)', async () => {
      const old = new Date(Date.now() - 366 * 24 * 60 * 60 * 1000);
      const sftpArtifact = makeArtifact({ destinationKind: DestinationKindENUM.SFTP, createdAt: old, expiresAt: null });
      readRepo.find
        .mockResolvedValueOnce([]) // S3
        .mockResolvedValueOnce([sftpArtifact]) // SFTP
        .mockResolvedValueOnce([]); // LOCAL_FS

      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(signedUrlService.deleteObject).not.toHaveBeenCalled();
      expect(writeRepo.delete).toHaveBeenCalledWith({ runArtifactId: ARTIFACT_ID });
      expect(result.deletedCount).toBe(1);
    });

    it('uses LessThan predicate for S3 sweep', async () => {
      readRepo.find.mockResolvedValue([]);
      await service.sweepExpired();
      const s3Call = readRepo.find.mock.calls[0][0] as { where: { expiresAt: unknown } };
      // TypeORM's LessThan helper serializes with _type='lessThan' in the object
      const serialized = JSON.stringify(s3Call.where);
      expect(serialized).toContain('lessThan');
    });

    // -----------------------------------------------------------------------
    // SVC-PERF-001 — livelock fix: a full page of persistently-failing S3
    // rows must not re-query the identical page forever.
    // -----------------------------------------------------------------------

    /** A full S3_BATCH-sized page where every row will fail creds resolution. */
    function makeFullFailingS3Batch(batchIndex: number): RunArtifact[] {
      return Array.from({ length: 500 }, (_, i) =>
        makeArtifact({
          runArtifactId: `batch-${batchIndex}-row-${i}`,
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, batchIndex * 1000 + i)),
          expiresAt: new Date(Date.now() - 1000),
        }),
      );
    }

    function isS3Where(where: unknown): boolean {
      const w: unknown = Array.isArray(where) ? (where as unknown[])[0] : where;
      return (w as { destinationKind?: string } | undefined)?.destinationKind === DestinationKindENUM.S3;
    }

    it('aborts the S3 sweep after N consecutive fully-failed batches instead of looping forever', async () => {
      let s3CallCount = 0;
      readRepo.find.mockImplementation((opts?: FindManyOptions<RunArtifact>) => {
        if (isS3Where(opts?.where)) {
          // Every call returns a FULL (500-row) batch — if the service naively
          // re-queried the same page, this would never terminate.
          const page = makeFullFailingS3Batch(s3CallCount);
          s3CallCount++;
          return Promise.resolve(page);
        }
        return Promise.resolve([]); // SFTP / LOCAL_FS drain immediately
      });
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      const result = await service.sweepExpired();

      // Terminates (no livelock) — bounded number of S3 pages fetched.
      expect(s3CallCount).toBe(3); // MAX_CONSECUTIVE_ALL_FAIL_S3_BATCHES
      expect(result.deletedCount).toBe(0);
      expect(result.s3SweepAborted).toBe(true);
      expect(writeRepo.delete).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith(
        'artifact.sweep_aborted',
        expect.objectContaining({
          reason: 'consecutive_all_fail_batches',
          consecutiveFailedBatches: 3,
          deletedCount: 0,
        }),
      );
    });

    it('advances the keyset cursor between S3 pages rather than re-issuing the identical query', async () => {
      let s3CallCount = 0;
      const wheres: unknown[] = [];
      readRepo.find.mockImplementation((opts?: FindManyOptions<RunArtifact>) => {
        if (isS3Where(opts?.where)) {
          wheres.push(opts?.where);
          const page = makeFullFailingS3Batch(s3CallCount);
          s3CallCount++;
          return Promise.resolve(page);
        }
        return Promise.resolve([]);
      });
      signedUrlService.deleteObject.mockResolvedValue('creds_failed');

      await service.sweepExpired();

      // First page: no cursor yet — a plain (non-array) where.
      expect(Array.isArray(wheres[0])).toBe(false);
      // Every subsequent page carries a MoreThan-based cursor (OR'd array),
      // proving the query changed to exclude already-attempted rows instead of
      // repeating the exact same page.
      for (let i = 1; i < wheres.length; i++) {
        expect(Array.isArray(wheres[i])).toBe(true);
        expect(JSON.stringify(wheres[i])).toContain('moreThan');
      }
    });

    it('resets the consecutive-failure counter on a batch with at least one success, and does not abort', async () => {
      const failingBatch = makeFullFailingS3Batch(0);
      const succeedingArtifact = makeArtifact({ runArtifactId: 'ok-row', expiresAt: new Date(Date.now() - 1000) });
      readRepo.find
        .mockResolvedValueOnce(failingBatch) // S3 page 1: all fail (full page)
        .mockResolvedValueOnce([succeedingArtifact]) // S3 page 2: one success, short page — loop exits naturally
        .mockResolvedValueOnce([]) // SFTP
        .mockResolvedValueOnce([]); // LOCAL_FS
      // Every row fails except the lone second-page row.
      signedUrlService.deleteObject.mockImplementation((_orgId: string, artifact: RunArtifact) => Promise.resolve(artifact.runArtifactId === 'ok-row' ? 'deleted' : 'creds_failed'));
      writeRepo.delete.mockResolvedValue({ affected: 1 });

      const result = await service.sweepExpired();

      expect(result.s3SweepAborted).toBe(false);
      expect(result.deletedCount).toBe(1);
      expect(events.emit).not.toHaveBeenCalledWith('artifact.sweep_aborted', expect.anything());
    });
  });
});
