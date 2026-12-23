/**
 * The data of a step that is made now. Without the version it would count as version 1: outdated from the start,
 * and an upgrade would change it as if it were old (runner-161-03). Not for a step that is copied: a missing
 * version there says that nobody knows how old it is.
 */
export function newStepData({ componentId, version }: { componentId: string; version?: number }): Record<string, unknown> {
  return { componentId, componentVersion: version };
}
