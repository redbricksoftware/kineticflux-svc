/**
 * The SDKs of the model vendors fill what a client is not given from the environment of the process: an
 * address, a second key, an organization, headers, and log settings that print the prompts. A client here
 * acts with the key of an organization or of the platform, so nothing may come from there: with
 * `ANTHROPIC_BASE_URL` set for svc, the keys of all organizations went to that address.
 */
const VENDOR_VARIABLE = /^(?:ANTHROPIC|OPENAI)_/;

/**
 * Builds a client of a vendor's SDK while the variables of the vendors are out of sight. Some have no option that
 * switches them off (`ANTHROPIC_CUSTOM_HEADERS`), and the next version of an SDK may read a new one. `build` has
 * to be synchronous, so that nothing else runs meanwhile. (The runner has the same in src/shared/vendorEnv.ts.)
 */
export function withoutVendorEnv<T>(build: () => T): T {
  const hidden = Object.entries(process.env).filter(([name]) => VENDOR_VARIABLE.test(name));
  for (const [name] of hidden) delete process.env[name];
  try {
    return build();
  } finally {
    for (const [name, value] of hidden) process.env[name] = value;
  }
}
