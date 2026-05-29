import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NodeTypeENUM } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';

@Injectable()
export class DependencyGraphSyncService {
  private readonly log = new Logger(DependencyGraphSyncService.name);

  constructor(private readonly graph: DependencyGraphService) {}

  @OnEvent('flow.published')
  async onFlowPublished(payload: { flowId: string; organizationId: string; flowVersionId: string; actorUserId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.graph.extractEdgesForFlow(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow.draft.updated')
  async onFlowDraftUpdated(payload: { flowId: string; organizationId: string; draftVersionId: string; hasPublishedVersion: boolean }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    if (payload.hasPublishedVersion) return; // published edges are authoritative
    await this.graph.extractEdgesForFlow(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow_secret_binding.created')
  async onBindingCreated(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.graph.extractEdgesForFlow(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow_secret_binding.deleted')
  async onBindingDeleted(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.graph.extractEdgesForFlow(payload.flowId, payload.organizationId);
  }

  @OnEvent('flow.deleted')
  async onFlowDeleted(payload: { flowId: string; organizationId: string }): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) return;
    await this.graph.purgeBySource({ organizationId: payload.organizationId, sourceId: payload.flowId });
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.flowId });
  }

  @OnEvent('connector_instance.deleted')
  async onConnectorInstanceDeleted(payload: { connectorInstanceId: string; organizationId: string }): Promise<void> {
    if (!payload?.connectorInstanceId || !payload?.organizationId) return;
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.connectorInstanceId, targetType: NodeTypeENUM.CONNECTOR_INSTANCE });
  }

  @OnEvent('secretref.deleted')
  async onSecretRefDeleted(payload: { secretRefId: string; organizationId: string }): Promise<void> {
    if (!payload?.secretRefId || !payload?.organizationId) return;
    await this.graph.purgeByTarget({ organizationId: payload.organizationId, targetId: payload.secretRefId, targetType: NodeTypeENUM.SECRET_REF });
  }
}
