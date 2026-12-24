/**
 * The ids that an error body gives to its client on purpose, by field. In production the
 * exception filter removes every other id, also from the message (svc-996-01).
 *
 * A closed list, and by code: that a field has a harmless name says nothing about whose
 * id a new error puts in it. Add a field when a client reads it, and only if the id
 * belongs to what this caller may see. `a.b` is the field `b` of `a`, or of each of its
 * entries when `a` is a list.
 */
const BY_CODE: Readonly<Record<string, readonly string[]>> = {
  // For staff: which organizations need another owner, or were named wrongly.
  LAST_ADMINISTRATOR: ['organizationIds'],
  LAST_OWNER: ['organizationIds'],
  ADMINISTRATOR_NOT_LOST: ['organizationIds'],
  FIRST_OWNER_NO_ACCOUNT: ['organizationId'],
  FIRST_OWNER_HAS_STAFF_PASSWORD: ['organizationId'],
  FIRST_OWNER_IS_STAFF: ['organizationId'],
  // The version to send again in order to overwrite it, and whether it is one's own.
  FLOW_VERSION_STALE: ['currentVersionId', 'updatedByUserId'],
  TEMPLATE_STALE: ['lastUpdatedByUserId'],
  // Links to the flows that keep something from being deleted.
  DEPENDENT_FLOWS_EXIST: ['dependentFlows.flowId', 'dependentFlows.vertexId'],
  // Steps of the flow that the caller asked to run or to share.
  RUN_INPUT_NOT_A_TRIGGER: ['vertexIds'],
  RUN_TRIGGER_GONE: ['vertexId'],
  PARTIAL_RUN_NEEDS_MASKED_OUTPUT: ['vertexIds'],
  TEMPLATE_STEP_WITHOUT_POSITION: ['nodeIds'],
  // The draft as it is now, for the one who wanted to change or publish it.
  TIER_DRAFT_CHANGED: ['current.id'],
  // The run to ask for its result.
  VERTEX_RUN_TIMEOUT: ['flowRunId'],
};

/** Of bodies that have no code, and what a list of `errors` says about the graph that the caller sent. */
const IN_ANY_BODY: readonly string[] = [
  'missingSampleVertexIds',
  'invalidSecretRefIds',
  'referencingFlowIds',
  ...['nodeId', 'nodeIds', 'edgeId', 'sourceNodeId', 'targetNodeId', 'referencedNodeId', 'vertexId', 'secretRefId'].map((field) => `errors.${field}`),
];

/** The fields of this error body whose ids its client needs. */
export function idsForClient(body: object): ReadonlySet<string> {
  const { code } = body as { code?: unknown };
  return new Set([...IN_ANY_BODY, ...(typeof code === 'string' && Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : [])]);
}
