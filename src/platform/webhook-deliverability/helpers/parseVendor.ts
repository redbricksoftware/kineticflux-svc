import { UNKNOWN_VENDOR, VENDOR_MAP } from '../vendorMap.const.js';

export function parseVendor(userAgent: string | null | undefined): string {
  if (!userAgent) return UNKNOWN_VENDOR;
  const lower = userAgent.toLowerCase();
  for (const [prefix, name] of VENDOR_MAP) {
    if (lower.startsWith(prefix)) return name;
  }
  return UNKNOWN_VENDOR;
}
