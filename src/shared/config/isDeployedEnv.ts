/**
 * A "deployed" environment is production or staging — the only envs where svc runs
 * in the cloud, so a loopback / RFC-1918 target would mean svc's own network and
 * SSRF blocklists are a real defense. In dev/test svc runs on the developer's
 * machine, where a loopback/LAN target (e.g. a local Ollama at 127.0.0.1:11434) is a
 * legitimate local integration rather than an attack.
 *
 * Consumers use this as the single gate for dev-only SSRF carve-outs (fetchPinned's
 * `allowPrivateTargets`, the Assist Ollama baseUrl guard). Kept in its own module so
 * it is never shadowed by a spec that mocks the whole `fetchPinned` module.
 */
export function isDeployedEnv(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';
}
