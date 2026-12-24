import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { SecretRef } from '@kineticflux/shared-dto';
import type { EntityManager } from 'typeorm';
import { CONNECTOR_HOST_NOT_ALLOWED } from '../../connectors/services/credentialSsrfGuard.service.js';
import { isForAnyUse } from '../../secretRefs/secretRefNames.js';
import { classifyPublicUrl } from '../../shared/network/classifyPublicUrl.js';

/**
 * Whether the address that a flow tells of the end of its runs may be stored (svc-122-05). It is
 * checked again before each message, so one that DNS cannot say anything about just now is taken.
 */
export async function assertWebhookAddress(webhookUrl: string, classify: (url: string) => ReturnType<typeof classifyPublicUrl> = classifyPublicUrl): Promise<void> {
  const target = await classify(webhookUrl);
  if (target === 'blocked') throw new BadRequestException({ code: CONNECTOR_HOST_NOT_ALLOWED, message: 'webhookUrl must be a public https address' });
  if (target === 'unresolvable') throw new BadRequestException({ code: 'WEBHOOK_HOST_NOT_FOUND', message: 'The host of webhookUrl does not exist. Check the address.' });
}

/**
 * The messages can only be signed with a secret of the organization that a person made: not with the
 * credentials of a connection. The lock holds up whoever deletes it until the flow has it.
 */
export async function assertWebhookSecret(em: EntityManager, organizationId: string, secretRefId: string): Promise<void> {
  const secret = await em.findOne(SecretRef, { where: { secretRefId, organizationId, isActive: true }, lock: { mode: 'pessimistic_read' } });
  if (!secret || !isForAnyUse(secret)) throw new UnprocessableEntityException({ code: 'WEBHOOK_SECRET_NOT_USABLE', message: 'webhookSecretRefId is not a secret of this organization that a flow can use' });
}
