/**
 * A step's vendor is the first part of its componentId, and these are the namespaces of
 * our own components in runner: such a step calls no vendor. (svc-080-01)
 * The indexes of migration 1781350000000 leave these out too, see there before you take one away.
 */
export const BUILT_IN_NAMESPACES = ['core', 'kineticflux', 'generic'];
