import { BUILT_IN_NAMESPACES } from '../../platform/connector-vendor-health/builtInNamespaces.const.js';

const list = (values: readonly string[]): string => `(${values.map((value) => `'${value}'`).join(',')})`;

/**
 * A rate of success or of errors is one of these runs. Not among them are QUEUED and
 * RUNNING, which would count as failed or as fine before they are either, and CANCELLED,
 * which somebody asked for. (SVC-BUG-101, svc-048-01, svc-048-02)
 */
export const ENDED_RUN_STATUSES = list(['SUCCEEDED', 'FAILED', 'TIMED_OUT']);

/** The namespaces of our own components, which are no connectors. (svc-048-03) */
export const BUILT_IN_VENDORS = list(BUILT_IN_NAMESPACES);
