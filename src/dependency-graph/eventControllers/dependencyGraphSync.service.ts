import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DependencyGraphService } from '../services/dependencyGraph.service';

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
}
