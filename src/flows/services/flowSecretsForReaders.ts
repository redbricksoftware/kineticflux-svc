import { type ComponentManifestDTO, type FlowGraph, PermissionENUM } from '@kineticflux/shared-dto';
import { hideSecretsInGraph } from '../../assist/tools/mutation/config-secrets.js';
import { type ActingRequest, actingUserOf, evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';

/**
 * The graph as the person who asks may have it: the secrets in it, such as the `apiKey` of a webhook
 * trigger, are for those who may edit the flow (svc-933-05).
 */
export function graphForReader(graph: FlowGraph, request: ActingRequest, organizationId: string, manifests: ReadonlyArray<ComponentManifestDTO>): FlowGraph {
  const user = actingUserOf(request);
  const mayEdit = user !== undefined && evaluateUserPermissions(user, organizationId, { requireAny: [PermissionENUM.FLOW_EDIT] });
  return mayEdit ? graph : hideSecretsInGraph(graph, manifests);
}
