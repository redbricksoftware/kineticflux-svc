/**
 * Unit tests for OrgTokenSvcController.
 *
 * Strategy: mock TokenSvcClientService, OrgKeyResolverService, and
 * TokenSvcProvisioningService; bypass guards; call controller methods directly.
 * Permission-gating is verified via Reflect.getMetadata
 * (the same pattern used in eval-svc-proxy.controller.spec.ts), since
 * PermissionsRESTGuard is overridden to allow-all in the test module.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { validate } from 'class-validator';
import { Reflector } from '@nestjs/core';
import { EventEmitter, once } from 'node:events';
import { Readable } from 'node:stream';
import type { AxiosResponse } from 'axios';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { UsageBreakdownDimensionENUM } from '@kineticflux/shared-dto/enums/usageBreakdownDimension.enum';
import type { CreditVerdictDTO } from '@redbricksoftware/token-svc-sdk/types';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import type { CreditRateCardDTO } from '@kineticflux/shared-dto/credit/creditRateCard.dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { SubscriptionDTO } from '@kineticflux/shared-dto/billing/subscription.dto';
import type { InvoiceListDTO } from '@kineticflux/shared-dto/billing/invoiceSummary.dto';
import type { CheckoutSessionDTO } from '@kineticflux/shared-dto/billing/checkoutSession.dto';
import type { PortalSessionDTO } from '@kineticflux/shared-dto/billing/portalSession.dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CheckoutSessionRequestDto, OrgTokenSvcController, PortalSessionRequestDto } from './org-token-svc.controller.js';
import { TokenSvcClientService } from '../services/token-svc-client.service.js';
import { OrgKeyResolverService } from '../services/org-key-resolver.service.js';
import { TokenSvcProvisioningService } from '../services/token-svc-provisioning.service.js';
import { TopFlowsEnrichmentService } from '../services/topFlowsEnrichment.service.js';
import { CreditEstimateService } from '../services/credit-estimate.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

/** Minimal Express-Response-shaped EventEmitter for @Res() controller methods that
 * pipe a Readable directly (usageCsv). Real EventEmitter so pipe()'s internal
 * on/once/emit wiring — and our manual 'close' trigger — behave like the real thing. */
function mockRes() {
  const res = new EventEmitter() as EventEmitter & {
    headersSent: boolean;
    setHeader: jest.Mock;
    removeHeader: jest.Mock;
    status: jest.Mock;
    end: jest.Mock;
    destroy: jest.Mock;
    write: jest.Mock;
  };
  res.headersSent = false;
  res.setHeader = jest.fn();
  res.removeHeader = jest.fn();
  res.status = jest.fn().mockReturnValue(res);
  res.end = jest.fn();
  res.destroy = jest.fn();
  res.write = jest.fn().mockReturnValue(true);
  return res;
}

