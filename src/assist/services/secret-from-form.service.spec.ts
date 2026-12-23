import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { AssistConversation } from '../entities/assist-conversation.entity.js';
import type { AssistMessage } from '../entities/assist-message.entity.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretFromFormService } from './secret-from-form.service.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeFormPromptBlock(callId: string, fields: Array<{ name: string; kind: string }>) {
  return {
    kind: 'form-prompt',
    callId,
    form: { fields },
  };
}

// A persisted form-submission block records the field's variableName (a
// non-secret reference) under its `values` map. The idempotency guard returns
// that ref on a same-field resubmit; a legacy '[redacted]' block carries no
// recoverable ref and still 409s.
function makeFormSubmissionBlock(callId: string, fieldName?: string, ref = 'KF_VAR_existing_ref') {
  return { kind: 'form-submission', callId, values: fieldName ? { [fieldName]: ref } : {} };
}

function makeMsgRepoRead(message: unknown) {
  return {
    findOne: jest.fn().mockResolvedValue(message),
  };
}

function makeConvRepoRead(conversation: unknown) {
  return {
    findOne: jest.fn().mockResolvedValue(conversation),
  };
}

function makeSecretRefs(variableName = 'KF_VAR_my_key_xyz', secretRefId = 'sr-1') {
  return {
    createFromForm: jest.fn().mockResolvedValue({ variableName, secretRefId, valueVersion: 0 }),
  };
}

function makeEvents() {
  return { emit: jest.fn() };
}

const CALL_ID = '00000000-0000-0000-0000-000000000001';
const MSG_ID = '00000000-0000-0000-0000-000000000002';
const CONV_ID = '00000000-0000-0000-0000-000000000003';
const ORG_ID = 'org-1';
const FLOW_ID = 'flow-1';

function defaultMessage(blocks: unknown[] = [makeFormPromptBlock(CALL_ID, [{ name: 'apiKey', kind: 'secret' }])]) {
  return { id: MSG_ID, conversationId: CONV_ID, organizationId: ORG_ID, blocks };
}

function defaultConversation() {
  return { id: CONV_ID, organizationId: ORG_ID, flowId: FLOW_ID };
}

// SB-6: the service now uses createQueryBuilder instead of .update() so that
// callId and fieldName are bound as query parameters rather than interpolated.
function makeQb() {
  // Build a fluent mock that captures the parameters passed to setParameters().
  const qb: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    setParameters: jest.Mock;
    execute: jest.Mock;
    _params: Record<string, unknown>;
  } = {
    _params: {},
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    // where()/andWhere() may carry their own bound parameters (e.g. the org
    // predicate `{ orgId }`); capture them into _params so org-scoping is
    // assertable regardless of whether the binding flows through here or
    // setParameters().
    where: jest.fn().mockImplementation(function (_expr: string, params?: Record<string, unknown>) {
      if (params) Object.assign(qb._params, params);
      return qb;
    }),
    andWhere: jest.fn().mockImplementation(function (_expr: string, params?: Record<string, unknown>) {
      if (params) Object.assign(qb._params, params);
      return qb;
    }),
    setParameters: jest.fn().mockImplementation(function (params: Record<string, unknown>) {
      Object.assign(qb._params, params);
      return qb;
    }),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  return qb;
}

function makeMsgRepoWrite() {
  const qb = makeQb();
  return {
    // SB-6: createQueryBuilder is now used for the durability write so that
    // callId and fieldName are parameterized rather than interpolated into SQL.
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    _qb: qb,
  };
}

function makeService(message: unknown, conversation: unknown, secretRefs = makeSecretRefs()) {
  const events = makeEvents();
  const msgWrite = makeMsgRepoWrite();
  const svc = new SecretFromFormService(
    secretRefs,
    events as unknown as KFEventEmitterV2,
    makeMsgRepoRead(message) as unknown as Repository<AssistMessage>,
    makeConvRepoRead(conversation) as unknown as Repository<AssistConversation>,
    msgWrite as unknown as Repository<AssistMessage>,
  );
  return { svc, events, secretRefs, msgWrite };
}

