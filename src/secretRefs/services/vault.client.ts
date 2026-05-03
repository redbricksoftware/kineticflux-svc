import {
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

/**
 * Minimal Vault KV v2 client. Real configuration (auth method, retry policy,
 * namespace) is the subject of a future spec — see flow-storage spec §13.
 */
@Injectable()
export class VaultClient {
  private readonly logger = new Logger(VaultClient.name);
  private readonly baseUrl = process.env.VAULT_ADDR ?? 'http://127.0.0.1:8200';
  private readonly token = process.env.VAULT_TOKEN;

  async write(path: string, value: string): Promise<void> {
    if (!this.token)
      throw new InternalServerErrorException('VAULT_TOKEN not configured');
    const url = `${this.baseUrl}/v1/${path}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'X-Vault-Token': this.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ data: { value } }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.logger.error(`Vault write failed: ${res.status} ${body}`);
      throw new InternalServerErrorException('Vault write failed');
    }
  }

  async read(path: string): Promise<string> {
    if (!this.token)
      throw new InternalServerErrorException('VAULT_TOKEN not configured');
    const url = `${this.baseUrl}/v1/${path}`;
    const res = await fetch(url, { headers: { 'X-Vault-Token': this.token } });
    if (!res.ok) {
      this.logger.error(`Vault read failed: ${res.status}`);
      throw new InternalServerErrorException('Vault read failed');
    }
    const body = (await res.json()) as { data: { data: { value: string } } };
    return body.data.data.value;
  }

  /**
   * Delete a Vault entry. Compensating-delete path on row-insert failure;
   * also called when hard-deleting a SecretRef row.
   *
   * TODO(spec §13): currently calls DELETE on the KV v2 data-path which only
   * deletes the latest version. To fully purge metadata + version history,
   * compute the metadata path (`secret/metadata/...` instead of
   * `secret/data/...`) and DELETE that. Deferred until the Vault client
   * architecture spec lands.
   */
  async delete(path: string): Promise<void> {
    if (!this.token) return;
    const url = `${this.baseUrl}/v1/${path}`;
    await fetch(url, {
      method: 'DELETE',
      headers: { 'X-Vault-Token': this.token },
    });
  }
}
