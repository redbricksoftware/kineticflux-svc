/**
 * Minimal stub for snowflake-sdk used in e2e tests.
 * The svc e2e suite boots AppModule which transitively imports ALL_MANIFESTS
 * from @kineticflux/runner, pulling in the Snowflake connector. snowflake-sdk
 * is not installed in svc/node_modules (it's a runner-side native dep), so
 * we stub it out here to let AppModule boot without it.
 *
 * No Snowflake components are exercised by the svc e2e tests — they run
 * through normal NestJS RBAC/TypeORM paths.
 */
module.exports = {
  default: {
    createConnection: () => ({}),
    configure: () => {},
  },
  createConnection: () => ({}),
  configure: () => {},
};
