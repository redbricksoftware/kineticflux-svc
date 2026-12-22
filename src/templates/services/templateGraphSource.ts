import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Flow, FlowEdge, FlowNode, FlowVersion } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';

/**
 * Org-scoped source-flow + published-graph loader.
 *
 * Extracted (community-templates Task 6) from `TemplateService`'s private
 * `_loadSourceFlow` (org-scoped branch) + `_loadPublishedGraph`, verbatim, so
 * `CommunityTemplateService`'s publish/publish-update paths can reuse the
 * identical org-scoped flow-loading semantics without duplicating them.
 *
 * Scopes the flow lookup itself (`{ flowId, organizationId }` predicate) so
 * the MissingOrgFilter guard sees an organizationId predicate and a cross-org
 * row never reaches application code — a miss collapses both "wrong org" and
 * "no such flow" into the same 404 (existence-parity, no leak).
 *
 * Templates snapshot the flow's currently-published graph. Post versioning,
 * the graph payload lives on FlowVersion, not Flow. Resolves via
 * flow.publishedVersionId; falls back to draft if no version is published
 * (newly-created flows that haven't been published yet).
 */
export async function loadOrgFlowGraph(flowRead: Repository<Flow>, flowVersionRead: Repository<FlowVersion>, flowId: string, organizationId: string): Promise<{ flow: Flow; nodes: FlowNode[]; edges: FlowEdge[] }> {
  const flow = await flowRead.findOne({ where: { flowId, organizationId } });
  if (!flow) {
    throw new NotFoundException(`Source flow ${flowId} not found`);
  }

  const versionId = flow.publishedVersionId ?? flow.draftVersionId;
  if (!versionId) {
    throw new UnprocessableEntityException(`Flow ${flow.flowId} has no version to snapshot`);
  }
  const version = await flowVersionRead.findOne({ where: { flowVersionId: versionId } });
  if (!version) {
    throw new NotFoundException(`FlowVersion ${versionId} not found`);
  }

  return { flow, nodes: version.data?.nodes ?? [], edges: version.data?.edges ?? [] };
}

/**
 * Refuses a graph with a step that has no place on the canvas, as a flow written through
 * the API can have: whoever reviews or installs the template would not see that step.
 */
export function assertStepsHavePosition(nodes: FlowNode[]): void {
  const unplaced = nodes.filter(({ position }: Partial<FlowNode>) => !Number.isFinite(position?.x) || !Number.isFinite(position?.y));
  if (unplaced.length === 0) return;
  const names = unplaced.map(({ id, data }) => (typeof data?.label === 'string' && data.label.trim()) || id);
  throw new UnprocessableEntityException({
    code: 'TEMPLATE_STEP_WITHOUT_POSITION',
    message: `These steps have no place on the canvas: ${names.map((name) => `"${name}"`).join(', ')}. Move them in the flow editor, publish the flow and try again.`,
    nodeIds: unplaced.map(({ id }) => id),
  });
}
