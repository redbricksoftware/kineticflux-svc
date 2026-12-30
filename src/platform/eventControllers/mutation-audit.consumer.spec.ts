import { Logger } from '@nestjs/common';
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
const MCP_SERVER_ID = '44444444-4444-4444-4444-444444444444';
// OAuth client ids are `client_<32hex>` strings, NOT uuids — see OAuthClient.clientId.
const OAUTH_CLIENT_ID = 'client_0123456789abcdef0123456789abcdef';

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
    it('captures secretRefId + nodeId + fieldPath + flowVersionId in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowSecretBindingCreated({ organizationId: ORG_A, flowId: FLOW_ID, secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b', flowVersionId: 'v-1' });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow_secret_binding.created');
      // DTO-ARCH-002: bindings are version-scoped, so the audit row must record
      // WHICH version's binding set changed — a draft-only change and a
      // published-version change are materially different events.
      expect(row.metadata).toMatchObject({ secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b', flowVersionId: 'v-1' });
    });

    it('records flowVersionId as null when the payload omits it', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowSecretBindingCreated({ organizationId: ORG_A, flowId: FLOW_ID, secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b' });
      expect(saved(auditWrite).metadata).toMatchObject({ flowVersionId: null });
    });
  });

  describe('flow_secret_binding.deleted', () => {
    it('maps correctly and carries the version the binding left', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowSecretBindingDeleted({ organizationId: ORG_A, flowId: FLOW_ID, secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b', flowVersionId: 'v-2' });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow_secret_binding.deleted');
      expect(row.metadata).toMatchObject({ secretRefId: SECRET_ID, nodeId: 'n1', fieldPath: 'a.b', flowVersionId: 'v-2' });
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

  // ─── connector_app.* ────────────────────────────────────────────────────────

  describe('connector_app.updated', () => {
    it('records the vendor and the changed field NAMES, with no owning org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onConnectorAppUpdated({ vendor: 'zendesk', changedFields: ['clientId', 'clientSecret'], actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('connector_app.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      // A connector OAuth app is platform-scoped — no organizationId exists.
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceType).toBe('connector_app');
      expect(row.targetResourceId).toBe('zendesk');
      expect(row.metadata).toEqual({ changedFields: ['clientId', 'clientSecret'] });
    });

    it('swallows DB errors without throwing', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('db down'));
      await expect(consumer.onConnectorAppUpdated({ vendor: 'zendesk', changedFields: ['clientSecret'], actorUserId: ACTOR_ID })).resolves.toBeUndefined();
    });
  });

  describe('connector_app.deleted', () => {
    it('records the vendor and actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onConnectorAppDeleted({ vendor: 'monday', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('connector_app.deleted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceType).toBe('connector_app');
      expect(row.targetResourceId).toBe('monday');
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

  describe('trigger.signing_secret_set (HIGH-1)', () => {
    it('writes its own action — not folded into trigger.updated', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerSigningSecretSet({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('trigger.signing_secret_set');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetResourceId).toBe(TRIGGER_ID);
      expect(row.targetOrgId).toBe(ORG_A);
    });

    it('records ids only — no secret material reaches the audit row', () => {
      const { consumer, auditWrite } = build();
      return consumer.onTriggerSigningSecretSet({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID, actorUserId: ACTOR_ID }).then(() => {
        expect(JSON.stringify(saved(auditWrite))).not.toContain('whsec');
        expect(saved(auditWrite).metadata).toEqual({ flowId: FLOW_ID });
      });
    });

    it('falls back to SYSTEM sentinel when actorUserId is absent', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTriggerSigningSecretSet({ organizationId: ORG_A, triggerId: TRIGGER_ID, flowId: FLOW_ID });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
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

  describe('an event that does not say who did it (svc-083-01)', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()));
    afterEach(() => warn.mockRestore());
    const secret = { organizationId: ORG_A, secretRefId: SECRET_ID };

    it('is not taken for one of a machine with the highest role, and the first one is logged', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefCreated(secret);
      expect(saved(auditWrite)).toMatchObject({ actorUserId: SYSTEM_USER, actorRole: 'UNKNOWN' });
      await consumer.onSecretRefCreated(secret);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('secretref.created'));
    });

    it('is one of the system if it says that it was nobody, or if only the system sends it', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRunEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, actorUserId: null });
      expect(saved(auditWrite)).toMatchObject({ actorUserId: SYSTEM_USER, actorRole: 'SUPER_ADMIN' });
      auditWrite.save.mockClear();
      await consumer.onAlertCreated({ organizationId: ORG_A, alertId: 'a1' });
      expect(saved(auditWrite)).toMatchObject({ actorUserId: SYSTEM_USER, actorRole: 'SUPER_ADMIN' });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  // ─── secretref.* ────────────────────────────────────────────────────────────

  describe('secretref.created', () => {
    it('maps secretRefId and org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefCreated({ organizationId: ORG_A, secretRefId: SECRET_ID, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row).toMatchObject({ actorUserId: ACTOR_ID, actorRole: 'UNKNOWN' });
      expect(row.action).toBe('secretref.created');
      expect(row.targetResourceId).toBe(SECRET_ID);
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  describe('secretref.updated', () => {
    it('writes secretref.updated', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefUpdated({ organizationId: ORG_A, secretRefId: SECRET_ID, actorUserId: ACTOR_ID });
      expect(saved(auditWrite)).toMatchObject({ action: 'secretref.updated', actorUserId: ACTOR_ID });
    });
  });

  describe('secretref.deleted', () => {
    it('captures hardDeleted in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onSecretRefDeleted({ organizationId: ORG_A, secretRefId: SECRET_ID, hardDeleted: true, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(ACTOR_ID);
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
      await consumer.onRunCancelled({ organizationId: ORG_A, flowRunId: RUN_ID, flowId: FLOW_ID, flowName: 'Test Flow', errorType: null, errorMessage: null, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row).toMatchObject({ action: 'run.cancelled', actorUserId: ACTOR_ID });
      expect(row.targetOrgId).toBe(ORG_A);
    });
  });

  it('keeps the record of files that svc left in the bucket of a customer (svc-945-01)', async () => {
    const { consumer, auditWrite } = build();
    await consumer.onArtifactFilesLeft({ organizationId: ORG_A, connectorInstanceId: 'ci-1', bucket: 'b', endpoint: null, files: 2, bucketKeys: ['x', 'y'], partition: 'run_artifacts_y2026m01' });
    expect(saved(auditWrite)).toMatchObject({
      action: 'artifact.files_left',
      actorUserId: SYSTEM_USER,
      targetOrgId: ORG_A,
      targetResourceId: 'ci-1',
      metadata: { bucket: 'b', files: 2, bucketKeys: ['x', 'y'], partition: 'run_artifacts_y2026m01' },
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
      await consumer.onTokenWebhookAlertReceived({ organizationId: ORG_A, eventType: 'credit.threshold', periodKey: '2026-12', thresholdKind: 'PCT_80', spentCredits: '800', allotmentCredits: '1000' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_webhook.alert.received');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.metadata).toEqual({ eventType: 'credit.threshold', meterSlug: null, periodKey: '2026-12', thresholdKind: 'PCT_80', spentCredits: '800', allotmentCredits: '1000' });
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
  // SVC-SEC-141 (roulette 2026-08-16-admintokensv-1-1): the admin-token-svc
  // proxy now threads the acting admin into every mutation event below, so
  // these handlers resolve the real actor via the shared actor() helper
  // (previously hardcoded SYSTEM_ACTOR_USER_ID/SYSTEM_ACTOR_ROLE). Each also
  // keeps a SYSTEM-fallback case, proving a payload that omits actorUserId
  // (e.g. a future/alternate emitter) still degrades safely.

  describe('token_svc.org.created', () => {
    it('resolves the real actor when the payload carries one, maps orgId as both targetOrgId + targetResourceId', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcOrgCreated({ orgId: ORG_A, name: 'Acme', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.org.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.metadata).toMatchObject({ name: 'Acme' });
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcOrgCreated({ orgId: ORG_A, name: 'Acme' });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.org.updated', () => {
    it('resolves the real actor when the payload carries one', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcOrgUpdated({ orgId: ORG_A, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.org.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBe(ORG_A);
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcOrgUpdated({ orgId: ORG_A });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.api_key.issued', () => {
    it('captures keyPrefix in metadata and resolves the real actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcApiKeyIssued({ orgId: ORG_A, keyId: 'k1', keyPrefix: 'kf_', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.api_key.issued');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.metadata).toMatchObject({ keyPrefix: 'kf_' });
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcApiKeyIssued({ orgId: ORG_A, keyId: 'k1', keyPrefix: 'kf_' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.api_key.revoked', () => {
    it('resolves the real actor when the payload carries one', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcApiKeyRevoked({ orgId: ORG_A, keyId: 'k1', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.api_key.revoked');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetResourceId).toBe('k1');
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcApiKeyRevoked({ orgId: ORG_A, keyId: 'k1' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.webhooks.updated', () => {
    it('resolves the real actor when the payload carries one', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcWebhooksUpdated({ orgId: ORG_A, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.webhooks.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBe(ORG_A);
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcWebhooksUpdated({ orgId: ORG_A });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.llm.created', () => {
    it('writes NULL targetOrgId (global entity) and resolves the real actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcLlmCreated({ llmId: 'l1', slug: 'anthropic', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.llm.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ slug: 'anthropic' });
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcLlmCreated({ llmId: 'l1', slug: 'anthropic' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.model.created', () => {
    it('writes NULL targetOrgId + captures llmId + slug in metadata, resolves the real actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcModelCreated({ modelId: 'm1', llmId: 'l1', slug: 'claude-3', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.model.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBeNull();
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcModelCreated({ modelId: 'm1', llmId: 'l1', slug: 'claude-3' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.model_price.set', () => {
    it('writes NULL targetOrgId + captures priceId in metadata, resolves the real actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcModelPriceSet({ modelId: 'm1', priceId: 'price-1', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.model_price.set');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ priceId: 'price-1' });
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcModelPriceSet({ modelId: 'm1', priceId: 'price-1' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.billing_export.triggered', () => {
    it('captures period and runId in metadata, resolves the real actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcBillingExportTriggered({ orgId: ORG_A, period: '2026-04', runId: 'r1', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.billing_export.triggered');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.metadata).toMatchObject({ period: '2026-04', runId: 'r1' });
    });

    it('falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcBillingExportTriggered({ orgId: ORG_A, period: '2026-04', runId: 'r1' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });

  describe('token_svc.credit_grant.created (FLUX-UX-3 C2 / T5)', () => {
    it('maps payload → PlatformAuditLog row with the REAL threaded actor (unlike its token_svc.* siblings, which fall back to SYSTEM)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcCreditGrantCreated({ orgId: ORG_A, grantId: 'grant-1', amountCredits: '500', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.credit_grant.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('credit_grant');
      expect(row.targetResourceId).toBe('grant-1');
      expect(row.metadata).toMatchObject({ amountCredits: '500' });
    });

    it('captures a negative (clawback) amountCredits in metadata unchanged', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcCreditGrantCreated({ orgId: ORG_A, grantId: 'grant-2', amountCredits: '-200', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.metadata).toMatchObject({ amountCredits: '-200' });
    });
  });

  // ─── token_svc.* pricing writes (roulette 2026-08-11-admintokensv-1-2) ──────

  describe('token_svc.credit_peg.set', () => {
    it('writes a global (NULL-org) row keyed by pegId, with the threaded actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcCreditPegSet({ pegId: 'peg-1', creditValueMicroCents: '990000', effectiveFrom: '2026-09-01T00:00:00.000Z', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.credit_peg.set');
      expect(row.actorUserId).toBe(ACTOR_ID);
      // The route gates on FLUX_PRICING_CONFIGURE, not PLATFORM_ADMIN, so the
      // emitter claims no role and actor() records UNKNOWN rather than inventing one.
      expect(row.actorRole).toBe('UNKNOWN');
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceType).toBe('credit_peg');
      expect(row.targetResourceId).toBe('peg-1');
      expect(row.metadata).toMatchObject({ creditValueMicroCents: '990000', effectiveFrom: '2026-09-01T00:00:00.000Z' });
    });

    it('swallows DB errors without throwing', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('db down'));
      await expect(consumer.onTokenSvcCreditPegSet({ pegId: 'peg-1', actorUserId: ACTOR_ID })).resolves.toBeUndefined();
    });
  });

  describe('token_svc.tier_rate.created', () => {
    it('writes a global row keyed by rateId with tierKey + version in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcTierRateCreated({ rateId: 'rate-1', tierKey: 'FOCUS', version: '1.0', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.tier_rate.created');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceType).toBe('tier_credit_rate');
      expect(row.targetResourceId).toBe('rate-1');
      expect(row.metadata).toMatchObject({ tierKey: 'FOCUS', version: '1.0' });
    });
  });

  it('token_svc.tier_rate.draft_updated and draft_deleted write a row of their own (web-032-02)', async () => {
    const updated = build();
    await updated.consumer.onTokenSvcTierRateDraftUpdated({ rateId: 'rate-1', fields: ['inPerCredit'], actorUserId: ACTOR_ID });
    expect(saved(updated.auditWrite)).toMatchObject({ action: 'token_svc.tier_rate.draft_updated', actorUserId: ACTOR_ID, targetResourceType: 'tier_credit_rate', targetResourceId: 'rate-1', metadata: { fields: ['inPerCredit'] } });
    const deleted = build();
    await deleted.consumer.onTokenSvcTierRateDraftDeleted({ rateId: 'rate-1', actorUserId: ACTOR_ID });
    expect(saved(deleted.auditWrite)).toMatchObject({ action: 'token_svc.tier_rate.draft_deleted', actorUserId: ACTOR_ID, targetResourceId: 'rate-1' });
  });

  describe('token_svc.tier_rate.published', () => {
    it('captures the snapshotted blended margin — the publish is irreversible', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcTierRatePublished({ rateId: 'rate-1', tierKey: 'FOCUS', version: '1.0', blendedMarginBps: 3200, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.tier_rate.published');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetResourceId).toBe('rate-1');
      expect(row.metadata).toMatchObject({ tierKey: 'FOCUS', version: '1.0', blendedMarginBps: 3200 });
    });

    it('falls back to the SYSTEM actor when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcTierRatePublished({ rateId: 'rate-2' });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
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
      await consumer.onAssistMessageCreated({ organizationId: ORG_A, conversationId: 'cv1', messageId: 'msg1', role: 'user', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.message.created');
      expect(row.metadata).toMatchObject({ messageId: 'msg1', role: 'user' });
    });
  });

  describe('assist.message.completed', () => {
    it('captures token counts and costUsd in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistMessageCompleted({ organizationId: ORG_A, messageId: 'msg1', inputTokens: 100, outputTokens: 50, costUsd: 0.002, modelId: 'claude-3', actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(ACTOR_ID);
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

  describe('assist.byo_policy.changed (SVC-SEC-094)', () => {
    it('captures the from/to flip against the organization, so a loosening is findable on its own', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistByoPolicyChanged({ organizationId: ORG_A, from: true, to: false, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('assist.byo_policy.changed');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('organization');
      expect(row.targetResourceId).toBe(ORG_A);
      expect(row.metadata).toMatchObject({ from: true, to: false });
    });

    it('coerces a non-string org id to null rather than pushing it at a UUID column (same guard as SVC-BUG-012)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAssistByoPolicyChanged({ organizationId: 12345, from: false, to: true, actorUserId: ACTOR_ID });
      const row = saved(auditWrite);
      expect(row.targetOrgId).toBeNull();
      expect(row.targetResourceId).toBeNull();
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

  // ─── mcp_server.tool.invoked (virtual MCP servers — distinct from mcp.* above) ─

  describe('mcp_server.tool.invoked', () => {
    it('maps a user actor onto actorUserId with server/tool attribution', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onMcpServerToolInvoked({
        organizationId: ORG_A,
        mcpServerId: MCP_SERVER_ID,
        toolName: 'get_worker',
        actorKind: 'user',
        actorId: ACTOR_ID,
        flowRunId: RUN_ID,
        outcome: 'success',
        durationMs: 120,
      });
      const row = saved(auditWrite);
      expect(row.action).toBe('mcp_server.tool.invoked');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('mcp_server');
      expect(row.targetResourceId).toBe(MCP_SERVER_ID);
      expect(row.metadata).toMatchObject({ toolName: 'get_worker', outcome: 'success', durationMs: 120, flowRunId: RUN_ID, actorKind: 'user', actorId: ACTOR_ID });
    });

    it('stamps the SYSTEM actor for an OAuth-client actor (client ids are not uuids) and keeps the client id in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onMcpServerToolInvoked({
        organizationId: ORG_A,
        mcpServerId: MCP_SERVER_ID,
        toolName: 'get_worker',
        actorKind: 'client',
        actorId: OAUTH_CLIENT_ID,
        outcome: 'failed',
        durationMs: 7,
        errorId: 'err-1',
      });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.metadata).toMatchObject({ actorKind: 'client', actorId: OAUTH_CLIENT_ID, outcome: 'failed', errorId: 'err-1' });
    });

    it('swallows DB errors without throwing', async () => {
      const { consumer, auditWrite } = build();
      auditWrite.save.mockRejectedValueOnce(new Error('db down'));
      await expect(consumer.onMcpServerToolInvoked({ organizationId: ORG_A, mcpServerId: MCP_SERVER_ID, toolName: 'get_worker', actorKind: 'user', actorId: ACTOR_ID, outcome: 'success', durationMs: 1 })).resolves.toBeUndefined();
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
      await consumer.onRunEnqueued({ organizationId: ORG_A, flowRunId: RUN_ID, flowVersionId: 'v1', mode: 'FULL', actorUserId: null });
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

  // ─── SVC-SEC-134 / SVC-SEC-168 — high-privilege mutation audit ───────────────
  //
  // Every newly-handled event must write exactly ONE PlatformAuditLog row, and
  // when the emitter threads a real actor the row records THAT actor (not the
  // SYSTEM sentinel — this is the SVC-SEC-141 fix).

  describe('SVC-SEC-134 privilege/RBAC handlers', () => {
    const GRANTER = ACTOR_ID; // acting SUPER_ADMIN
    const GRANTEE = '44444444-4444-4444-4444-444444444444'; // target user (payload.userId)
    const ROLE_ID = '55555555-5555-5555-5555-555555555555';

    it('user.platform_role.granted records the GRANTER as actor (not the grantee), grantee as target', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onUserPlatformRoleGranted({ userId: GRANTEE, actorUserId: GRANTER, actorRole: 'SUPER_ADMIN', roleENUM: 'PLATFORM_ADMIN', roleMembershipId: 'rm1' });
      const row = saved(auditWrite);
      expect(row.action).toBe('user.platform_role.granted');
      expect(row.actorUserId).toBe(GRANTER);
      expect(row.actorUserId).not.toBe(SYSTEM_USER);
      expect(row.actorRole).toBe('SUPER_ADMIN');
      expect(row.targetResourceType).toBe('user');
      expect(row.targetResourceId).toBe(GRANTEE);
      expect(row.metadata).toMatchObject({ roleENUM: 'PLATFORM_ADMIN' });
    });

    it('user.platform_role.granted with NO actor falls back to SYSTEM (never mis-attributes to the grantee userId)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onUserPlatformRoleGranted({ userId: GRANTEE, roleENUM: 'PLATFORM_ADMIN', roleMembershipId: 'rm1' });
      const row = saved(auditWrite);
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.actorUserId).not.toBe(GRANTEE);
    });

    it('user.platform_role.revoked records the acting admin + target user', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onUserPlatformRoleRevoked({ userId: GRANTEE, actorUserId: GRANTER, roleMembershipId: 'rm1', roleId: ROLE_ID });
      const row = saved(auditWrite);
      expect(row.action).toBe('user.platform_role.revoked');
      expect(row.actorUserId).toBe(GRANTER);
      expect(row.targetResourceId).toBe(GRANTEE);
    });

    it('role.created writes a durable row', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onRoleCreated({ roleId: ROLE_ID, name: 'Viewer', actorUserId: GRANTER });
      const row = saved(auditWrite);
      expect(row.action).toBe('role.created');
      expect(row.targetResourceType).toBe('role');
      expect(row.targetResourceId).toBe(ROLE_ID);
      expect(row.actorUserId).toBe(GRANTER);
    });

    it('role.updated / role.deleted / role.permissions.updated each write one row', async () => {
      const u = build();
      await u.consumer.onRoleUpdated({ roleId: ROLE_ID, name: 'Renamed' });
      expect(saved(u.auditWrite).action).toBe('role.updated');

      const d = build();
      await d.consumer.onRoleDeleted({ roleId: ROLE_ID });
      expect(saved(d.auditWrite).action).toBe('role.deleted');

      const p = build();
      await p.consumer.onRolePermissionsUpdated({ roleId: ROLE_ID, permissionIds: ['p1', 'p2'] });
      const prow = saved(p.auditWrite);
      expect(prow.action).toBe('role.permissions.updated');
      expect(prow.metadata).toMatchObject({ permissionIds: ['p1', 'p2'] });
    });

    it('user.created / user.updated record the acting admin, not the created/updated user', async () => {
      const c = build();
      await c.consumer.onUserCreated({ userId: GRANTEE, actorUserId: GRANTER, emailOrUserName: 'x@y', mustChangePassword: true });
      const crow = saved(c.auditWrite);
      expect(crow.action).toBe('user.created');
      expect(crow.actorUserId).toBe(GRANTER);
      expect(crow.targetResourceId).toBe(GRANTEE);

      const up = build();
      await up.consumer.onUserUpdated({ userId: GRANTEE, actorUserId: GRANTER, isAccountActive: false });
      const uprow = saved(up.auditWrite);
      expect(uprow.action).toBe('user.updated');
      expect(uprow.actorUserId).toBe(GRANTER);
      expect(uprow.metadata).toMatchObject({ isAccountActive: false });
    });

    it('platform_setting.updated records who changed which setting (svc-080-03)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onPlatformSettingUpdated({ key: 'vertex_payload_retention_days', oldValue: '30', newValue: '60', actorUserId: GRANTER });
      expect(saved(auditWrite)).toMatchObject({
        action: 'platform_setting.updated',
        actorUserId: GRANTER,
        targetOrgId: null,
        targetResourceType: 'platform_setting',
        targetResourceId: 'vertex_payload_retention_days',
        metadata: { oldValue: '30', newValue: '60' },
      });
    });

    // SVC-SEC-002: the blocked cross-org vault-role grant is a privileged security event.
    it('membership.grant_blocked records the attacker as actor, org + grantee as target, blocked perms in metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onMembershipGrantBlocked({
        organizationId: ORG_A,
        actorUserId: GRANTER,
        targetUserId: GRANTEE,
        attemptedRoleENUM: 'ADMIN',
        operation: 'create',
        blockedPermissions: ['MANAGE_ORG_VAULT'],
        reason: 'platform_derived_cross_org_vault_role',
        roleMembershipId: null,
      });
      const row = saved(auditWrite);
      expect(row.action).toBe('membership.grant_blocked');
      expect(row.actorUserId).toBe(GRANTER);
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.targetResourceType).toBe('role_membership');
      expect(row.targetResourceId).toBe(GRANTEE);
      expect(row.metadata).toMatchObject({ attemptedRoleENUM: 'ADMIN', operation: 'create', blockedPermissions: ['MANAGE_ORG_VAULT'], reason: 'platform_derived_cross_org_vault_role' });
    });
  });

  describe('SVC-SEC-134 org / flow / tier / agent handlers', () => {
    const ADMIN = ACTOR_ID;
    const AGENT_ID = '66666666-6666-6666-6666-666666666666';

    it('organization.created records actor + org', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onOrganizationCreated({ organizationId: ORG_A, name: 'Acme', slug: 'acme', actorUserId: ADMIN, actorRole: 'SUPER_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('organization.created');
      expect(row.targetOrgId).toBe(ORG_A);
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.actorRole).toBe('SUPER_ADMIN');
    });

    it('organization.run_settings_updated (SVC-SEC-052) records updatedByUserId as actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onOrganizationRunSettingsUpdated({ organizationId: ORG_A, runsMinScheduleIntervalSeconds: 60, updatedByUserId: ADMIN });
      const row = saved(auditWrite);
      expect(row.action).toBe('organization.run_settings_updated');
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.metadata).toMatchObject({ runsMinScheduleIntervalSeconds: 60 });
    });

    it('flow.restored (SVC-SEC-051) resolves restoredByUserId as actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowRestored({ organizationId: ORG_A, flowId: FLOW_ID, restoredByUserId: ADMIN });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.restored');
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.targetResourceId).toBe(FLOW_ID);
    });

    it('flow.hard_deleted (retention cron) records a SYSTEM row with retention metadata', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onFlowHardDeleted({ organizationId: ORG_A, flowId: FLOW_ID, deletedAt: '2026-01-01', retentionDays: 90 });
      const row = saved(auditWrite);
      expect(row.action).toBe('flow.hard_deleted');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.metadata).toMatchObject({ retentionDays: 90 });
    });

    it('tier_registry.* handlers each write one row with the threaded actor', async () => {
      const d = build();
      await d.consumer.onTierRegistryDraftCreated({ id: 'routing-1', tierKey: 'FOCUS', version: '1.0', actorUserId: ADMIN, actorRole: 'PLATFORM_ADMIN' });
      const drow = saved(d.auditWrite);
      expect(drow.action).toBe('tier_registry.draft_created');
      expect(drow.actorUserId).toBe(ADMIN);
      expect(drow.metadata).toMatchObject({ tierKey: 'FOCUS' });
      expect(drow.targetResourceId).toBe('routing-1');

      const p = build();
      await p.consumer.onTierRegistryPublished({ id: 'routing-1', actorUserId: ADMIN });
      expect(saved(p.auditWrite).targetResourceId).toBe('routing-1');

      const u = build();
      await u.consumer.onTierRegistryDraftUpdated({ id: 'routing-1', fields: ['candidates'], actorUserId: ADMIN });
      expect(saved(u.auditWrite)).toMatchObject({ action: 'tier_registry.draft_updated', actorUserId: ADMIN, targetResourceId: 'routing-1', metadata: { fields: ['candidates'] } });

      const x = build();
      await x.consumer.onTierRegistryDraftDeleted({ id: 'routing-1', actorUserId: ADMIN });
      expect(saved(x.auditWrite)).toMatchObject({ action: 'tier_registry.draft_deleted', actorUserId: ADMIN, targetResourceId: 'routing-1' });

      const m = build();
      await m.consumer.onTierRegistryModelCapabilitiesUpdated({ provider: 'anthropic', modelSlug: 'sonnet', actorUserId: ADMIN });
      expect(saved(m.auditWrite).metadata).toMatchObject({ provider: 'anthropic', modelSlug: 'sonnet' });
    });

    it('agent.created resolves the NESTED actor object ({ actor: { userId } }) as the actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAgentCreated({ agentId: AGENT_ID, organizationId: ORG_A, actor: { userId: ADMIN } });
      const row = saved(auditWrite);
      expect(row.action).toBe('agent.created');
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.actorUserId).not.toBe(SYSTEM_USER);
      expect(row.targetResourceType).toBe('agent');
      expect(row.targetResourceId).toBe(AGENT_ID);
    });

    it('agent.revoked / deleted / regenerated / sessionrotated each write one row from the nested actor', async () => {
      for (const [method, action] of [
        ['onAgentDeleted', 'agent.deleted'],
        ['onAgentRevoked', 'agent.revoked'],
        ['onAgentRegistrationTokenRegenerated', 'agent.registration_token_regenerated'],
        ['onAgentSessionRotated', 'agent.sessionrotated'],
      ] as const) {
        const { consumer, auditWrite } = build();
        await consumer[method]({ agentId: AGENT_ID, organizationId: ORG_A, actor: { userId: ADMIN } });
        const row = saved(auditWrite);
        expect(row.action).toBe(action);
        expect(row.actorUserId).toBe(ADMIN);
      }
    });

    it('agent.registered (unauthenticated self-registration) writes a SYSTEM row with sourceIp', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAgentRegistered({ agentId: AGENT_ID, organizationId: ORG_A, sourceIp: '203.0.113.7' });
      const row = saved(auditWrite);
      expect(row.action).toBe('agent.registered');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.metadata).toEqual({ sourceIp: '203.0.113.7' });
    });

    it('agent.registered also records the fingerprint of the key that came with it (svc-1016-04)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onAgentRegistered({ agentId: AGENT_ID, organizationId: ORG_A, sourceIp: '203.0.113.7', keyFingerprint: 'SHA256:abc' });
      expect(saved(auditWrite).metadata).toEqual({ sourceIp: '203.0.113.7', keyFingerprint: 'SHA256:abc' });
    });
  });

  describe('SVC-SEC-168 template moderation + lifecycle handlers', () => {
    const ADMIN = ACTOR_ID;
    const TEMPLATE_ID = '77777777-7777-7777-7777-777777777777';

    it('template.approved records the moderating admin (actorUserId already in payload)', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTemplateApproved({ templateId: TEMPLATE_ID, organizationId: ORG_A, actorUserId: ADMIN });
      const row = saved(auditWrite);
      expect(row.action).toBe('template.approved');
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.actorUserId).not.toBe(SYSTEM_USER);
      expect(row.targetResourceType).toBe('template');
      expect(row.targetResourceId).toBe(TEMPLATE_ID);
    });

    it('template.rejected captures the reason + acting admin', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTemplateRejected({ templateId: TEMPLATE_ID, organizationId: ORG_A, reason: 'spam', actorUserId: ADMIN });
      const row = saved(auditWrite);
      expect(row.action).toBe('template.rejected');
      expect(row.actorUserId).toBe(ADMIN);
      expect(row.metadata).toMatchObject({ reason: 'spam' });
    });

    it('template.suspended / reinstated each write one moderation row', async () => {
      const s = build();
      await s.consumer.onTemplateSuspended({ templateId: TEMPLATE_ID, organizationId: ORG_A, trigger: 'ADMIN', actorUserId: ADMIN });
      const srow = saved(s.auditWrite);
      expect(srow.action).toBe('template.suspended');
      expect(srow.actorUserId).toBe(ADMIN);
      expect(srow.metadata).toMatchObject({ trigger: 'ADMIN' });

      const r = build();
      await r.consumer.onTemplateReinstated({ templateId: TEMPLATE_ID, organizationId: ORG_A, actorUserId: ADMIN });
      expect(saved(r.auditWrite).action).toBe('template.reinstated');
    });

    it('template.community_published (no actor in payload) writes a SYSTEM row with mode', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTemplateCommunityPublished({ templateId: TEMPLATE_ID, organizationId: ORG_A, mode: 'INITIAL' });
      const row = saved(auditWrite);
      expect(row.action).toBe('template.community_published');
      expect(row.actorUserId).toBe(SYSTEM_USER);
      expect(row.metadata).toMatchObject({ mode: 'INITIAL' });
    });

    it('template lifecycle (created/updated/archived/unarchived/deleted) each write one row from actorUserId', async () => {
      for (const [method, action] of [
        ['onTemplateCreated', 'template.created'],
        ['onTemplateUpdated', 'template.updated'],
        ['onTemplateArchived', 'template.archived'],
        ['onTemplateUnarchived', 'template.unarchived'],
        ['onTemplateDeleted', 'template.deleted'],
      ] as const) {
        const { consumer, auditWrite } = build();
        await consumer[method]({ templateId: TEMPLATE_ID, organizationId: ORG_A, scope: 'ORGANIZATION', actorUserId: ADMIN });
        const row = saved(auditWrite);
        expect(row.action).toBe(action);
        expect(row.actorUserId).toBe(ADMIN);
        expect(row.targetResourceId).toBe(TEMPLATE_ID);
      }
    });
  });

  describe('SVC-SEC-141 (closed 2026-08-16) token_svc billing-policy handlers — real actor', () => {
    it('token_svc.billing_plan.updated writes a global row keyed by plan key, with the threaded actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcBillingPlanUpdated({ key: 'ENTERPRISE', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.billing_plan.updated');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.targetOrgId).toBeNull();
      expect(row.metadata).toMatchObject({ key: 'ENTERPRISE' });
    });

    it('token_svc.billing_plan.updated falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcBillingPlanUpdated({ key: 'ENTERPRISE' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });

    it('token_svc.credit_policy.updated / enterprise_terms.updated map orgId and resolve the threaded actor', async () => {
      const c = build();
      await c.consumer.onTokenSvcCreditPolicyUpdated({ orgId: ORG_A, platformFieldsTouched: true, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const crow = saved(c.auditWrite);
      expect(crow.action).toBe('token_svc.credit_policy.updated');
      expect(crow.targetOrgId).toBe(ORG_A);
      expect(crow.actorUserId).toBe(ACTOR_ID);
      expect(crow.actorRole).toBe('PLATFORM_ADMIN');

      const e = build();
      await e.consumer.onTokenSvcEnterpriseTermsUpdated({ orgId: ORG_A, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const erow = saved(e.auditWrite);
      expect(erow.targetOrgId).toBe(ORG_A);
      expect(erow.actorUserId).toBe(ACTOR_ID);
      expect(erow.actorRole).toBe('PLATFORM_ADMIN');
    });

    it('token_svc.credit_policy.updated falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcCreditPolicyUpdated({ orgId: ORG_A, platformFieldsTouched: true });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });

    it('token_svc.enterprise_plan.ended names the organization and the acting admin', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcEnterprisePlanEnded({ orgId: ORG_A, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      expect(saved(auditWrite)).toMatchObject({ action: 'token_svc.enterprise_plan.ended', targetOrgId: ORG_A, targetResourceId: ORG_A, actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
    });

    it('token_svc.enterprise_terms.updated falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcEnterpriseTermsUpdated({ orgId: ORG_A });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });

    it('token_svc.promo_code.minted writes a global row with the threaded actor', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcPromoCodeMinted({ code: 'LAUNCH50', actorUserId: ACTOR_ID, actorRole: 'PLATFORM_ADMIN' });
      const row = saved(auditWrite);
      expect(row.action).toBe('token_svc.promo_code.minted');
      expect(row.actorUserId).toBe(ACTOR_ID);
      expect(row.actorRole).toBe('PLATFORM_ADMIN');
      expect(row.metadata).toMatchObject({ code: 'LAUNCH50' });
    });

    it('token_svc.promo_code.minted falls back to SYSTEM when no actorUserId is threaded', async () => {
      const { consumer, auditWrite } = build();
      await consumer.onTokenSvcPromoCodeMinted({ code: 'LAUNCH50' });
      expect(saved(auditWrite).actorUserId).toBe(SYSTEM_USER);
    });
  });
});
