import { isLoopbackHost } from './publicUrl.js';

/**
 * `INTERNAL_HTTP_HOSTS`: the services of a private container network that svc may call over plain
 * http, separated by commas, for example `runner,vault`. Without it credentials only go over https,
 * or to this machine. A name without a dot only, as containers have: no address of another network
 * and no public name can get in by mistake.
 */
export const INTERNAL_HTTP_HOSTS_ENV = 'INTERNAL_HTTP_HOSTS';

const CONTAINER_NAME = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?$/;

export function internalHttpHosts(raw: string | undefined = process.env[INTERNAL_HTTP_HOSTS_ENV]): ReadonlySet<string> {
  const names = (raw ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  for (const name of names) {
    // `2130706433` is a way to write an IP address.
    if (!CONTAINER_NAME.test(name) || /^(0x[0-9a-f]*|\d+)$/.test(name)) throw new Error(`FATAL: ${INTERNAL_HTTP_HOSTS_ENV} takes names of containers, such as runner,vault, and "${name}" is none. Use https:// for everything else.`);
  }
  return new Set(names);
}

/** https anywhere, http to this machine or to one of the named containers. `ws` counts as `http`. */
export function mayCarrySecrets(rawUrl: string): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const { protocol, hostname } = new URL(rawUrl);
  if (protocol === 'https:' || protocol === 'wss:') return true;
  return (protocol === 'http:' || protocol === 'ws:') && (isLoopbackHost(hostname) || internalHttpHosts().has(hostname));
}
