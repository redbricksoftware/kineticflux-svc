import { EventEmitter } from 'node:events';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { AssistController } from './assist.controller.js';
import { AssistService } from '../services/assist.service.js';
import { AssistUndoService } from '../services/assist-undo.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

// ──────────────────────────────────────────────────────────────────────────────
// Authz wiring (SVC-TEST-122) — neither spec in this file previously asserted
// the class-level @UseGuards or any @RequirePermissions, so removing/
// reordering the guards (unauthenticating every route) or swapping FLOW_EDIT
// for a weaker permission on this flow-MUTATING surface was invisible.
// ──────────────────────────────────────────────────────────────────────────────
describe('AssistController — authz wiring (SVC-TEST-122)', () => {
  it('carries the auth guard pair and requires FLOW_EDIT on every handler', () => {
    assertControllerGuardMetadata({
      controllerClass: AssistController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard],
      handlerPermissions: {
        greet: [PermissionENUM.FLOW_EDIT],
        conversation: [PermissionENUM.FLOW_EDIT],
        reset: [PermissionENUM.FLOW_EDIT],
        getUndo: [PermissionENUM.FLOW_EDIT],
        undo: [PermissionENUM.FLOW_EDIT],
        messages: [PermissionENUM.FLOW_EDIT],
      },
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Throttle metadata — sec H1 (unbounded LLM spend gate)
// ──────────────────────────────────────────────────────────────────────────────
describe('AssistController — throttle metadata', () => {
  it('declares a 20/min/IP throttle on the messages (SSE stream) handler', () => {
    // @nestjs/throttler stores per-named-throttler metadata under
    // `THROTTLER:LIMIT${name}` and `THROTTLER:TTL${name}` keys on the handler.
    const handler = (AssistController.prototype as unknown as Record<string, unknown>)['messages'] as object;
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number;
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', handler) as number;
    expect(limit).toBe(20);
    expect(ttl).toBe(60_000);
  });
});

/**
 * Unit tests for AssistController focusing on the client-disconnect / SSE sink
 * behaviour of the `messages` handler.
 */
describe('AssistController — messages client-disconnect', () => {
  let controller: AssistController;
  let assistService: jest.Mocked<Pick<AssistService, 'sendUserMessage'>>;

  beforeEach(async () => {
    assistService = {
      sendUserMessage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AssistController],
      providers: [{ provide: AssistService, useValue: assistService }, { provide: AssistUndoService, useValue: { getAvailability: jest.fn(), undoLastChange: jest.fn() } }, Reflector],
    }).compile();

    controller = module.get(AssistController);
  });

  function makeFakeRes() {
    const written: string[] = [];
    let endCalled = 0;
    const events = new EventEmitter();
    return {
      on: (event: string, handler: () => void) => events.on(event, handler),
      emit: (event: string) => events.emit(event),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: (s: string) => {
        written.push(s);
      },
      end: () => {
        endCalled++;
      },
      get written() {
        return written;
      },
      get endCalled() {
        return endCalled;
      },
    };
  }

  it('closes the sink when the response emits "close" (client disconnect)', () => {
    // sendUserMessage never resolves — simulates a slow in-flight Anthropic call
    assistService.sendUserMessage.mockReturnValue(
      new Promise(() => {
        /* never */
      }),
    );

    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    // Don't await — the promise never resolves; we just want to check the
    // close side-effect of the res 'close' event.
    const pending = controller.messages('org-id', 'flow-id', { text: 'hi' }, user, fakeRes as unknown as Response);

    // Simulate client disconnect
    fakeRes.emit('close');

    // After close, writing to the sink must be a no-op
    // (end should have been called once by sink.close())
    expect(fakeRes.endCalled).toBe(1);

    // Terminate the hanging promise so Jest doesn't leak it
    pending.catch(() => {
      /* ignore */
    });
  });

  it('close() via res "close" is idempotent when dispatch also calls sink.close()', async () => {
    // sendUserMessage resolves immediately (normal completion)
    assistService.sendUserMessage.mockResolvedValue(undefined);

    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    const pending = controller.messages('org-id', 'flow-id', { text: 'hi' }, user, fakeRes as unknown as Response);

    // Fire client-close after the dispatch already ran
    fakeRes.emit('close');
    await pending;

    // res.end() should be called at most once regardless of two close() calls
    expect(fakeRes.endCalled).toBeLessThanOrEqual(1);
  });

  // svc-03-F6 / svc-04-F7: the catch-all must NOT echo raw exception messages to
  // the SSE client; it must emit a stable, client-safe code + generic message.
  it('emits a client-safe error code+message and does NOT echo raw exception detail to SSE (svc-03-F6 / svc-04-F7)', async () => {
    const sensitiveMessage = 'Anthropic API key invalid: sk-ant-api01-super-secret-token-abc';
    assistService.sendUserMessage.mockRejectedValue(new Error(sensitiveMessage));

    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-id', 'flow-id', { text: 'hi' }, user, fakeRes as unknown as Response);

    const writtenPayload = fakeRes.written.join('');
    // Must emit an error event.
    expect(writtenPayload).toContain('"type":"error"');
    // Must NOT echo the raw exception message containing the sensitive value.
    expect(writtenPayload).not.toContain(sensitiveMessage);
    expect(writtenPayload).not.toContain('sk-ant-api01');
    // Should contain the generic client-safe message.
    expect(writtenPayload).toContain('An error occurred');
    // sink must be closed.
    expect(fakeRes.endCalled).toBe(1);
  });

  it.each([
    [new ForbiddenException({ code: 'assist_disabled', message: 'internal' }), 'assist_disabled', 'switched off'],
    [new ServiceUnavailableException({ code: 'assist_org_not_configured', message: 'internal' }), 'assist_org_not_configured', 'not set up for this organization'],
    [new ServiceUnavailableException({ code: 'assist_platform_not_configured', message: 'internal' }), 'assist_platform_not_configured', 'not available'],
    [new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: 'CREDITS', message: 'Credit balance exhausted' } as never), 'BUDGET_EXCEEDED', 'Credit balance exhausted'],
    [new BudgetGateUnavailableException('credit_check'), 'BUDGET_CHECK_UNAVAILABLE', 'temporarily unavailable'],
  ])('says what is wrong: %s (svc-929-05)', async (error, code, text) => {
    assistService.sendUserMessage.mockRejectedValue(error);
    const fakeRes = makeFakeRes();

    await controller.messages('org-id', 'flow-id', { text: 'hi' }, { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser, fakeRes as unknown as Response);

    const written = fakeRes.written.join('');
    expect(written).toContain(`"code":"${code}"`);
    expect(written).toContain(text);
    expect(written).not.toContain('An error occurred');
    expect(written).not.toContain('internal');
  });

  it('emits a known-safe code (dispatch_error) when the exception has no specific code', async () => {
    assistService.sendUserMessage.mockRejectedValue(new Error('some internal detail'));

    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-id', 'flow-id', { text: 'hi' }, user, fakeRes as unknown as Response);

    const writtenPayload = fakeRes.written.join('');
    expect(writtenPayload).toContain('"code":"dispatch_error"');
    // Raw error detail must not appear.
    expect(writtenPayload).not.toContain('some internal detail');
  });
});
