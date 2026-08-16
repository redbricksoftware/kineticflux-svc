import { ConflictException, NotFoundException } from '@nestjs/common';
import { QuoteStatusENUM } from '@kineticflux/shared-dto';
import { ProServiceQuoteAdminController } from './pro-service-quote-admin.controller.js';
import { ActiveRequestError, ConcurrentModificationError, IllegalTransitionError } from '../errors.js';
import { mapQuoteDomainError } from './quote-domain-error.mapper.js';
import type { ProServiceQuoteService } from '../services/pro-service-quote.service.js';
import type { ProServiceQuoteSettingsService } from '../services/pro-service-quote-settings.service.js';
import type { WebhookService } from '../services/webhook.service.js';

const user = { sub: 'admin-1', username: 'admin-1', tokenVersion: 0, userPermissions: [], mustChangePassword: false };

function buildController(patchAdmin: jest.Mock): ProServiceQuoteAdminController {
  const svc = { patchAdmin, toRead: jest.fn((q: unknown) => q) } as unknown as ProServiceQuoteService;
  return new ProServiceQuoteAdminController(svc, {} as ProServiceQuoteSettingsService, {} as WebhookService);
}

/**
 * proservicequ-1-2: `patchAdmin` runs the SAME `assertValidTransition` the org
 * surface does, so an admin asking for an illegal move (e.g. CLOSED → OPEN,
 * which the state machine forbids outright) throws `IllegalTransitionError`.
 * The org controller mapped that to a 409; the admin controller mapped nothing,
 * so it escaped the handler unmapped and the global filter reported it as a
 * 500 — an operator input error presented as a server fault, and 5xx noise in
 * error tracking.
 */
describe('ProServiceQuoteAdminController.patch — illegal transitions are 409, not 500 (proservicequ-1-2)', () => {
  it('maps IllegalTransitionError to ConflictException (409)', async () => {
    const controller = buildController(jest.fn().mockRejectedValue(new IllegalTransitionError('illegal_transition: CLOSED -> OPEN')));

    await expect(controller.patch('quote-1', { status: QuoteStatusENUM.OPEN }, user)).rejects.toBeInstanceOf(ConflictException);
  });

  it('preserves the transition detail in the 409 body so the operator can see what was rejected', async () => {
    const controller = buildController(jest.fn().mockRejectedValue(new IllegalTransitionError('illegal_transition: CLOSED -> IN_PROGRESS')));

    await expect(controller.patch('quote-1', { status: QuoteStatusENUM.IN_PROGRESS }, user)).rejects.toMatchObject({
      response: expect.objectContaining({ message: 'illegal_transition: CLOSED -> IN_PROGRESS' }) as Record<string, unknown>,
    });
  });

  it('negative control: a NotFoundException from patchAdmin still surfaces as a 404, not a 409', async () => {
    const notFound = new NotFoundException('quote_not_found');
    const controller = buildController(jest.fn().mockRejectedValue(notFound));

    await expect(controller.patch('quote-1', { status: QuoteStatusENUM.CLOSED }, user)).rejects.toBe(notFound);
  });

  it('negative control: an infrastructure error propagates AS-IS so it stays a visible 5xx', async () => {
    const infra = new Error('connection terminated unexpectedly');
    const controller = buildController(jest.fn().mockRejectedValue(infra));

    await expect(controller.patch('quote-1', { adminNotes: 'x' }, user)).rejects.toBe(infra);
  });

  it('negative control: a legal transition returns the patched quote and throws nothing', async () => {
    const controller = buildController(jest.fn().mockResolvedValue({ id: 'quote-1', status: QuoteStatusENUM.IN_PROGRESS }));

    await expect(controller.patch('quote-1', { status: QuoteStatusENUM.IN_PROGRESS }, user)).resolves.toMatchObject({ id: 'quote-1', status: QuoteStatusENUM.IN_PROGRESS });
  });
});

/**
 * Both controllers funnel their catch blocks through one mapper so a third
 * route cannot inherit a partial copy of the mapping (which is exactly how the
 * admin surface ended up 500ing while the org surface 409'd).
 */
describe('mapQuoteDomainError — shared domain→HTTP mapping (proservicequ-1-2)', () => {
  it('maps ActiveRequestError to a 409 carrying the ps_request_active code web keys off', () => {
    expect.assertions(2);
    try {
      mapQuoteDomainError(new ActiveRequestError());
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({ code: 'ps_request_active' });
    }
  });

  it('maps IllegalTransitionError to a 409 carrying the transition message', () => {
    expect.assertions(2);
    try {
      mapQuoteDomainError(new IllegalTransitionError('illegal_transition: CLOSED -> OPEN'));
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getStatus()).toBe(409);
    }
  });

  it('maps ConcurrentModificationError to a 409 carrying the ps_quote_conflict code (psq-1)', () => {
    expect.assertions(2);
    try {
      mapQuoteDomainError(new ConcurrentModificationError());
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({ code: 'ps_quote_conflict' });
    }
  });

  it('returns (does not throw) for anything it does not recognise, so the caller can re-throw it unchanged', () => {
    expect(() => mapQuoteDomainError(new Error('connection terminated unexpectedly'))).not.toThrow();
    expect(() => mapQuoteDomainError(new NotFoundException('quote_not_found'))).not.toThrow();
    expect(() => mapQuoteDomainError(undefined)).not.toThrow();
  });
});
