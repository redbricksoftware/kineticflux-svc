/**
 * Stub for @kineticflux/runner connector subpaths not yet in the
 * installed dist (e.g. databricks added to svc source but runner
 * dist not yet bumped). Returns empty schema + no-op test functions.
 * Lets AppModule boot in e2e without the connector being exercised.
 */
module.exports = {
  databricksCredentialSchema: [],
  databricksTestCredentials: async () => ({ ok: false, reason: 'stub' }),
};
