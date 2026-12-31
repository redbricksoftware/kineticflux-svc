/**
 * Controller-level unit test for VertexPayloadsInternalController.
 *
 * FlowRunVertexResultService is fully mocked. Verifies:
 *   - POST :flowRunId/vertex-payloads calls upsertPayload with correct args.
 *   - Returns void (204) on success.
 *   - Propagates NotFoundException when service throws (flow run not found).
 */

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException, ValidationPipe, type ArgumentMetadata } from '@nestjs/common';
import { AUDIT_MAX_BYTES, CreateVertexPayloadDTO, LOOP_ITERATION_PATH_MAX_LENGTH } from '@kineticflux/shared-dto';
import { KNOWN_CALLER_BODY_LIMIT } from '../../requestBodies/bodyRoutes.js';
import { VertexPayloadsInternalController } from './vertexPayloads-internal.controller.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

describe('VertexPayloadsInternalController', () => {
  let controller: VertexPayloadsInternalController;
  let svc: { upsertPayload: jest.MockedFunction<FlowRunVertexResultService['upsertPayload']> };

  const FLOW_RUN_ID = 'a1b2c3d4-0000-0000-0000-000000000001';
  const ORG_ID = 'org-0000-0000-0000-000000000001';

  beforeEach(async () => {
    svc = {
      upsertPayload: jest.fn(),
    };

    const mod: TestingModule = await Test.createTestingModule({
      controllers: [VertexPayloadsInternalController],
      providers: [
        { provide: FlowRunVertexResultService, useValue: svc },
        // InternalRunnerGuard requires Redis for nonce replay protection.
        // Unit tests stub it out — replay protection is tested in the guard's own spec.
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
      ],
    }).compile();

    controller = mod.get(VertexPayloadsInternalController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // 1. Calls upsertPayload with correct flowRunId and DTO fields
  // ---------------------------------------------------------------------------
  it('calls upsertPayload with flowRunId and full DTO', async () => {
    svc.upsertPayload.mockResolvedValue({ organizationId: ORG_ID });

    const dto: CreateVertexPayloadDTO = {
      vertexId: 'slack-post-1',
      iterationIndex: 0,
      inputPayload: { channel: '#general', text: 'hello' },
      outputPayload: { messageId: 'msg-123' },
    };

    await controller.create(FLOW_RUN_ID, dto);

    expect(svc.upsertPayload).toHaveBeenCalledTimes(1);
    expect(svc.upsertPayload).toHaveBeenCalledWith(FLOW_RUN_ID, dto);
  });

  // ---------------------------------------------------------------------------
  // 2. Returns void (undefined) on success — HTTP layer maps this to 204
  // ---------------------------------------------------------------------------
  it('returns void on success', async () => {
    svc.upsertPayload.mockResolvedValue({ organizationId: ORG_ID });

    const result = await controller.create(FLOW_RUN_ID, {
      vertexId: 'http-request-1',
      iterationIndex: 0,
    });

    expect(result).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 3. Optional payload fields — null inputs/outputs still pass through
  // ---------------------------------------------------------------------------
  it('passes null inputPayload and outputPayload to service', async () => {
    svc.upsertPayload.mockResolvedValue({ organizationId: ORG_ID });

    const dto: CreateVertexPayloadDTO = {
      vertexId: 'transform-1',
      iterationIndex: 2,
      inputPayload: null,
      outputPayload: null,
    };

    await controller.create(FLOW_RUN_ID, dto);

    expect(svc.upsertPayload).toHaveBeenCalledWith(FLOW_RUN_ID, dto);
  });

  // ---------------------------------------------------------------------------
  // 3b. VERTEXFIX: non-loop vertices send iterationIndex: null — it must pass
  //     through to the service unchanged (the NULL-keyed row is the whole fix).
  // ---------------------------------------------------------------------------
  it('passes iterationIndex: null (non-loop vertex) through to the service', async () => {
    svc.upsertPayload.mockResolvedValue({ organizationId: ORG_ID });

    const dto: CreateVertexPayloadDTO = {
      vertexId: 'http-request-1',
      iterationIndex: null,
      outputPayload: { status: 200 },
    };

    await controller.create(FLOW_RUN_ID, dto);

    expect(svc.upsertPayload).toHaveBeenCalledWith(FLOW_RUN_ID, dto);
    expect(svc.upsertPayload.mock.calls[0][1].iterationIndex).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 4. Propagates NotFoundException from service (flow run not found → 404)
  // ---------------------------------------------------------------------------
  it('propagates NotFoundException when service cannot find the flow run', async () => {
    svc.upsertPayload.mockRejectedValue(new NotFoundException('flow run not found'));

    await expect(controller.create('non-existent-run-id', { vertexId: 'v1', iterationIndex: 0 })).rejects.toMatchObject({ status: 404, message: 'flow run not found' });
  });
});

// ---------------------------------------------------------------------------
// VERTEXFIX: prove the null-acceptance contract THROUGH the validation layer,
// not just the controller method. controller.create() above bypasses the pipe,
// so it can't show that class-validator lets `iterationIndex: null` through and
// rejects a missing/undefined value. Drive the real ValidationPipe with the
// SAME options main.ts installs globally (whitelist / forbidNonWhitelisted /
// transform) against the actual CreateVertexPayloadDTO metatype. This is the
// gate the runner's null-sending payload actually crosses.
// ---------------------------------------------------------------------------
describe('CreateVertexPayloadDTO validation (real ValidationPipe, main.ts options)', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const meta: ArgumentMetadata = { type: 'body', metatype: CreateVertexPayloadDTO };

  it('accepts iterationIndex: null (non-loop vertex) and yields a DTO instance with null preserved', async () => {
    const out = (await pipe.transform({ vertexId: 'http-request-1', iterationIndex: null, outputPayload: { status: 200 } }, meta)) as CreateVertexPayloadDTO;
    expect(out).toBeInstanceOf(CreateVertexPayloadDTO);
    expect(out.iterationIndex).toBeNull();
  });

  it('accepts all that the runner sends after shortening, which the body limit lets through as well', async () => {
    const envelope = JSON.stringify({ vertexId: 'v1', iterationIndex: null, inputPayload: { text: '' } }).length;
    const body = { vertexId: 'v1', iterationIndex: null, inputPayload: { text: 'x'.repeat(AUDIT_MAX_BYTES - envelope) } };
    await expect(pipe.transform(body, meta)).resolves.toBeInstanceOf(CreateVertexPayloadDTO);
    expect(JSON.stringify(body)).toHaveLength(AUDIT_MAX_BYTES);
    expect(AUDIT_MAX_BYTES).toBeLessThan(KNOWN_CALLER_BODY_LIMIT);
  });

  it('accepts a numeric iterationIndex (loop iteration)', async () => {
    const out = (await pipe.transform({ vertexId: 'v1', iterationIndex: 2 }, meta)) as CreateVertexPayloadDTO;
    expect(out.iterationIndex).toBe(2);
  });

  it('rejects a MISSING iterationIndex ({}) — the field is required (ValidateIf runs IsInt on undefined)', async () => {
    await expect(pipe.transform({ vertexId: 'v1' }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an explicit iterationIndex: undefined', async () => {
    await expect(pipe.transform({ vertexId: 'v1', iterationIndex: undefined }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a negative iterationIndex (@Min(0))', async () => {
    await expect(pipe.transform({ vertexId: 'v1', iterationIndex: -1 }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });

  // R2 — the upsert-key discriminator crosses this same gate. The runner's
  // engine builds the body; if the pipe stripped or rejected the field, the
  // nested-loop rows would silently collapse again with no error anywhere.
  it('accepts a nested loopIterationPath and preserves it on the DTO instance', async () => {
    const out = (await pipe.transform({ vertexId: 'v1', iterationIndex: 7, loopIterationPath: '2.0.7' }, meta)) as CreateVertexPayloadDTO;
    expect(out.loopIterationPath).toBe('2.0.7');
    expect(out.iterationIndex).toBe(7);
  });

  it('accepts a loopIterationPath that names the loop (runner-200-01)', async () => {
    const out = (await pipe.transform({ vertexId: 'v1', iterationIndex: 0, loopIterationPath: 'L0123456789ab.2.0' }, meta)) as CreateVertexPayloadDTO;
    expect(out.loopIterationPath).toBe('L0123456789ab.2.0');
  });

  it('accepts an omitted loopIterationPath (runner predating the field)', async () => {
    const out = (await pipe.transform({ vertexId: 'v1', iterationIndex: 1 }, meta)) as CreateVertexPayloadDTO;
    expect(out.loopIterationPath).toBeUndefined();
  });

  it('accepts loopIterationPath: null (non-loop vertex — what the engine sends outside a loop)', async () => {
    const out = (await pipe.transform({ vertexId: 'v1', iterationIndex: null, loopIterationPath: null }, meta)) as CreateVertexPayloadDTO;
    expect(out.loopIterationPath).toBeNull();
  });

  it.each(['1.', '.1', 'a', '1..2', '-1', '1 2'])('rejects malformed loopIterationPath %p', async (path) => {
    await expect(pipe.transform({ vertexId: 'v1', iterationIndex: 1, loopIterationPath: path }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });

  it(`rejects a loopIterationPath longer than ${LOOP_ITERATION_PATH_MAX_LENGTH} chars (@MaxLength)`, async () => {
    const tooLong = Array(200).fill('11').join('.');
    expect(tooLong.length).toBeGreaterThan(LOOP_ITERATION_PATH_MAX_LENGTH); // guard the fixture against a future cap bump
    await expect(pipe.transform({ vertexId: 'v1', iterationIndex: 1, loopIterationPath: tooLong }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });
});
