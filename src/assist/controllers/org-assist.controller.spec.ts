import { EventEmitter } from 'node:events';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { OrgAssistController } from './org-assist.controller.js';
import { AssistService } from '../services/assist.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

// ──────────────────────────────────────────────────────────────────────────────
// Authz wiring (SVC-TEST-122) — see AssistController's equivalent block.
// ──────────────────────────────────────────────────────────────────────────────
describe('OrgAssistController — authz wiring (SVC-TEST-122)', () => {
  it('carries the auth guard pair and requires FLOW_READ on every handler', () => {
    assertControllerGuardMetadata({
      controllerClass: OrgAssistController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard],
      handlerPermissions: {
        listConversations: [PermissionENUM.FLOW_READ],
        conversationById: [PermissionENUM.FLOW_READ],
        deleteConversation: [PermissionENUM.FLOW_READ],
        messages: [PermissionENUM.FLOW_READ],
      },
    });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Throttle metadata — sec H1 (unbounded LLM spend gate)
// ──────────────────────────────────────────────────────────────────────────────
describe('OrgAssistController — throttle metadata', () => {
  it('declares a 20/min/IP throttle on the messages (SSE stream) handler', () => {
    const handler = (OrgAssistController.prototype as unknown as Record<string, unknown>)['messages'] as object;
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number;
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', handler) as number;
    expect(limit).toBe(20);
    expect(ttl).toBe(60_000);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Service delegation
// ──────────────────────────────────────────────────────────────────────────────
describe('OrgAssistController — service delegation', () => {
  let controller: OrgAssistController;
  let assistService: jest.Mocked<Pick<AssistService, 'listOrgConversations' | 'getOrgConversationById' | 'deleteOrgConversation' | 'sendOrgUserMessage'>>;

  beforeEach(async () => {
    assistService = {
      listOrgConversations: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      getOrgConversationById: jest.fn().mockResolvedValue({ id: 'conv-1', messages: [] }),
      deleteOrgConversation: jest.fn().mockResolvedValue(undefined),
      sendOrgUserMessage: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgAssistController],
      providers: [{ provide: AssistService, useValue: assistService }, Reflector],
    }).compile();

    controller = module.get(OrgAssistController);
  });

  const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

  it('listConversations() delegates to assist.listOrgConversations(orgId, user.sub, cursor, limit)', async () => {
    await controller.listConversations('org-abc', user, 'cursor-1', '10');
    expect(assistService.listOrgConversations).toHaveBeenCalledWith('org-abc', 'user-1', 'cursor-1', 10);
  });

  it('listConversations() passes cursor/limit through as undefined when omitted', async () => {
    await controller.listConversations('org-abc', user);
    expect(assistService.listOrgConversations).toHaveBeenCalledWith('org-abc', 'user-1', undefined, undefined);
  });

  it('conversationById() delegates to assist.getOrgConversationById(orgId, user.sub, conversationId)', async () => {
    await controller.conversationById('org-abc', 'conv-1', user);
    expect(assistService.getOrgConversationById).toHaveBeenCalledWith('org-abc', 'user-1', 'conv-1');
  });

  it('deleteConversation() delegates to assist.deleteOrgConversation(orgId, user.sub, conversationId)', async () => {
    await controller.deleteConversation('org-abc', 'conv-1', user);
    expect(assistService.deleteOrgConversation).toHaveBeenCalledWith('org-abc', 'user-1', 'conv-1');
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// SSE messages handler — sink lifecycle + client disconnect
// ──────────────────────────────────────────────────────────────────────────────
describe('OrgAssistController — messages client-disconnect', () => {
  let controller: OrgAssistController;
  let assistService: jest.Mocked<Pick<AssistService, 'sendOrgUserMessage'>>;

  beforeEach(async () => {
    assistService = {
      sendOrgUserMessage: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgAssistController],
      providers: [{ provide: AssistService, useValue: assistService }, Reflector],
    }).compile();

    controller = module.get(OrgAssistController);
  });

  function makeFakeRes() {
    const written: string[] = [];
    let endCalled = 0;
    return {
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

  it('sets the three SSE headers on messages()', async () => {
    assistService.sendOrgUserMessage.mockResolvedValue(undefined);
    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    expect(fakeRes.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
    expect(fakeRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    expect(fakeRes.setHeader).toHaveBeenCalledWith('Connection', 'keep-alive');
  });

  it('calls flushHeaders() after setting SSE headers', async () => {
    assistService.sendOrgUserMessage.mockResolvedValue(undefined);
    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    expect(fakeRes.flushHeaders).toHaveBeenCalled();
  });

  it('delegates to assist.sendOrgUserMessage(orgId, user.sub, body, sink)', async () => {
    assistService.sendOrgUserMessage.mockResolvedValue(undefined);
    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;
    const body = { text: 'hello' };

    await controller.messages('org-abc', body, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    expect(assistService.sendOrgUserMessage).toHaveBeenCalledTimes(1);
    const [calledOrgId, calledUserId, calledBody] = assistService.sendOrgUserMessage.mock.calls[0] as [string, string, unknown, unknown];
    expect(calledOrgId).toBe('org-abc');
    expect(calledUserId).toBe('user-1');
    expect(calledBody).toBe(body);
  });

  it('closes the sink when the request emits "close" (client disconnect)', () => {
    assistService.sendOrgUserMessage.mockReturnValue(
      new Promise(() => {
        /* never */
      }),
    );

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    const pending = controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    // Simulate client disconnect
    fakeReq.emit('close');

    expect(fakeRes.endCalled).toBe(1);

    pending.catch(() => {
      /* ignore */
    });
  });

  it('close() via req "close" is idempotent when dispatch also calls sink.close()', async () => {
    assistService.sendOrgUserMessage.mockResolvedValue(undefined);

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    const pending = controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    fakeReq.emit('close');
    await pending;

    expect(fakeRes.endCalled).toBeLessThanOrEqual(1);
  });

  it('emits a client-safe error code+message and does NOT echo raw exception detail to SSE', async () => {
    const sensitiveMessage = 'Anthropic API key invalid: sk-ant-api01-super-secret-token-abc';
    assistService.sendOrgUserMessage.mockRejectedValue(new Error(sensitiveMessage));

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    const writtenPayload = fakeRes.written.join('');
    expect(writtenPayload).toContain('"type":"error"');
    expect(writtenPayload).not.toContain(sensitiveMessage);
    expect(writtenPayload).not.toContain('sk-ant-api01');
    expect(writtenPayload).toContain('An error occurred');
    expect(fakeRes.endCalled).toBe(1);
  });

  it('emits a known-safe code (dispatch_error) when the exception has no specific code', async () => {
    assistService.sendOrgUserMessage.mockRejectedValue(new Error('some internal detail'));

    const fakeReq = new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };
    const fakeRes = makeFakeRes();
    const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;

    await controller.messages('org-abc', { text: 'hi' }, user, fakeReq as unknown as Request, fakeRes as unknown as Response);

    const writtenPayload = fakeRes.written.join('');
    expect(writtenPayload).toContain('"code":"dispatch_error"');
    expect(writtenPayload).not.toContain('some internal detail');
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Fix round 1 (2026-07-04): pre-stream 404/400 validation. These must throw
// BEFORE res.flushHeaders()/sendOrgUserMessage() run, so Nest's ordinary
// exception layer returns a real HTTP 404/400 — not a 2xx SSE error frame.
// ──────────────────────────────────────────────────────────────────────────────
describe('OrgAssistController — messages pre-stream validation', () => {
  let controller: OrgAssistController;
  let assistService: jest.Mocked<Pick<AssistService, 'sendOrgUserMessage' | 'assertOrgConversationSendable'>>;

  beforeEach(async () => {
    assistService = {
      sendOrgUserMessage: jest.fn().mockResolvedValue(undefined),
      assertOrgConversationSendable: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrgAssistController],
      providers: [{ provide: AssistService, useValue: assistService }, Reflector],
    }).compile();

    controller = module.get(OrgAssistController);
  });

  function makeFakeRes() {
    const written: string[] = [];
    return {
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: (s: string) => {
        written.push(s);
      },
      end: jest.fn(),
      get written() {
        return written;
      },
    };
  }

  const user = { sub: 'user-1', organizationId: 'org-1' } as unknown as RequestUser;
  const fakeReq = () => new EventEmitter() as NodeJS.EventEmitter & { on: (event: string, handler: () => void) => void };

  it('formSubmission without conversationId throws BadRequestException before any header is flushed', async () => {
    const fakeRes = makeFakeRes();

    await expect(controller.messages('org-abc', { formSubmission: { callId: 'c1', values: {} } }, user, fakeReq() as unknown as Request, fakeRes as unknown as Response)).rejects.toThrow(BadRequestException);

    expect(fakeRes.flushHeaders).not.toHaveBeenCalled();
    expect(fakeRes.setHeader).not.toHaveBeenCalled();
    expect(assistService.assertOrgConversationSendable).not.toHaveBeenCalled();
    expect(assistService.sendOrgUserMessage).not.toHaveBeenCalled();
  });

  it('a conversationId in the body is validated via assertOrgConversationSendable BEFORE headers are flushed', async () => {
    const fakeRes = makeFakeRes();
    const callOrder: string[] = [];
    assistService.assertOrgConversationSendable.mockImplementation(() => {
      callOrder.push('assert');
      return Promise.resolve();
    });
    fakeRes.flushHeaders.mockImplementation(() => callOrder.push('flush'));
    assistService.sendOrgUserMessage.mockImplementation(() => {
      callOrder.push('send');
      return Promise.resolve();
    });

    await controller.messages('org-abc', { text: 'hi', conversationId: 'conv-1' }, user, fakeReq() as unknown as Request, fakeRes as unknown as Response);

    expect(assistService.assertOrgConversationSendable).toHaveBeenCalledWith('org-abc', 'user-1', 'conv-1');
    expect(callOrder).toEqual(['assert', 'flush', 'send']);
  });

  it('a conversationId that fails assertOrgConversationSendable (NotFoundException) propagates BEFORE any header is flushed', async () => {
    const fakeRes = makeFakeRes();
    assistService.assertOrgConversationSendable.mockRejectedValue(new NotFoundException('Conversation not found.'));

    await expect(controller.messages('org-abc', { text: 'hi', conversationId: 'does-not-exist' }, user, fakeReq() as unknown as Request, fakeRes as unknown as Response)).rejects.toThrow(NotFoundException);

    expect(fakeRes.flushHeaders).not.toHaveBeenCalled();
    expect(fakeRes.setHeader).not.toHaveBeenCalled();
    expect(assistService.sendOrgUserMessage).not.toHaveBeenCalled();
  });

  it('a text-only body with no conversationId (lazy create) skips the pre-check and streams normally', async () => {
    const fakeRes = makeFakeRes();

    await controller.messages('org-abc', { text: 'hi' }, user, fakeReq() as unknown as Request, fakeRes as unknown as Response);

    expect(assistService.assertOrgConversationSendable).not.toHaveBeenCalled();
    expect(fakeRes.flushHeaders).toHaveBeenCalled();
    expect(assistService.sendOrgUserMessage).toHaveBeenCalledTimes(1);
  });
});
