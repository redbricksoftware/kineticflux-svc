import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { resolveAndValidatePinnedTarget } from './fetchPinned.js';

/**
 * SSRF pinning for clients that open their own `node:http` sockets, such as the
 * AWS SDK, and so cannot go through `fetchPinned`. The counterpart of the
 * runner's `buildPinnedNodeAgents` (`components/shared/net/pinnedHost.ts`).
 *
 * The agent's `lookup` IS the connection's DNS step, so the address a socket
 * dials is the one validated here: a name that turned private after an earlier
 * check is refused at connect time.
 *
 * It covers DNS NAMES ONLY. Node never calls `lookup` for an IP literal, so a
 * caller must still run `CredentialSsrfGuardService.enforceUrlSsrfGuard` (or an
 * equivalent) on the URL first.
 *
 * Private targets stay reachable outside deployed environments (LocalStack,
 * MinIO), the same carve-out that guard makes.
 */
export function makePinnedNodeLookup(field: string): LookupFunction {
  return (hostname, options, callback) => {
    resolveAndValidatePinnedTarget(`http://${hostname}`, field, true).then(
      ({ addresses }) => {
        const wanted = options.family === 4 || options.family === 'IPv4' ? 4 : options.family === 6 || options.family === 'IPv6' ? 6 : 0;
        const usable = wanted === 0 ? addresses : addresses.filter((a) => a.family === wanted);
        if (usable.length === 0) {
          callback(Object.assign(new Error(`${field}: no usable address`), { code: 'ENOTFOUND' }), '', 0);
          return;
        }
        // Node asks for the array form (`all`) whenever Happy Eyeballs is on,
        // which is the default for agent sockets.
        if (options.all) callback(null, [...usable]);
        else callback(null, usable[0].address, usable[0].family);
      },
      (err: Error) => callback(err, '', 0),
    );
  };
}

export function buildPinnedNodeAgents(field: string): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  const lookup = makePinnedNodeLookup(field);
  return {
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 50, lookup }),
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 50, lookup }),
  };
}
