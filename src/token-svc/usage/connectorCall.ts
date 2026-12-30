/** One call of a connector to its vendor, as svc queues and keeps it. */
export interface ConnectorCallRecord {
  orgId: string;
  connectorSlug: string;
  method: string;
  endpoint: string;
  statusCode: number;
  occurredAt: string;
  flowRunId: string;
  vertexId: string;
  idempotencyKey: string;
}
