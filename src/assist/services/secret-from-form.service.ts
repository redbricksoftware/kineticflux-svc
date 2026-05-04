import { Inject, Injectable } from '@nestjs/common';
import { SecretFromFormDTO } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { ASSIST_EVENTS } from '../events/assist.events';

/**
 * Frontend-direct secret intake. Plaintext arrives over an explicitly
 * non-logged channel — svc uses NestJS's default Logger which never auto-logs
 * request bodies — is encrypted at rest by SecretRefsService / Vault, and
 * only the resolved `variableName` (e.g. `KF_VAR_*`) flows back to the caller.
 * The plaintext is NEVER logged, returned, or sent to the LLM. If a request-
 * logging middleware is added later (pino, morgan, etc.) it MUST redact
 * `req.body.secretValue` paths.
 */
interface SecretRefsServiceLike {
  createFromForm: (
    orgId: string,
    flowId: string,
    actorUserId: string,
    plaintext: string,
    displayName?: string,
  ) => Promise<{ variableName: string; secretRefId: string }>;
}

@Injectable()
export class SecretFromFormService {
  constructor(
    @Inject('SecretRefsService') private readonly secretRefs: SecretRefsServiceLike,
    private readonly events: KFEventEmitterV2,
  ) {}

  async create(
    orgId: string,
    flowId: string,
    actorUserId: string,
    body: SecretFromFormDTO,
  ): Promise<{ variableName: string }> {
    const { variableName, secretRefId } = await this.secretRefs.createFromForm(
      orgId,
      flowId,
      actorUserId,
      body.secretValue,
      body.displayName,
    );
    this.events.emit(ASSIST_EVENTS.SECRET_CREATED_FROM_FORM, {
      secretRefId,
      organizationId: orgId,
      flowId,
      actorUserId,
    });
    return { variableName };
  }
}
