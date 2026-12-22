import type { OrganizationVault, SecretRef } from '@kineticflux/shared-dto';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from './aesGcm.util.js';

/**
 * How something is protected by both the organization's key and Vault:
 * AES-GCM under K_derived, and around it Transit under the organization's KEK.
 * Neither the database with Vault, nor the org token alone, opens it.
 */
type Transit = Pick<VaultClient, 'transitEncrypt' | 'transitDecrypt' | 'tokenCreate'>;

export async function sealUnderKey(vault: Transit, transitKeyName: string, plaintext: Buffer, kDerived: Buffer): Promise<string> {
  return vault.transitEncrypt(transitKeyName, Buffer.from(packAesGcm(aesGcmEncrypt(plaintext, kDerived)), 'utf8'));
}

/** A short-lived Vault token that can do nothing but decrypt. */
export async function decryptToken(vault: Transit, organizationId: string): Promise<string> {
  const { clientToken } = await vault.tokenCreate({ policies: ['svc-org-vault-decrypt'], metadata: { org_id: organizationId }, ttlSeconds: 60 });
  return clientToken;
}

/** The outer layer only: what {@link openUnderKey} still has to open. */
export async function removeTransitLayer(vault: Transit, transitKeyName: string, sealed: string, childToken: string): Promise<Buffer> {
  return vault.transitDecrypt(transitKeyName, sealed, { childToken });
}

/** The inner layer. Throws when `kDerived` is not the key it was sealed under. Zeroes `inner`. */
export function openUnderKey(inner: Buffer, kDerived: Buffer): Buffer {
  try {
    return aesGcmDecrypt(unpackAesGcm(inner.toString('utf8')), kDerived);
  } finally {
    inner.fill(0);
  }
}

/** The value of a secret, encrypted under its own DEK, as it is stored in Vault KV. */
export function encryptValue(value: string, dek: Buffer): string {
  return packAesGcm(aesGcmEncrypt(Buffer.from(value, 'utf8'), dek));
}

export function decryptValue(stored: string, dek: Buffer): string {
  const plaintext = aesGcmDecrypt(unpackAesGcm(stored), dek);
  try {
    return plaintext.toString('utf8');
  } finally {
    plaintext.fill(0);
  }
}

/** Whether two reads of a secret's row point to the same value under the same key. */
export function isSameValue(a: SecretRef, b: SecretRef): boolean {
  return a.vaultPath === b.vaultPath && a.wrappedDek === b.wrappedDek && a.migrationState === b.migrationState;
}

/** Whether nothing has happened to a vault between two reads that changes which keys it has and who may use them. */
export function isSameVault(a: OrganizationVault | null, b: OrganizationVault | null): boolean {
  return a?.status === b?.status && a?.kekVersion === b?.kekVersion;
}
