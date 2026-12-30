import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { meterRefusalOf } from '../tokenSvcErrorClass.js';
import type { TokenSvcClientService } from './token-svc-client.service.js';
import { UsageMetersService } from './usageMeters.service.js';

const EVENT = { id: 'event', replayed: false };
const RUN = { orgId: 'org', flowRunId: 'run', durationMs: 600_001, occurredAt: '2026-12-30T10:00:00.000Z', dimensions: { flowId: 'flow' } };
const CALL = { orgId: 'org', connectorSlug: 'github', method: 'GET', endpoint: '/repos', statusCode: 200, occurredAt: '2026-12-30T10:00:00.000Z', flowRunId: 'run', vertexId: 'v', idempotencyKey: 'run:v:0' };
const ready = [
  { slug: 'flow-compute', aggregation: 'SUM', isActive: true },
  { slug: 'connector-calls', aggregation: 'COUNT', isActive: true },
];

function make(blockMs?: string) {
  const tokenSvc = { recordMeterEventAdmin: jest.fn().mockResolvedValue(EVENT), adminGet: jest.fn().mockResolvedValue({ items: ready }), adminPost: jest.fn().mockResolvedValue({}) };
  const meters = new UsageMetersService(tokenSvc as unknown as TokenSvcClientService, { get: () => blockMs } as unknown as ConfigService);
  return { meters, ...tokenSvc };
}

describe('UsageMetersService', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [0, 1],
    [-5, 1],
    [1, 1],
    [300_000, 1],
    [300_001, 2],
    [900_000, 3],
  ])('%i ms are %i started blocks of five minutes', (ms, blocks) => {
    expect(make().meters.blocksOf(ms)).toBe(blocks);
  });

  it('takes the length of a block from the settings, and does not start with one that is no length', () => {
    expect(make('60000').meters.blocksOf(60_001)).toBe(2);
    for (const wrong of ['0', '999', '-1', 'abc']) expect(() => make(wrong)).toThrow(/FLOW_COMPUTE_BLOCK_MS/);
  });

  it('counts a run by its blocks, once per run', async () => {
    const { meters, recordMeterEventAdmin } = make();
    await expect(meters.recordFlowCompute(RUN)).resolves.toEqual({ blocks: 3, event: EVENT });
    expect(recordMeterEventAdmin).toHaveBeenCalledWith({ orgId: 'org', meterSlug: 'flow-compute', quantity: '3', occurredAt: RUN.occurredAt, billable: true, idempotencyKey: 'run', dimensions: { flowId: 'flow', flowRunId: 'run', durationMs: 600_001 } });
  });

  it('counts a connector call, which is not charged', async () => {
    const { meters, recordMeterEventAdmin } = make();
    await meters.recordConnectorCall(CALL);
    const { orgId, occurredAt, idempotencyKey, ...dimensions } = CALL;
    expect(recordMeterEventAdmin).toHaveBeenCalledWith({ orgId, meterSlug: 'connector-calls', quantity: '1', occurredAt, billable: false, waivedReason: 'NOT_CHARGED', idempotencyKey, dimensions });
  });

  it('creates what is missing after a 404 and sends the event once more', async () => {
    const { meters, recordMeterEventAdmin, adminGet, adminPost } = make();
    recordMeterEventAdmin.mockRejectedValueOnce(new NotFoundException());
    adminGet.mockResolvedValue({ items: [ready[1]] });
    await expect(meters.recordFlowCompute(RUN)).resolves.toMatchObject({ blocks: 3 });
    expect(adminPost.mock.calls).toEqual([['/v1/admin/meters', expect.objectContaining({ slug: 'flow-compute', aggregation: 'SUM' })]]);
  });

  it('a second 404 is an unknown organization, and it is not tried a third time', async () => {
    const { meters, recordMeterEventAdmin } = make();
    recordMeterEventAdmin.mockRejectedValue(new NotFoundException());
    const err: unknown = await meters.recordFlowCompute(RUN).catch((e: unknown) => e);
    expect(meterRefusalOf(err)).toBe('organization');
    expect(recordMeterEventAdmin).toHaveBeenCalledTimes(2);
  });

  // For example without the right to create meters: that is no answer about the run.
  it.each([new ForbiddenException(), new NotFoundException(), new BadRequestException()])('is no refusal of the event when the meters cannot be set up', async (cause) => {
    const { meters, recordMeterEventAdmin, adminGet } = make();
    recordMeterEventAdmin.mockRejectedValue(new NotFoundException());
    adminGet.mockRejectedValue(cause);
    const err: unknown = await meters.recordFlowCompute(RUN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(meterRefusalOf(err)).toBeNull();
  });

  it.each([
    [new BadRequestException('meter is inactive'), 'event'],
    [new HttpException({ code: 'METER_HARD_CAP_EXCEEDED' }, 429), 'event'],
    [new ForbiddenException(), 'organization'],
    [new HttpException({}, 429), null],
    [new ServiceUnavailableException(), null],
  ])('hands %s on at once', async (error, refusal) => {
    const { meters, recordMeterEventAdmin, adminGet } = make();
    recordMeterEventAdmin.mockRejectedValue(error);
    await expect(meters.recordConnectorCall(CALL)).rejects.toBe(error);
    expect(meterRefusalOf(error)).toBe(refusal);
    expect(adminGet).not.toHaveBeenCalled();
  });

  describe('ensure', () => {
    it('leaves meters alone that are there, and says when one is off', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { meters, adminGet, adminPost } = make();
      adminGet.mockResolvedValue({ items: [{ ...ready[0], isActive: false }, ready[1]] });
      await meters.ensure();
      expect(adminPost).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('flow-compute'));
    });

    it('is content when another server was faster, and rejects for any other reason', async () => {
      const { meters, adminGet, adminPost } = make();
      adminGet.mockResolvedValue({ items: [] });
      adminPost.mockRejectedValue(new ConflictException());
      await expect(meters.ensure()).resolves.toBeUndefined();
      expect(adminPost).toHaveBeenCalledTimes(2);
      adminPost.mockRejectedValue(new ServiceUnavailableException());
      await expect(meters.ensure()).rejects.toThrow();
    });

    it('asks once for all that wait for it', async () => {
      const { meters, adminGet } = make();
      await Promise.all([meters.ensure(), meters.ensure()]);
      expect(adminGet).toHaveBeenCalledTimes(1);
    });
  });
});