describe('OrgTokenSvcController', () => {
  let controller: OrgTokenSvcController;
  let clientMock: jest.Mocked<Pick<TokenSvcClientService, 'assertEnabled' | 'adminGet' | 'adminPost' | 'adminPut' | 'adminPatch' | 'adminStream'>>;
  let resolverMock: jest.Mocked<Pick<OrgKeyResolverService, 'verifyOrgKnown'>>;
  let provisioningMock: jest.Mocked<Pick<TokenSvcProvisioningService, 'provisionByOrgId'>>;
  const enrichmentMock = { enrich: jest.fn() };
  const creditEstimateMock = { estimate: jest.fn() };
  const eventsMock = { emit: jest.fn() };

  beforeEach(async () => {
    clientMock = {
      assertEnabled: jest.fn(),
      adminGet: jest.fn(),
      adminPost: jest.fn(),
      adminPut: jest.fn(),
      adminPatch: jest.fn(),
      adminStream: jest.fn(),
    };
    resolverMock = { verifyOrgKnown: jest.fn().mockResolvedValue(true) };
    provisioningMock = { provisionByOrgId: jest.fn() };
    enrichmentMock.enrich.mockReset();
    eventsMock.emit.mockReset();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgTokenSvcController],
      providers: [
        { provide: TokenSvcClientService, useValue: clientMock },
        { provide: OrgKeyResolverService, useValue: resolverMock },
        { provide: TokenSvcProvisioningService, useValue: provisioningMock },
        { provide: TopFlowsEnrichmentService, useValue: enrichmentMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
        { provide: CreditEstimateService, useValue: creditEstimateMock },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get(OrgTokenSvcController);
  });

  describe('assertOrgKnown', () => {
    it('throws ForbiddenException when org is not known and provision fails', async () => {
      resolverMock.verifyOrgKnown.mockResolvedValue(false);
      provisioningMock.provisionByOrgId.mockResolvedValue('org_not_found');

      await expect(controller.creditBalance(ORG)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ─── forecasting endpoints ──────────────────────────────────────────────────

  describe('GET usage/rollups', () => {
    it('forwards from/to as params to the correct upstream path', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01' });
      await controller.getRollups(ORG, '2026-05-01', '2026-06-01');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/rollups`, { from: '2026-05-01', to: '2026-06-01' });
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getRollups(ORG, '2026-05-01', '2026-06-01');
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException when from is not an ISO date — does not proxy', async () => {
      await expect(controller.getRollups(ORG, 'not-a-date', '2026-06-01')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is not an ISO date — does not proxy', async () => {
      await expect(controller.getRollups(ORG, '2026-05-01', 'bad')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });
  });

  describe('GET usage/breakdown', () => {
    it('accepts alias "flow" and maps it to FLOW_RUN_ID before proxying (BY_ALIAS live)', async () => {
      // BLOCKER fix: ParseEnumPipe removed so 'flow' is not rejected before the handler.
      // BY_ALIAS maps 'flow' → FLOW_RUN_ID, then post-alias enum validation accepts it.
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', by: 'flow_run_id' });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', 'flow');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, expect.objectContaining({ by: UsageBreakdownDimensionENUM.FLOW_RUN_ID }));
    });

    it('accepts a raw enum value without an alias', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, expect.objectContaining({ by: UsageBreakdownDimensionENUM.FLOW_RUN_ID }));
    });

    it('throws BadRequestException for a truly-invalid "by" value — does not proxy', async () => {
      await expect(controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', 'not_a_valid_dimension')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException for invalid ISO dates — does not proxy', async () => {
      await expect(controller.getBreakdown(ORG, 'bad-date', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    // SEC-B-01c (security review, Flux B Task 21): this org-facing proxy must
    // ALWAYS request KF-tier identity masking from token-svc — the org's own
    // TIER_MODEL_DISCLOSE-gated served-models endpoint is the only sanctioned
    // reveal path, even when the org has model disclosure turned on.
    it('always requests maskTierServed=true from token-svc, regardless of dimension', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.VENDOR);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/breakdown`, expect.objectContaining({ maskTierServed: true }));
    });
  });

  describe('GET usage/top-flows', () => {
    it('asks token-svc for the flows themselves, five by default (svc-111-06, svc-113-04)', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 5 });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 5 });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', undefined);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/top-flows`, { from: '2026-05-01', to: '2026-06-01', limit: 5 });
      expect(enrichmentMock.enrich).toHaveBeenCalledWith(ORG, expect.objectContaining({ limit: 5 }));
    });

    it('clamps user-supplied limit to [1, 50]', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 20 });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 50 });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', '999');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/usage/${ORG}/top-flows`, expect.objectContaining({ limit: 50 }));
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [] });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', undefined);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('throws BadRequestException for invalid from date — does not proxy', async () => {
      await expect(controller.getTopFlows(ORG, 'bad', '2026-06-01', undefined)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('hands token-svc’s credit fields to enrichment untouched', async () => {
      const upstreamItem = { flowId: 'flow-1', runCount: '1', totalCostCents: '0', llmCreditsMicro: '0', flowComputeCreditsMicro: '5000000', totalCreditsMicro: '5000000' };
      clientMock.adminGet.mockResolvedValueOnce({ items: [upstreamItem], from: '2026-05-01', to: '2026-06-01', limit: 5, sources: ['LLM', 'FLOW_COMPUTE'] });
      enrichmentMock.enrich.mockResolvedValueOnce({ items: [], from: '2026-05-01', to: '2026-06-01', limit: 5 });
      await controller.getTopFlows(ORG, '2026-05-01', '2026-06-01', undefined);
      expect(enrichmentMock.enrich).toHaveBeenCalledWith(ORG, expect.objectContaining({ items: [upstreamItem], sources: ['LLM', 'FLOW_COMPUTE'] }));
    });
  });

  /**
   * FLUX-UX-2: these two routes are pure passthroughs — svc must not reshape,
   * whitelist or drop token-svc's credit/source fields on their way to the
   * browser. Nest's global ClassSerializerInterceptor leaves plain objects
   * alone, so the risk is a hand-written mapper appearing here later; these
   * assert the full body survives byte-for-byte.
   */
  describe('credit-denominated aggregation passthrough (FLUX-UX-2)', () => {
    const creditedDay = {
      date: '2026-05-20',
      totalCostCents: '0',
      eventCount: '0',
      totalCreditsMicro: '2000000',
      llmCreditsMicro: '0',
      flowComputeCreditsMicro: '2000000',
      flowComputeEventCount: '1',
    };

    it('usage/rollups returns token-svc’s credit split and sources unchanged', async () => {
      const upstream = { items: [creditedDay], from: '2026-05-01', to: '2026-06-01', sources: ['LLM', 'FLOW_COMPUTE'] };
      clientMock.adminGet.mockResolvedValueOnce(upstream);
      const r = await controller.getRollups(ORG, '2026-05-01', '2026-06-01');
      expect(r).toEqual(upstream);
    });

    it('usage/breakdown returns token-svc’s per-item credit split and sources unchanged', async () => {
      const upstream = {
        items: [{ key: 'run1', label: null, totalCostCents: '0', eventCount: '0', totalCreditsMicro: '3000000', llmCreditsMicro: '0', flowComputeCreditsMicro: '3000000', flowComputeEventCount: '1' }],
        from: '2026-05-01',
        to: '2026-06-01',
        by: UsageBreakdownDimensionENUM.FLOW_RUN_ID,
        sources: ['LLM', 'FLOW_COMPUTE'],
      };
      clientMock.adminGet.mockResolvedValueOnce(upstream);
      const r = await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.FLOW_RUN_ID);
      expect(r).toEqual(upstream);
    });

    it('usage/breakdown preserves an LLM-only sources declaration on VENDOR — a caller must be able to tell it apart from a zero', async () => {
      const upstream = {
        items: [{ key: 'anthropic', label: null, totalCostCents: '300', eventCount: '2', totalCreditsMicro: '5000000', llmCreditsMicro: '5000000', flowComputeCreditsMicro: '0', flowComputeEventCount: '0' }],
        from: '2026-05-01',
        to: '2026-06-01',
        by: UsageBreakdownDimensionENUM.VENDOR,
        sources: ['LLM'],
      };
      clientMock.adminGet.mockResolvedValueOnce(upstream);
      const r = await controller.getBreakdown(ORG, '2026-05-01', '2026-06-01', UsageBreakdownDimensionENUM.VENDOR);
      expect(r.sources).toEqual(['LLM']);
      expect(r.items[0].flowComputeCreditsMicro).toBe('0');
    });
  });

  // ─── GET usage (SEV-L: ISO-date validation) ─────────────────────────────────

  describe('GET usage — ISO-date validation', () => {
    it('passes through when no date params are given', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(expect.stringContaining(`/usage`), expect.anything());
    });

    it('throws BadRequestException when from is not an ISO date — does not proxy', async () => {
      await expect(controller.usage(ORG, 'not-a-date')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is not an ISO date — does not proxy', async () => {
      await expect(controller.usage(ORG, undefined, 'bad-to')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    it('passes valid ISO dates through to adminGet', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG, '2026-01-01', '2026-06-01');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, expect.objectContaining({ from: '2026-01-01', to: '2026-06-01' }));
    });

    it('accepts a fully-qualified ISO-8601 datetime and forwards it unchanged (ADMIN-EMBED-1)', async () => {
      // The token-svc-ui OrgUsageHistory embed sends periodBounds .toISOString()
      // (month bounds). The downstream token-svc REQUIRES fully-qualified ISO-8601
      // (validateDateRange / new Date) to avoid UTC skew — so the proxy must accept
      // datetimes, not just YYYY-MM-DD. Previously this 400'd on every mount.
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG, '2026-06-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z');
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, expect.objectContaining({ from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' }));
    });

    it('still rejects a datetime missing its timezone designator — does not proxy', async () => {
      // No trailing Z/offset → not fully-qualified → rejected (matches the downstream's
      // "always pass Z or ±HH:MM" requirement; OrgUsageHistory always sends Z).
      await expect(controller.usage(ORG, '2026-06-01T00:00:00.000')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminGet).not.toHaveBeenCalled();
    });

    // SEC-B-04 (security review, Flux B Task 21): this org-facing proxy must
    // ALWAYS request KF-tier identity masking from token-svc — the raw usage
    // list's modelId otherwise lets any FLOW_READ org member reconstruct the
    // served provider/model via the public catalog (modelId → slug → provider).
    it('always requests maskTierServed=true from token-svc', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.usage(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage`, expect.objectContaining({ maskTierServed: true }));
    });
  });

  // ─── GET usage.csv (streaming export) ───────────────────────────────────────

  describe('GET usage.csv', () => {
    const FROM = '2026-06-01T00:00:00.000Z';
    const TO = '2026-07-01T00:00:00.000Z';

    it('throws BadRequestException when from is missing/malformed — does not call adminStream', async () => {
      const res = mockRes();
      await expect(controller.usageCsv(ORG, 'not-a-date', TO, res as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminStream).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when to is missing/malformed — does not call adminStream', async () => {
      const res = mockRes();
      await expect(controller.usageCsv(ORG, FROM, 'bad', res as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminStream).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when from >= to (inverted range) — does not call adminStream', async () => {
      const res = mockRes();
      await expect(controller.usageCsv(ORG, TO, FROM, res as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminStream).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when from === to (not strictly before) — does not call adminStream', async () => {
      const res = mockRes();
      await expect(controller.usageCsv(ORG, FROM, FROM, res as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminStream).not.toHaveBeenCalled();
    });

    it('calls assertOrgKnown before streaming', async () => {
      const csv = Readable.from(['id,cost\n']);
      clientMock.adminStream.mockResolvedValueOnce({ data: csv, headers: {} } as unknown as AxiosResponse<Readable>);
      const res = mockRes();
      await controller.usageCsv(ORG, FROM, TO, res as never);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('happy path: forwards from/to to adminStream, forwards upstream headers, and pipes the body', async () => {
      const body = 'id,occurred_at,name\nrow1,2026-06-15T00:00:00.000Z,Foo\n';
      const csv = Readable.from([body]);
      clientMock.adminStream.mockResolvedValueOnce({
        data: csv,
        headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="usage-x.csv"' },
      } as unknown as AxiosResponse<Readable>);
      const res = mockRes();

      await controller.usageCsv(ORG, FROM, TO, res as never);
      await once(csv, 'end');

      // SEC-B-01c: this org-facing proxy always requests maskTierServed=true.
      expect(clientMock.adminStream).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/usage.csv`, { from: FROM, to: TO, maskTierServed: true });
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="usage-x.csv"');
      const written = (res.write.mock.calls as [Buffer | string][]).map(([chunk]) => chunk.toString()).join('');
      expect(written).toBe(body);
    });

    it('falls back to a derived filename+content-type when upstream omits headers', async () => {
      const csv = Readable.from(['id,cost\n']);
      clientMock.adminStream.mockResolvedValueOnce({ data: csv, headers: {} } as unknown as AxiosResponse<Readable>);
      const res = mockRes();

      await controller.usageCsv(ORG, FROM, TO, res as never);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', `attachment; filename="usage-${ORG}-${FROM}-${TO}.csv"`);
    });

    it('on upstream stream error before headers are sent: retracts the CSV headers, 502s the response, and destroys the upstream stream', async () => {
      const csv = new Readable({ read: () => undefined });
      const destroySpy = jest.spyOn(csv, 'destroy');
      clientMock.adminStream.mockResolvedValueOnce({ data: csv, headers: {} } as unknown as AxiosResponse<Readable>);
      const res = mockRes();
      res.headersSent = false;

      await controller.usageCsv(ORG, FROM, TO, res as never);
      csv.emit('error', new Error('boom'));

      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.end).toHaveBeenCalledWith('upstream error');
      // Nothing has been flushed yet, so the CSV headers set before the pipe are
      // still retractable — otherwise the browser downloads the error text as a
      // .csv file (same defect as AdminTokenSvcController.exportCsv).
      expect(res.removeHeader).toHaveBeenCalledWith('Content-Disposition');
      expect(res.setHeader).toHaveBeenLastCalledWith('Content-Type', 'text/plain; charset=utf-8');
      expect(destroySpy).toHaveBeenCalled();
    });

    it('on upstream stream error after headers are sent: destroys the response instead of double-sending', async () => {
      const csv = new Readable({ read: () => undefined });
      const destroySpy = jest.spyOn(csv, 'destroy');
      clientMock.adminStream.mockResolvedValueOnce({ data: csv, headers: {} } as unknown as AxiosResponse<Readable>);
      const res = mockRes();
      res.headersSent = true;

      await controller.usageCsv(ORG, FROM, TO, res as never);
      csv.emit('error', new Error('boom'));

      expect(res.status).not.toHaveBeenCalled();
      expect(res.destroy).toHaveBeenCalled();
      expect(destroySpy).toHaveBeenCalled();
    });

    it('destroys the upstream stream when the client disconnects (res close)', async () => {
      const csv = new Readable({ read: () => undefined });
      const destroySpy = jest.spyOn(csv, 'destroy');
      clientMock.adminStream.mockResolvedValueOnce({ data: csv, headers: {} } as unknown as AxiosResponse<Readable>);
      const res = mockRes();

      await controller.usageCsv(ORG, FROM, TO, res as never);
      res.emit('close');

      expect(destroySpy).toHaveBeenCalled();
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.usageCsv);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  // ─── Task 17b: GET credit/balance ───────────────────────────────────────────

  describe('GET credit/balance', () => {
    it('proxies to the org-scoped token-svc credit balance endpoint', async () => {
      // Retyped to CreditVerdictDTO (Flux D Task 9, Task 6 consolidation) — the
      // upstream route now returns the period-scoped verdict, not the retired
      // 4-field CreditBalanceDTO (spentMicro is gone from the wire).
      const balance: CreditVerdictDTO = {
        configured: true,
        canProceed: true,
        blockedBy: null,
        billingMode: BillingModeENUM.PREPAID,
        allotmentCredits: '10000',
        grantedCredits: '10000',
        spentCredits: '2',
        remainingCredits: '9998',
        overageCapCredits: null,
        effectiveLimitCredits: '10000',
      };
      clientMock.adminGet.mockResolvedValueOnce(balance);

      const result = await controller.creditBalance(ORG);

      expect(result).toBe(balance);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/organizations/${ORG}/credit/balance`);
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({});
      await controller.creditBalance(ORG);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.creditBalance);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  // ─── Task 17b: GET credit/rate-card ─────────────────────────────────────────

  describe('GET credit/rate-card', () => {
    it('proxies to the public (non-org-scoped) token-svc rate-card endpoint', async () => {
      const rateCard: CreditRateCardDTO = {
        items: [{ tierKey: TierKeyENUM.FOCUS, version: '1.0', provider: 'anthropic', modelSlug: 'claude-sonnet-4-6', inPerCredit: 1000, outPerCredit: 200, cacheReadPerCredit: 4000, cacheWritePerCredit: 800 }],
      };
      clientMock.adminGet.mockResolvedValueOnce(rateCard);

      const result = await controller.creditRateCard();

      expect(result).toBe(rateCard);
      // IMPORTANT-2 (Flux B final whole-branch review): always requests
      // maskTierServed=true — the reference provider/model per tier must not
      // reach org users, same enforcement point as breakdown/CSV/usage.
      expect(clientMock.adminGet).toHaveBeenCalledWith('/v1/credit/rate-card', { maskTierServed: true });
    });

    it('does NOT call assertOrgKnown — rate card is not org-scoped on token-svc', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [] });
      await controller.creditRateCard();
      expect(resolverMock.verifyOrgKnown).not.toHaveBeenCalled();
    });

    it('is decorated with FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.creditRateCard);
      expect(perms).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  // ─── Task 7 (Flux Credit C): billing self-serve proxy ───────────────────────

  describe('GET billing/subscription', () => {
    it('proxies to /v1/organizations/:orgId/billing/subscription after assertOrgKnown', async () => {
      const sub = { planKey: 'TEAM', status: 'ACTIVE' } as unknown as SubscriptionDTO;
      clientMock.adminGet.mockResolvedValueOnce(sub);

      const result = await controller.billingSubscription(ORG);

      expect(result).toBe(sub);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/subscription`);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingSubscription);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('GET billing/invoices', () => {
    it('forwards cursor/limit as query params to the correct upstream path', async () => {
      const envelope: InvoiceListDTO = { items: [], nextCursor: null };
      clientMock.adminGet.mockResolvedValueOnce(envelope);

      await controller.billingInvoices(ORG, 'cur1', '10');

      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/invoices`, { cursor: 'cur1', limit: '10' });
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminGet.mockResolvedValueOnce({ items: [], nextCursor: null });
      await controller.billingInvoices(ORG);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingInvoices);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('POST billing/top-up-session', () => {
    const body = { successUrl: 'https://app.example.com/billing?success=1', cancelUrl: 'https://app.example.com/billing?canceled=1' };

    it('forwards the body to the correct upstream path with no Idempotency-Key when absent', async () => {
      const session: CheckoutSessionDTO = { url: 'https://checkout.stripe.com/session/abc' };
      clientMock.adminPost.mockResolvedValueOnce(session);

      const result = await controller.billingTopUp(ORG, body, undefined);

      expect(result).toBe(session);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/top-up-session`, body, undefined, undefined, undefined);
    });

    it('forwards a caller-supplied Idempotency-Key verbatim as an extra header', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/session/abc' });

      await controller.billingTopUp(ORG, body, 'client-key-123');

      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/top-up-session`, body, undefined, undefined, { 'Idempotency-Key': 'client-key-123' });
    });

    it('rejects an empty Idempotency-Key without proxying', async () => {
      await expect(controller.billingTopUp(ORG, body, '')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminPost).not.toHaveBeenCalled();
    });

    it('rejects an Idempotency-Key over 255 chars without proxying', async () => {
      await expect(controller.billingTopUp(ORG, body, 'x'.repeat(256))).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminPost).not.toHaveBeenCalled();
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/session/abc' });
      await controller.billingTopUp(ORG, body, undefined);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingTopUp);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('POST billing/subscribe-session', () => {
    const body = { successUrl: 'https://app.example.com/billing?success=1', cancelUrl: 'https://app.example.com/billing?canceled=1' };

    it('forwards the body to the correct upstream path', async () => {
      const session: CheckoutSessionDTO = { url: 'https://checkout.stripe.com/session/def' };
      clientMock.adminPost.mockResolvedValueOnce(session);

      const result = await controller.billingSubscribe(ORG, body, undefined);

      expect(result).toBe(session);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/subscribe-session`, body, undefined, undefined, undefined);
    });

    it('forwards a caller-supplied Idempotency-Key verbatim as an extra header', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/session/def' });

      await controller.billingSubscribe(ORG, body, 'client-key-456');

      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/subscribe-session`, body, undefined, undefined, { 'Idempotency-Key': 'client-key-456' });
    });

    it('rejects an invalid Idempotency-Key without proxying', async () => {
      await expect(controller.billingSubscribe(ORG, body, '')).rejects.toBeInstanceOf(BadRequestException);
      expect(clientMock.adminPost).not.toHaveBeenCalled();
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ url: 'https://checkout.stripe.com/session/def' });
      await controller.billingSubscribe(ORG, body, undefined);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingSubscribe);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('POST billing/portal-session', () => {
    it('forwards the body to the correct upstream path (no Idempotency-Key support)', async () => {
      const body = { returnUrl: 'https://app.example.com/billing' };
      const session: PortalSessionDTO = { url: 'https://billing.stripe.com/session/xyz' };
      clientMock.adminPost.mockResolvedValueOnce(session);

      const result = await controller.billingPortal(ORG, body);

      expect(result).toBe(session);
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/portal-session`, body);
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ url: 'https://billing.stripe.com/session/xyz' });
      await controller.billingPortal(ORG, { returnUrl: 'https://app.example.com/billing' });
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingPortal);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('POST billing/cancel', () => {
    it('proxies to /v1/organizations/:orgId/billing/cancel and returns the upstream result', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ canceled: true });

      const result = await controller.billingCancel(ORG);

      expect(result).toEqual({ canceled: true });
      expect(clientMock.adminPost).toHaveBeenCalledWith(`/v1/organizations/${ORG}/billing/cancel`);
    });

    it('calls assertOrgKnown before proxying', async () => {
      clientMock.adminPost.mockResolvedValueOnce({ canceled: true });
      await controller.billingCancel(ORG);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
    });

    it('is decorated with BILLING_MANAGE permission', () => {
      const reflector = new Reflector();
      const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const perms = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.billingCancel);
      expect(perms).toEqual([PermissionENUM.BILLING_MANAGE]);
    });
  });

  describe('entitlements & meter usage self-service', () => {
    const reflector = new Reflector();
    const proto = OrgTokenSvcController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

    it('proxies GET entitlements with FLOW_READ and assertOrgKnown', async () => {
      const snapshot = { plan: null, features: {} };
      clientMock.adminGet.mockResolvedValueOnce(snapshot);

      const res = await controller.entitlements(ORG);

      expect(res).toBe(snapshot);
      expect(resolverMock.verifyOrgKnown).toHaveBeenCalledWith(ORG);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/entitlements`);
      expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.entitlements)).toEqual([PermissionENUM.FLOW_READ]);
    });

    it('proxies GET meter-usage/summary with ISO date validation', async () => {
      const summary = { totalCents: '0' };
      clientMock.adminGet.mockResolvedValueOnce(summary);

      const res = await controller.meterUsageSummary(ORG, '2026-12-01', '2026-12-31');

      expect(res).toBe(summary);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/rating-summary`, { from: '2026-12-01', to: '2026-12-31' });
      expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.meterUsageSummary)).toEqual([PermissionENUM.FLOW_READ]);
    });

    it('proxies GET meter-usage/breakdown and requires meterSlug', async () => {
      await expect(controller.meterUsageBreakdown(ORG, '', '2026-12-01', '2026-12-31')).rejects.toThrow();

      const breakdown = { buckets: [] };
      clientMock.adminGet.mockResolvedValueOnce(breakdown);
      const res = await controller.meterUsageBreakdown(ORG, 'api_calls', '2026-12-01', '2026-12-31', 'day', 'region');

      expect(res).toBe(breakdown);
      expect(clientMock.adminGet).toHaveBeenCalledWith(`/v1/admin/organizations/${ORG}/meter-usage/breakdown`, {
        meterSlug: 'api_calls',
        from: '2026-12-01',
        to: '2026-12-31',
        granularity: 'day',
        groupBy: 'region',
      });
      expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.meterUsageBreakdown)).toEqual([PermissionENUM.FLOW_READ]);
    });
  });

  describe('CheckoutSessionRequestDto & PortalSessionRequestDto validation', () => {
    it('rejects javascript: and non-http(s) URLs while accepting http(s) URLs', async () => {
      const badCheckout = Object.assign(new CheckoutSessionRequestDto(), {
        successUrl: 'javascript:alert(1)',
        cancelUrl: 'ftp://example.com/cancel',
      });
      const badCheckoutErrs = await validate(badCheckout);
      expect(badCheckoutErrs.map((e) => e.property)).toEqual(expect.arrayContaining(['successUrl', 'cancelUrl']));

      const goodCheckout = Object.assign(new CheckoutSessionRequestDto(), {
        successUrl: 'https://app.example.com/success',
        cancelUrl: 'http://localhost:5173/cancel',
      });
      expect(await validate(goodCheckout)).toEqual([]);

      const badPortal = Object.assign(new PortalSessionRequestDto(), {
        returnUrl: 'javascript:void(0)',
      });
      expect((await validate(badPortal)).map((e) => e.property)).toEqual(['returnUrl']);

      const goodPortal = Object.assign(new PortalSessionRequestDto(), {
        returnUrl: 'https://app.example.com/billing',
      });
      expect(await validate(goodPortal)).toEqual([]);
    });
  });

  describe('missing upstream billing and top-flows routes', () => {
    const checkoutBody = Object.assign(new CheckoutSessionRequestDto(), {
      successUrl: 'https://app.example.com/success',
      cancelUrl: 'https://app.example.com/cancel',
    });
    const portalBody = Object.assign(new PortalSessionRequestDto(), {
      returnUrl: 'https://app.example.com/billing',
    });

    it.each([
      ['billingSubscription', 'GET', () => controller.billingSubscription(ORG)],
      ['billingInvoices', 'GET', () => controller.billingInvoices(ORG)],
      ['billingTopUp', 'POST', () => controller.billingTopUp(ORG, checkoutBody)],
      ['billingSubscribe', 'POST', () => controller.billingSubscribe(ORG, checkoutBody)],
      ['billingPortal', 'POST', () => controller.billingPortal(ORG, portalBody)],
      ['billingCancel', 'POST', () => controller.billingCancel(ORG)],
      ['getTopFlows', 'GET', () => controller.getTopFlows(ORG, '2026-05-01', '2026-06-01')],
    ] as const)('%s maps a missing upstream route 404 to BILLING_NOT_CONFIGURED', async (_name, method, invoke) => {
      const upstream = new NotFoundException({
        statusCode: 404,
        message: `Cannot ${method} /v1/organizations/${ORG}/missing`,
        error: 'Not Found',
        upstreamStatus: 404,
      });
      if (method === 'GET') clientMock.adminGet.mockRejectedValueOnce(upstream);
      else clientMock.adminPost.mockRejectedValueOnce(upstream);

      await expect(invoke()).rejects.toMatchObject({
        status: 404,
        response: {
          code: 'BILLING_NOT_CONFIGURED',
          upstreamStatus: 404,
        },
      });
    });

    it('leaves domain 404 responses carrying a code untouched', async () => {
      const domainNotFound = new NotFoundException({
        code: 'SUBSCRIPTION_NOT_FOUND',
        message: 'Subscription not found',
        upstreamStatus: 404,
      });
      clientMock.adminGet.mockRejectedValueOnce(domainNotFound);

      await expect(controller.billingSubscription(ORG)).rejects.toBe(domainNotFound);
    });

    it('leaves non-route 404 responses untouched', async () => {
      const orgNotFound = new NotFoundException({
        statusCode: 404,
        message: 'Organization not found',
        error: 'Not Found',
        upstreamStatus: 404,
      });
      clientMock.adminGet.mockRejectedValueOnce(orgNotFound);

      await expect(controller.billingSubscription(ORG)).rejects.toBe(orgNotFound);
    });
  });
});
