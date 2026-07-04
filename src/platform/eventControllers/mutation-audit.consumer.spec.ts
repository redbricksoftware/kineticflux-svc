import { Repository } from 'typeorm';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { MutationAuditConsumer } from './mutation-audit.consumer.js';
import { withImpersonationContext } from '../helpers/impersonationContext.als.js';

const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const RUN_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TRIGGER_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const SECRET_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const CONNECTOR_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const ACTOR_ID = '11111111-1111-1111-1111-111111111111';
const ALERT_ID = '22222222-2222-2222-2222-222222222222';
const QUOTE_ID = '33333333-3333-3333-3333-333333333333';

function build() {
  const save = jest.fn() as jest.Mock<Promise<void>, [Partial<PlatformAuditLog>]>;
  save.mockResolvedValue(undefined);
  const auditWrite = { save };
  const consumer = new MutationAuditConsumer(auditWrite as unknown as Repository<PlatformAuditLog>);
  return { consumer, auditWrite };
}

function saved(auditWrite: { save: jest.Mock<Promise<void>, [Partial<PlatformAuditLog>]> }) {
  expect(auditWrite.save).toHaveBeenCalledTimes(1);
  return auditWrite.save.mock.calls[0][0];
}

describe('MutationAuditConsumer', () => {
  // ─── flow.* ─────────────────────────────────────────────────────────────────

  describe('flow.created', () => {
    it('maps payload → PlatformAuditLog row with actorUserId from createdBy', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, createdBy: ACTOR_ID, basedOnTemplateId: null });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('flow');
      expect(row.targetResourceId).toBe(FLOW_ID);
    });

    it('swallows DB errors without throwing', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('db down'));
      await expect(consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, createdBy: ACTOR_ID })).resolves.toBeUndefined();
    });
  });

  describe('flow.updated', () => {
    it('maps actorUserId and org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowUpdated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  describe('flow.draft.updated', () => {
    it('includes flowVersionId + versionNumber in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowDraftUpdated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID, flowVersionId: 'vId', versionNumber: 3 });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.draft.updated');
      expect(row.metadata).toMatchObject({ flowVersionId: 'vId', versionNumber: 3 });
    });
  });

  describe('flow.published', () => {
    it('writes action flow.published with version metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowPublished({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID, flowVersionId: 'vId', versionNumber: 2 });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.published');
      expect(row.metadata).toMatchObject({ flowVersionId: 'vId', versionNumber: 2 });
    });
  });

  describe('flow.reverted', () => {
    it('captures from/to version IDs in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowReverted({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID, fromVersionId: 'v1', toVersionId: 'v2', versionNumber: 1 });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.reverted');
      expect(row.metadata).toMatchObject({ fromVersionId: 'v1', toVersionId: 'v2' });
    });
  });

  describe('flow.disabled', () => {
    it('writes action flow.disabled', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowDisabled({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.disabled');
      expect(row.targetResourceId).toBe(FLOW_ID);
    });
  });

  describe('flow.enabled', () => {
    it('writes action flow.enabled', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowEnabled({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.enabled');
    });
  });

  describe('flow.deleted', () => {
    it('captures deletedAt in metadata', async () => {
      const { consumer, auditWrite } = build();
      const deletedAt = new Date().toISOString();
      await consumer.onFlowDeleted({ organizationId: ORG_A, flowId: FLOW_ID, deletedByUserId: ACTOR_ID, deletedAt });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.deleted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.metadata).toMatchObject({ deletedAt });
    });
  });

  describe('flow_secret_binding.created', () => {
    it('captures secretRefId + nodeId + fieldPath in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowSecretBindingCreated({ organizationId: ORG_A, flowId: FLOW_ID, secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b' });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow_secret_binding.created');
      expect(row.metadata).toMatchObject({ secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b' });
    });
  });

  describe('flow_secret_binding.deleted', () => {
    it('maps correctly', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowSecretBindingDeleted({ organizationId: ORG_A, flowId: FLOW_ID, secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b' });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow_secret_binding.deleted');
    });
  });

  // ─── connector_instance.* ───────────────────────────────────────────────────

  describe('connector_instance.created (main)', () => {
    it('maps connectorInstanceId + org + actorUserId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onConnectorInstanceCreated({ organizationId: ORG_A, connectorInstanceId: CONNECTOR_ID, actorUserId: ACTOR_ID, connectorId: 'c1', name: 'Slack' });
      const row = saved(auditWrite);
      expect(row.action).toBe('connector_instance.created');
      expect(row.targetResourceId).toBe(CONNECTOR_ID);
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  describe('connector_instance.updated', () => {
    it('writes action and org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onConnectorInstanceUpdated({ organizationId: ORG_A, connectorInstanceId: CONNECTOR_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('connector_instance.updated');
    });
  });

  describe('connector_instance.deleted', () => {
    it('writes action and org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onConnectorInstanceDeleted({ organizationId: ORG_A, connectorInstanceId: CONNECTOR_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('connector_instance.deleted');
    });
  });

  // ─── trigger.* ──────────────────────────────────────────────────────────────

  describe('trigger.created', () => {
    it('maps triggerId, org, and actorUserId from payload', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerCreated({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('trigger.created');
      expect(row.targetResourceId).toBe(TRIGGER_ID);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.actorUserId).toBe(ACTOR_ID);
    });

    it('falls back to SYSTEM sentinel when actorUserId is absent', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerCreated({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('trigger.updated', () => {
    it('writes trigger.updated with actorUserId from payload', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerUpdated({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('trigger.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
    });

    it('falls back to SYSTEM sentinel when actorUserId is absent', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerUpdated({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('trigger.deleted', () => {
    it('writes trigger.deleted with actorUserId from payload', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerDeleted({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('trigger.deleted');
      expect(row.actorUserId).toBe(ACTOR_ID);
    });

    it('falls back to SYSTEM sentinel when actorUserId is absent', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerDeleted({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('trigger.disabled', () => {
    it('captures reason in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerDisabled({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, reason: 'flow_deleted' });
      const row = saved(auditWrite);
      expect(row.action).toBe('trigger.disabled');
      expect(row.metadata).toMatchObject({ reason: 'flow_deleted' });
    });
  });

  // ─── secretref.* ────────────────────────────────────────────────────────────

  describe('secretref.created', () => {
    it('maps secretRefId and org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefCreated({ organizationId: ORG_A, secretRefId: SECRET_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('secretref.created');
      expect(row.targetResourceId).toBe(SECRET_ID);
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  describe('secretref.updated', () => {
    it('writes secretref.updated', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefUpdated({ organizationId: ORG_A, secretRefId: SECRET_ID });
      expect(saved(auditWrite).action).toBe('secretref.updated');
    });
  });

  describe('secretref.deleted', () => {
    it('captures hardDeleted in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefDeleted({ organizationId: ORG_A, secretRefId: SECRET_ID, hardDeleted: true });
      const row = saved(auditWrite);
      expect(row.action).toBe('secretref.deleted');
      expect(row.metadata).toMatchObject({ hardDeleted: true });
    });
  });

  // ─── run.* ──────────────────────────────────────────────────────────────────

  describe('run.enqueued', () => {
    it('maps flowRunId, org, and mode in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, flowVersionId: 'v1', mode: 'FULL' });
      const row = saved(auditWrite);
      expect(row.action).toBe('run.enqueued');
      expect(row.targetResourceId).toBe(RUN_ID);
      expect(row.targetResourceType).toBe('flow_run');
      expect(row.metadata).toMatchObject({ mode: 'FULL' });
    });
  });

  describe('run.partial_enqueued', () => {
    it('captures targetVertexId in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunPartialEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, targetVertexId: 'vx1' });
      const row = saved(auditWrite);
      expect(row.action).toBe('run.partial_enqueued');
      expect(row.metadata).toMatchObject({ targetVertexId: 'vx1' });
    });
  });

  describe('run.cancelled', () => {
    it('writes run.cancelled', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunCancelled({ organizationId: ORG_A, flowRunId: RUN_ID, flowId: FLOW_ID, flowName: 'Test Flow', errorType: null, errorMessage: null });
      const row = saved(auditWrite);
      expect(row.action).toBe('run.cancelled');
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  // ─── step_trace.* ───────────────────────────────────────────────────────────

  describe('step_trace.flushed', () => {
    it('writes SYSTEM actorUserId, resourceType run_artifact, resourceId = runId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onStepTraceFlushed({
        runId: RUN_ID,
        organizationId: ORG_A,
        flowId: FLOW_ID,
        blockCount: 12,
        sizeBytes: 4096,
      });
      const row = saved(auditWrite);
      expect(row.action).toBe('step_trace.flushed');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.actorRole).toBe('SUPER_ADMIN');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('run_artifact');
      expect(row.targetResourceId).toBe(RUN_ID);
      expect(row.metadata).toMatchObject({ blockCount: 12, sizeBytes: 4096, flowId: FLOW_ID });
    });

    it('swallows DB errors without throwing', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('db down'));
      await expect(consumer.onStepTraceFlushed({ runId: RUN_ID, organizationId: ORG_A, flowId: FLOW_ID, blockCount: 1, sizeBytes: 100 })).resolves.toBeUndefined();
    });
  });

  // ─── alert.* ────────────────────────────────────────────────────────────────

  describe('alert.created', () => {
    it('captures kind, severity, source in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAlertCreated({ organizationId: ORG_A, alertId: ALERT_ID, kind: 'RUN_FAILED', severity: 'ERROR', source: 'FLOW', sourceId: FLOW_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('alert.created');
      expect(row.targetResourceId).toBe(ALERT_ID);
      expect(row.metadata).toMatchObject({ kind: 'RUN_FAILED', severity: 'ERROR' });
    });
  });

  describe('alert.merged', () => {
    it('captures count in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAlertMerged({ organizationId: ORG_A, alertId: ALERT_ID, kind: 'RUN_FAILED', count: 5 });
      const row = saved(auditWrite);
      expect(row.action).toBe('alert.merged');
      expect(row.metadata).toMatchObject({ count: 5 });
    });
  });

  describe('alert.resolved', () => {
    it('captures via in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAlertResolved({ organizationId: ORG_A, alertId: ALERT_ID, kind: 'RUN_FAILED', via: 'RECOVERY', recoveryAlertId: ALERT_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('alert.resolved');
      expect(row.metadata).toMatchObject({ via: 'RECOVERY' });
    });
  });

  // ─── pro_service_quote.* ────────────────────────────────────────────────────

  describe('pro_service_quote.submitted', () => {
    it('maps quoteId and org, actorUserId from requesterUserId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onProServiceQuoteSubmitted({ organizationId: ORG_A, quoteId: QUOTE_ID, requesterUserId: ACTOR_ID, flowId: FLOW_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('pro_service_quote.submitted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetResourceId).toBe(QUOTE_ID);
    });
  });

  describe('pro_service_quote.closed', () => {
    it('captures closeReason in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onProServiceQuoteClosed({ organizationId: ORG_A, quoteId: QUOTE_ID, actorUserId: ACTOR_ID, closeReason: 'CANCELLED', closedByUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('pro_service_quote.closed');
      expect(row.metadata).toMatchObject({ closeReason: 'CANCELLED' });
    });
  });

  describe('pro_service_quote.notes_updated', () => {
    it('captures field in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onProServiceQuoteNotesUpdated({ organizationId: ORG_A, quoteId: QUOTE_ID, actorUserId: ACTOR_ID, field: 'orgNotes' });
      const row = saved(auditWrite);
      expect(row.action).toBe('pro_service_quote.notes_updated');
      expect(row.metadata).toMatchObject({ field: 'orgNotes' });
    });
  });

  describe('pro_service_quote.in_progress', () => {
    it('captures assignedAdminUserId in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onProServiceQuoteInProgress({ organizationId: ORG_A, quoteId: QUOTE_ID, actorUserId: ACTOR_ID, assignedAdminUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('pro_service_quote.in_progress');
    });
  });

  describe('pro_service_quote.assigned', () => {
    it('writes pro_service_quote.assigned', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onProServiceQuoteAssigned({ organizationId: ORG_A, quoteId: QUOTE_ID, actorUserId: ACTOR_ID, assignedAdminUserId: ACTOR_ID });
      expect(saved(auditWrite).action).toBe('pro_service_quote.assigned');
    });
  });

  // ─── token_webhook.* ────────────────────────────────────────────────────────

  describe('token_webhook.alert.received', () => {
    it('uses SYSTEM actorUserId + captures threshold fields in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenWebhookAlertReceived({ organizationId: ORG_A, periodType: 'MONTHLY', thresholdKind: 'SOFT', currentCents: 500, capCents: 1000 });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_webhook.alert.received');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.metadata).toMatchObject({ periodType: 'MONTHLY', thresholdKind: 'SOFT' });
    });
  });

  describe('token_webhook.billing.received', () => {
    it('uses SYSTEM actorUserId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenWebhookBillingReceived({ organizationId: ORG_A, currency: 'USD', period: '2026-05', totalCents: 999 });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_webhook.billing.received');
      expect(row.actorUserId).toBe(SYSTEM_USER);
    });
  });

  // ─── token_svc.* ────────────────────────────────────────────────────────────

  describe('token_svc.org.created', () => {
    it('uses SYSTEM actorUserId, maps orgId as both targetOrgId + targetResourceId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcOrgCreated({ orgId: ORG_A, name: 'Acme' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.org.created');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.metadata).toMatchObject({ name: 'Acme' });
    });
  });

  describe('token_svc.api_key.issued', () => {
    it('captures keyPrefix in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcApiKeyIssued({ orgId: ORG_A, keyId: 'k1', keyPrefix: 'kf_' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.api_key.issued');
      expect(row.metadata).toMatchObject({ keyPrefix: 'kf_' });
    });
  });

  describe('token_svc.llm.created', () => {
    it('writes NULL targetOrgId (global entity)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcLlmCreated({ llmId: 'l1', slug: 'anthropic' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.llm.created');
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ slug: 'anthropic' });
    });
  });

  describe('token_svc.model.created', () => {
    it('writes NULL targetOrgId + captures llmId + slug in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcModelCreated({ modelId: 'm1', llmId: 'l1', slug: 'claude-3' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.model.created');
      expect(row.targetOrgId).toBeNull();
    });
  });

  describe('token_svc.billing_export.triggered', () => {
    it('captures period and runId in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcBillingExportTriggered({ orgId: ORG_A, period: '2026-04', runId: 'r1' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.billing_export.triggered');
      expect(row.metadata).toMatchObject({ period: '2026-04', runId: 'r1' });
    });
  });

  // ─── componentaimetadata.* ──────────────────────────────────────────────────

  describe('componentaimetadata.upserted', () => {
    it('writes NULL targetOrgId (global entity) + sources in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onComponentAiMetadataUpserted({ componentId: 'comp1', actorUserId: ACTOR_ID, summarySource: 'AI', notesSource: 'MANUAL' });
      const row = saved(auditWrite);
      expect(row.action).toBe('componentaimetadata.upserted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ summarySource: 'AI', notesSource: 'MANUAL' });
    });
  });

  describe('componentaimetadata.removed', () => {
    it('writes NULL targetOrgId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onComponentAiMetadataRemoved({ componentId: 'comp1', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('componentaimetadata.removed');
      expect(row.targetOrgId).toBeNull();
    });
  });

  // ─── assist.* ───────────────────────────────────────────────────────────────

  describe('assist.conversation.created', () => {
    it('maps conversationId and flowId in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistConversationCreated({ organizationId: ORG_A, conversationId: 'cv1', flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.conversation.created');
      expect(row.targetResourceId).toBe('cv1');
      expect(row.metadata).toMatchObject({ flowId: FLOW_ID });
    });
  });

  describe('assist.conversation.reset', () => {
    it('writes assist.conversation.reset', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistConversationReset({ organizationId: ORG_A, conversationId: 'cv1', flowId: FLOW_ID, actorUserId: ACTOR_ID });
      expect(saved(auditWrite).action).toBe('assist.conversation.reset');
    });
  });

  describe('assist.message.created', () => {
    it('captures messageId and role in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistMessageCreated({ organizationId: ORG_A, conversationId: 'cv1', messageId: 'msg1', role: 'user' });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.message.created');
      expect(row.metadata).toMatchObject({ messageId: 'msg1', role: 'user' });
    });
  });

  describe('assist.message.completed', () => {
    it('captures token counts and costUsd in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistMessageCompleted({ organizationId: ORG_A, messageId: 'msg1', inputTokens: 100, outputTokens: 50, costUsd: 0.002, modelId: 'claude-3' });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.message.completed');
      expect(row.metadata).toMatchObject({ inputTokens: 100, outputTokens: 50, costUsd: 0.002 });
    });
  });

  describe('assist.flow.mutated', () => {
    it('captures vertexCount + edgeCount in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistFlowMutated({ organizationId: ORG_A, flowId: FLOW_ID, conversationId: 'cv1', vertexCount: 5, edgeCount: 4 });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.flow.mutated');
      expect(row.metadata).toMatchObject({ vertexCount: 5, edgeCount: 4 });
    });
  });

  describe('assist.flow.reverted (FU-9)', () => {
    it('records a distinct revert action attributed to the real actor (not assist.flow.mutated, not the SYSTEM sentinel)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistFlowReverted({ organizationId: ORG_A, flowId: FLOW_ID, conversationId: 'cv1', actorUserId: ACTOR_ID, vertexCount: 0, edgeCount: 0 });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.flow.reverted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetResourceType).toBe('flow');
      expect(row.targetResourceId).toBe(FLOW_ID);
      expect(row.metadata).toMatchObject({ conversationId: 'cv1', vertexCount: 0, edgeCount: 0 });
    });
  });

  describe('assist.secret.created_from_form', () => {
    it('maps secretRefId + flowId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistSecretCreatedFromForm({ organizationId: ORG_A, secretRefId: SECRET_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.secret.created_from_form');
      expect(row.targetResourceId).toBe(SECRET_ID);
    });
  });

  describe('assist.platform_config.updated', () => {
    it('writes NULL targetOrgId, captures rotatedKey in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistPlatformConfigUpdated({ assistPlatformConfigId: 'apc1', provider: 'anthropic', modelId: 'claude-3', rotatedKey: true, updatedByUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.platform_config.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ rotatedKey: true });
    });
  });

  describe('assist.org_config.updated', () => {
    it('maps org + actorUserId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistOrgConfigUpdated({ organizationId: ORG_A, provider: 'openai', modelId: 'gpt-4', rotatedKey: false, updatedByUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.org_config.updated');
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  describe('assist.mode.changed', () => {
    it('captures from/to in metadata, reads orgId from orgId field', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistModeChanged({ orgId: ORG_A, from: 'DISABLED', to: 'ENABLED', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.mode.changed');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceId).toBe(ORG_A);
      expect(row.metadata).toMatchObject({ from: 'DISABLED', to: 'ENABLED' });
    });

    it('SVC-BUG-012: coerces a non-string orgId to null (not a raw non-string into a UUID column)', async () => {
      const { consumer, auditWrite } = build();
      // A malformed payload with a numeric orgId must route through asStringOrNull like
      // every other handler, yielding null rather than a number that would DB-error and
      // drop the audit row silently.
      await consumer.onAssistModeChanged({ orgId: 12345, from: 'DISABLED', to: 'ENABLED', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceId).toBeNull();
    });
  });

  // ─── mcp.tool.invoked ───────────────────────────────────────────────────────

  describe('mcp.tool.invoked', () => {
    it('maps userId as actorUserId + toolName/outcome in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onMcpToolInvoked({ organizationId: ORG_A, userId: ACTOR_ID, toolName: 'list_flows', outcome: 'success', durationMs: 42 });
      const row = saved(auditWrite);
      expect(row.action).toBe('mcp.tool.invoked');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.metadata).toMatchObject({ toolName: 'list_flows', outcome: 'success', durationMs: 42 });
    });

    it('falls back to SYSTEM actorUserId when userId is absent', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onMcpToolInvoked({ organizationId: ORG_A, toolName: 'list_flows', outcome: 'forbidden', durationMs: 1 });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  // ─── actor resolution precedence ────────────────────────────────────────────

  describe('actor resolution', () => {
    it('prefers actorUserId over other fields', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowUpdated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID, userId: 'other', createdBy: 'another' });
      expect(saved(auditWrite).actorUserId).toBe(ACTOR_ID);
    });

    it('falls back to SYSTEM_USER when no actor field present', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, flowVersionId: 'v1', mode: 'FULL' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  // ─── actorRole resolution ─────────────────────────────────────────────────────

  describe('actorRole resolution', () => {
    it('records the actor real role from the event payload', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID, actorRole: 'ORG_EDITOR' });
      expect(saved(auditWrite).actorRole).toBe('ORG_EDITOR');
    });

    it('falls back to UNKNOWN when a real actor is present but no role is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      expect(saved(auditWrite).actorRole).toBe('UNKNOWN');
    });

    it('falls back to the SYSTEM sentinel role when there is no actor at all', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, flowVersionId: 'v1', mode: 'FULL' });
      expect(saved(auditWrite).actorRole).toBe('SUPER_ADMIN');
    });
  });

  // ─── error swallowing ────────────────────────────────────────────────────────

  describe('error handling', () => {
    it('does not propagate DB failures to the caller', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('constraint violation'));
      await expect(consumer.onConnectorInstanceCreated({ organizationId: ORG_A, connectorInstanceId: CONNECTOR_ID, actorUserId: ACTOR_ID })).resolves.toBeUndefined();
    });
  });

  // ─── impersonation session threading (svc-25-F1) ────────────────────────────

  describe('impersonationSessionId', () => {
    it('writes impersonationSessionId from the ALS context when a platform admin is impersonating', async () => {
      const { consumer, auditWrite } = build();
      const ctx = { sessionId: 'sess-xyz', adminUserId: 'admin-1', effectiveUserId: ACTOR_ID, effectiveOrgId: ORG_A };

      await withImpersonationContext(ctx, () => consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID }));

      const row = saved(auditWrite);
      expect(row.impersonationSessionId).toBe('sess-xyz');
    });

    it('writes impersonationSessionId = null when no impersonation is active', async () => {
      const { consumer, auditWrite } = build();
      // Called outside any ALS scope — no impersonation.
      await consumer.onFlowCreated({ organizationId: ORG_A, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.impersonationSessionId).toBeNull();
    });
  });
});
