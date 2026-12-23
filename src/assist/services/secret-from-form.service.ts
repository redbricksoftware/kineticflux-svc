import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SecretFromFormDTO } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { AssistMessage } from '../entities/assist-message.entity.js';

/**
 * Frontend-direct secret intake. Plaintext arrives over an explicitly
 * non-logged channel — svc uses @kineticflux/logger, which never auto-logs
 * request bodies — is encrypted at rest by SecretRefsService / Vault, and
 * only the resolved `variableName` (e.g. `KF_VAR_*`) flows back to the caller.
 * The plaintext is NEVER logged, returned, or sent to the LLM. If a request-
 * logging middleware is added later (pino, morgan, etc.) it MUST redact
 * `req.body.secretValue` paths.
 */
interface SecretRefsServiceLike {
  createFromForm: (orgId: string, flowId: string, actorUserId: string, plaintext: string, displayName?: string) => Promise<{ variableName: string; secretRefId: string; valueVersion: number }>;
}

@Injectable()
export class SecretFromFormService {
  constructor(
    @Inject('SecretRefsService') private readonly secretRefs: SecretRefsServiceLike,
    private readonly events: KFEventEmitterV2,
    @InjectRepository(AssistMessage, 'read') private readonly msgRepoRead: Repository<AssistMessage>,
    @InjectRepository(AssistConversation, 'read') private readonly convRepoRead: Repository<AssistConversation>,
    @InjectRepository(AssistMessage) private readonly msgRepoWrite: Repository<AssistMessage>,
  ) {}

  async create(orgId: string, flowId: string, actorUserId: string, body: SecretFromFormDTO): Promise<{ variableName: string }> {
    // 1. Verify the message exists and belongs to this org.
    const message = await this.msgRepoRead.findOne({
      where: { id: body.messageId, organizationId: orgId },
    });
    if (!message) {
      throw new NotFoundException('message not found');
    }

    // 2. Verify the message belongs to a conversation whose flowId matches.
    const conversation = await this.convRepoRead.findOne({
      where: { id: message.conversationId, organizationId: orgId, flowId },
    });
    if (!conversation) {
      throw new NotFoundException('message does not belong to this flow');
    }

    // 3. Verify the message contains a form-prompt block with the given callId.
    const formPromptBlock = message.blocks.find((b) => b.kind === 'form-prompt' && (b as { kind: 'form-prompt'; callId: string }).callId === body.callId) as
      { kind: 'form-prompt'; callId: string; form: { fields: Array<{ name: string; kind: string }> } } | undefined;
    if (!formPromptBlock) {
      throw new NotFoundException('form-prompt block not found for the given callId');
    }

    // 4. Idempotency / replay guard, keyed on (callId, fieldName).
    //
    // svc-37-F2: a single form (one callId) can carry multiple secret fields —
    // the ADP credentials form has four. The frontend POSTs each secret field as
    // its own request sharing the callId, and retries / page reloads re-POST
    // fields that already saved. To make the form un-wedgeable we return the
    // existing reference idempotently instead of 409'ing.
    //
    // The durable form-submission block (step 6) stores the field's variableName
    // in its `values` map. If a block for this (callId, fieldName) exists AND
    // carries a usable ref, return it — no re-mint, the incoming secretValue is
    // ignored (secrets are write-once per callId). Legacy blocks written before
    // this change stored the literal '[redacted]' placeholder and carry no
    // recoverable ref → 409 as before, so a pre-change half-submitted form is
    // restarted rather than silently minting a duplicate secret.
    const priorSubmission = message.blocks.find(
      (b) => b.kind === 'form-submission' && (b as { kind: 'form-submission'; callId: string }).callId === body.callId && Object.prototype.hasOwnProperty.call((b as { values?: Record<string, unknown> }).values ?? {}, body.fieldName),
    ) as { values?: Record<string, unknown> } | undefined;
    if (priorSubmission) {
      const priorRef = priorSubmission.values?.[body.fieldName];
      if (typeof priorRef === 'string' && priorRef.length > 0 && priorRef !== '[redacted]') {
        return { variableName: priorRef };
      }
      throw new ConflictException('this field has already been submitted for this callId');
    }

    // 5. Validate that fieldName exists in the form descriptor and is kind: 'secret'.
    const field = formPromptBlock.form.fields.find((f) => f.name === body.fieldName);
    if (!field) {
      throw new BadRequestException(`fieldName '${body.fieldName}' does not exist in the form descriptor`);
    }
    if (field.kind !== 'secret') {
      throw new BadRequestException(`fieldName '${body.fieldName}' is kind '${field.kind}', not 'secret'`);
    }

    const { variableName, secretRefId, valueVersion } = await this.secretRefs.createFromForm(orgId, flowId, actorUserId, body.secretValue, body.displayName);

    // 6. svc-37-F1: persist a form-submission block so the replay guard is
    //    durable — a second POST with the same (messageId, callId, fieldName)
    //    will find this block and idempotently return the stored variableName
    //    (step 4) instead of re-minting. We append inside an atomic update
    //    expression to minimise race risk.
    //
    //    `enteredByUserId` lets this person use the secret for a connection
    //    without SECRET_MANAGE, as long as it has the value that they typed: see hasEntered.
    //
    //    SB-6: callId, fieldName, and variableName are bound as query
    //    parameters, never interpolated, to prevent SQL injection via a
    //    prompt-injected field name.
    //
    //    The WHERE clause MUST carry an organizationId predicate: assist_messages
    //    is tenant-scoped, so a PK-only WHERE trips the dev MissingOrgFilterError
    //    guard and rejects the UPDATE. That would 500 the endpoint *after* the
    //    secret was minted (step 5), leaving the request_user_input tool_use
    //    without its form-submission tool_result and wedging the conversation on
    //    the next LLM turn. orgId is verified-owning (step 1) so this is also
    //    defense-in-depth in prod where the guard is a no-op.
    await this.msgRepoWrite
      .createQueryBuilder()
      .update(AssistMessage)
      .set({
        blocks: () =>
          `blocks || jsonb_build_array(jsonb_build_object('kind', 'form-submission', 'callId', :callId::text, 'enteredByUserId', :actorUserId::text, 'secretRefId', :secretRefId::text, 'valueVersion', :valueVersion::integer, 'values', jsonb_build_object(:fieldName::text, :variableName::text)))`,
      })
      .where('id = :id', { id: message.id })
      .andWhere('"organizationId" = :orgId', { orgId })
      .setParameters({ callId: body.callId, fieldName: body.fieldName, variableName, actorUserId, secretRefId, valueVersion })
      .execute();

    this.events.emit(ASSIST_EVENTS.SECRET_CREATED_FROM_FORM, {
      secretRefId,
      organizationId: orgId,
      flowId,
      actorUserId,
    });
    return { variableName };
  }
}