const validBody = {
  messageId: MSG_ID,
  callId: CALL_ID,
  fieldName: 'apiKey',
  secretValue: 'plaintext-secret',
  displayName: 'My key',
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SecretFromFormService', () => {
  it('encrypts via SecretRefsService, emits assist.secret.created_from_form, and returns variableName', async () => {
    const { svc, events, secretRefs } = makeService(defaultMessage(), defaultConversation());

    const r = await svc.create(ORG_ID, FLOW_ID, 'user-1', validBody);

    expect(r).toEqual({ variableName: 'KF_VAR_my_key_xyz' });
    expect(secretRefs.createFromForm).toHaveBeenCalledWith(ORG_ID, FLOW_ID, 'user-1', 'plaintext-secret', 'My key');
    expect(events.emit).toHaveBeenCalledWith(
      'assist.secret.created_from_form',
      expect.objectContaining({
        secretRefId: 'sr-1',
        organizationId: ORG_ID,
        flowId: FLOW_ID,
        actorUserId: 'user-1',
      }),
    );
  });

  describe('message existence / org-scoping', () => {
    it('throws NotFoundException when message does not exist in this org (cross-org messageId)', async () => {
      const { svc } = makeService(null, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when conversation does not match flowId (cross-flow messageId)', async () => {
      const { svc } = makeService(defaultMessage(), null);
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).rejects.toThrow(NotFoundException);
    });
  });

  describe('callId validation', () => {
    it('throws NotFoundException when message has no form-prompt block with the given callId', async () => {
      const msg = defaultMessage([makeFormPromptBlock('other-call-id', [{ name: 'apiKey', kind: 'secret' }])]);
      const { svc } = makeService(msg, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).rejects.toThrow(NotFoundException);
    });
  });

  describe('replay protection', () => {
    it('idempotently returns the existing variableName when the SAME field was already submitted (no re-mint)', async () => {
      const msg = defaultMessage([makeFormPromptBlock(CALL_ID, [{ name: 'apiKey', kind: 'secret' }]), makeFormSubmissionBlock(CALL_ID, 'apiKey', 'KF_VAR_prior_ref')]);
      const { svc, secretRefs } = makeService(msg, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).resolves.toEqual({ variableName: 'KF_VAR_prior_ref' });
      expect(secretRefs.createFromForm).not.toHaveBeenCalled();
    });

    it('throws ConflictException for a legacy form-submission block with no recoverable ref ([redacted])', async () => {
      const msg = defaultMessage([makeFormPromptBlock(CALL_ID, [{ name: 'apiKey', kind: 'secret' }]), makeFormSubmissionBlock(CALL_ID, 'apiKey', '[redacted]')]);
      const { svc, secretRefs } = makeService(msg, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).rejects.toThrow(ConflictException);
      expect(secretRefs.createFromForm).not.toHaveBeenCalled();
    });

    // svc-37-F2: a single form (one callId) can carry multiple secret fields —
    // the ADP credentials form has four. The frontend POSTs each secret field as
    // its own request sharing the callId, so the replay guard MUST be keyed on
    // (callId, fieldName), not callId alone. Otherwise the first field's
    // durability block 409s every subsequent field and the form can never submit.
    it('allows a DIFFERENT field under the same callId (multi-secret form, e.g. ADP)', async () => {
      const msg = defaultMessage([
        makeFormPromptBlock(CALL_ID, [
          { name: 'apiKey', kind: 'secret' },
          { name: 'apiSecret', kind: 'secret' },
        ]),
        makeFormSubmissionBlock(CALL_ID, 'apiKey'),
      ]);
      const { svc, secretRefs } = makeService(msg, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', { ...validBody, fieldName: 'apiSecret' })).resolves.toEqual({ variableName: 'KF_VAR_my_key_xyz' });
      expect(secretRefs.createFromForm).toHaveBeenCalled();
    });

    // svc-37-F1: after a successful submission, a form-submission block is
    // persisted to the message row so a second call finds it and returns 409.
    it('svc-37-F1: persists form-submission block after successful secret creation (makes replay guard durable)', async () => {
      const { svc, msgWrite } = makeService(defaultMessage(), defaultConversation());
      await svc.create(ORG_ID, FLOW_ID, 'user-1', validBody);
      // SB-6: the write goes through createQueryBuilder (parameterized), not .update().
      expect(msgWrite.createQueryBuilder).toHaveBeenCalled();
      expect(msgWrite._qb.execute).toHaveBeenCalled();
      // The variableName is stored (as a bound param, SB-6) so a later resubmit
      // can idempotently return it.
      expect(msgWrite._qb._params).toMatchObject({ variableName: 'KF_VAR_my_key_xyz' });
      const setArg = (msgWrite._qb.set.mock.calls[0] as [Record<string, unknown>])[0];
      const blocksExpr = (setArg['blocks'] as () => string)();
      expect(blocksExpr).toContain(':variableName');
    });

    // The durable-write UPDATE targets the tenant-scoped `assist_messages` table,
    // so it MUST carry an organizationId predicate. Without it the dev
    // MissingOrgFilterError guard rejects the UPDATE, the endpoint 500s after the
    // secret was already minted, and the request_user_input tool_use is left
    // orphaned — permanently wedging the conversation on the next LLM turn.
    it('org-scopes the durable form-submission UPDATE (organizationId predicate present + orgId bound)', async () => {
      const { svc, msgWrite } = makeService(defaultMessage(), defaultConversation());
      await svc.create(ORG_ID, FLOW_ID, 'user-1', validBody);

      const whereCalls = msgWrite._qb.where.mock.calls as Array<[string, Record<string, unknown>?]>;
      const andWhereCalls = msgWrite._qb.andWhere.mock.calls as Array<[string, Record<string, unknown>?]>;
      const predicates = [...whereCalls, ...andWhereCalls].map((c) => String(c[0]));
      expect(predicates.some((expr) => /organizationId/.test(expr))).toBe(true);
      expect(msgWrite._qb._params).toMatchObject({ orgId: ORG_ID });
    });

    // SB-6: SQL injection via a prompt-injected field name.
    // The field name is passed as a query parameter, so a value containing SQL
    // metacharacters must be stored verbatim — not interpreted as SQL.
    it('SB-6: a field name containing SQL metacharacters is bound as a parameter, not interpolated', async () => {
      const maliciousFieldName = "x', 'injected'); --";
      const msg = defaultMessage([makeFormPromptBlock(CALL_ID, [{ name: maliciousFieldName, kind: 'secret' }])]);
      const { svc, msgWrite } = makeService(msg, defaultConversation());

      await svc.create(ORG_ID, FLOW_ID, 'user-1', {
        ...validBody,
        fieldName: maliciousFieldName,
      });

      // The field name must appear as a bound parameter value, not in any raw SQL string.
      expect(msgWrite._qb._params).toMatchObject({ fieldName: maliciousFieldName });
      // execute() must have been called (the write completed without SQL error).
      expect(msgWrite._qb.execute).toHaveBeenCalled();
      // The set() call must use a parameterized expression (:fieldName), never
      // the raw malicious string concatenated into SQL.
      const setArg = (msgWrite._qb.set.mock.calls[0] as [Record<string, unknown>])[0];
      const blocksExpr = (setArg['blocks'] as () => string)();
      expect(blocksExpr).toContain(':fieldName');
      expect(blocksExpr).not.toContain(maliciousFieldName);
    });
  });

  describe('field validation', () => {
    it('throws BadRequestException when fieldName does not exist in the form descriptor', async () => {
      const { svc } = makeService(defaultMessage(), defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', { ...validBody, fieldName: 'nonExistentField' })).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when fieldName exists but is kind "text" (not secret)', async () => {
      const msg = defaultMessage([
        makeFormPromptBlock(CALL_ID, [
          { name: 'apiKey', kind: 'secret' },
          { name: 'username', kind: 'text' },
        ]),
      ]);
      const { svc } = makeService(msg, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', { ...validBody, fieldName: 'username' })).rejects.toThrow(BadRequestException);
    });

    it('does NOT call secretRefs.createFromForm when validation fails', async () => {
      const { svc, secretRefs } = makeService(null, defaultConversation());
      await expect(svc.create(ORG_ID, FLOW_ID, 'user-1', validBody)).rejects.toThrow();
      expect(secretRefs.createFromForm).not.toHaveBeenCalled();
    });
  });
});

// ─── No-leak invariant ───────────────────────────────────────────────────────

/**
 * Pin the no-leak invariant: secret value must never appear in any Logger
 * output during request handling.
 *
 * Why: NestJS's default Logger doesn't auto-log request bodies, but if someone
 * later adds pino-http/morgan with body logging enabled, this test will fail
 * and surface the issue before it reaches production.
 */
describe('SecretFromFormService — no-leak invariant', () => {
  const SENTINEL = 'TEST_SECRET_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  it('secret value does not appear in any Logger output during create()', async () => {
    const capturedLogArgs: string[] = [];

    // Spy on all Logger output methods
    const spyMethods: Array<jest.SpyInstance> = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation((...args) => {
        capturedLogArgs.push(JSON.stringify(args));
      }),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args) => {
        capturedLogArgs.push(JSON.stringify(args));
      }),
      jest.spyOn(Logger.prototype, 'error').mockImplementation((...args) => {
        capturedLogArgs.push(JSON.stringify(args));
      }),
      jest.spyOn(Logger.prototype, 'verbose').mockImplementation((...args) => {
        capturedLogArgs.push(JSON.stringify(args));
      }),
      jest.spyOn(Logger.prototype, 'debug').mockImplementation((...args) => {
        capturedLogArgs.push(JSON.stringify(args));
      }),
    ];
    // Also spy on process.stdout/stderr writes
    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      capturedLogArgs.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      capturedLogArgs.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });

    try {
      const { svc } = makeService(defaultMessage(), defaultConversation());
      await svc.create(ORG_ID, FLOW_ID, 'user-1', {
        ...validBody,
        secretValue: SENTINEL,
      });
    } finally {
      for (const spy of spyMethods) spy.mockRestore();
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    const allOutput = capturedLogArgs.join('\n');
    expect(allOutput).not.toContain(SENTINEL);
  });
});
