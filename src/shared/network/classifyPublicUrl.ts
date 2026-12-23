import { assertPublicUrlSync, isBlockedIp } from '@kineticflux/shared-dto/network';
import ipaddr from 'ipaddr.js';
import { withDeadline } from '../withDeadline.js';
import { isDnsUnavailable } from './dnsUnavailable.js';
import { resolveAllAddresses } from './fetchPinned.js';

const DNS_TIMEOUT_MS = 3_000;

export type PublicUrlClass = 'public' | 'blocked' | 'unresolvable' | 'unanswered';

type Resolve = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;

/**
 * Where a tenant-supplied URL points, keeping "we could not find out" apart from
 * "it points inside". `assertPublicUrlAsync` answers both with the same error,
 * which is right for a caller about to connect. A caller that only RECORDS the
 * URL needs the difference. (svc-006-02)
 *
 * 'unresolvable' (no such name) and 'unanswered' (DNS can say it later, svc-1007-03) are no clearance: whoever dials the URL must check it then.
 */
export async function classifyPublicUrl(rawUrl: string, resolve: Resolve = resolveAllAddresses, timeoutMs = DNS_TIMEOUT_MS): Promise<PublicUrlClass> {
  let hostname: string;
  try {
    // Scheme, userinfo, loopback names and IP literals in every notation.
    assertPublicUrlSync(rawUrl, 'url');
    hostname = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return 'blocked';
  }
  if (ipaddr.isValid(hostname)) return 'public';

  let addresses: ReadonlyArray<{ address: string }>;
  try {
    addresses = await withDeadline(resolve(hostname), timeoutMs, 'DNS lookup');
  } catch (err) {
    return isDnsUnavailable(err) ? 'unanswered' : 'unresolvable';
  }
  return addresses.some(({ address }) => isBlockedIp(address)) ? 'blocked' : 'public';
}
