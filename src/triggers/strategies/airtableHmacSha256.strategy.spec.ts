import { createHmac } from 'node:crypto';
import { AirtableHmacSha256Strategy } from './airtableHmacSha256.strategy.js';

describe('AirtableHmacSha256Strategy', () => {
  // Airtable's macSecretBase64 — the strategy must base64-DECODE this before
  // keying the HMAC, not use the base64 text itself as the key.
  const secretBase64 = Buffer.from('super-secret-mac-key-bytes').toString('base64');
  const body = Buffer.from(JSON.stringify({ base: { id: 'app1' }, webhook: { id: 'ach1' }, timestamp: 't' }), 'utf8');
  const strategy = new AirtableHmacSha256Strategy();

  function sign(payload: Buffer, secretB64 = secretBase64): string {
    const keyBytes = Buffer.from(secretB64, 'base64');
    return `hmac-sha256=${createHmac('sha256', keyBytes).update(payload).digest('hex')}`;
  }

  it('accepts a correctly-signed body (hmac-sha256=<hex>, base64-decoded key)', () => {
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: body,
      headers: { 'x-airtable-content-mac': sign(body) },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects when the signature does not match', () => {
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: body,
      headers: { 'x-airtable-content-mac': 'hmac-sha256=deadbeef' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the header is absent', () => {
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: body,
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a signature computed with the RAW base64 text as the key instead of the decoded bytes', () => {
    // Proves the base64-decode step is load-bearing: signing with the base64
    // STRING (not its decoded bytes) as the HMAC key produces a digest that
    // must NOT verify against the correct (decoded-key) implementation.
    const wrongKeyed = `hmac-sha256=${createHmac('sha256', secretBase64).update(body).digest('hex')}`;
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: body,
      headers: { 'x-airtable-content-mac': wrongKeyed },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a `sha256=` (no hmac- prefix) header — the wrong-vendor-format negative control', () => {
    // Guards against silently accepting svc's OWN default HMAC_SHA256 format
    // (`sha256=<hex>`), which is a different digest AND a different prefix.
    const wrongPrefix = `sha256=${createHmac('sha256', Buffer.from(secretBase64, 'base64')).update(body).digest('hex')}`;
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: body,
      headers: { 'x-airtable-content-mac': wrongPrefix },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the body has been tampered with after signing', () => {
    const sig = sign(body);
    const tamperedBody = Buffer.from(JSON.stringify({ base: { id: 'app1' }, webhook: { id: 'ach1' }, timestamp: 'TAMPERED' }), 'utf8');
    const result = strategy.verify({
      secret: secretBase64,
      rawBody: tamperedBody,
      headers: { 'x-airtable-content-mac': sig },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  // ── Empty-secret structural guard (INFO-1) ────────────────────────────

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
  ])('rejects a signature validly computed under a %s macSecretBase64', (_label, emptySecret) => {
    // `Buffer.from('', 'base64')` is a zero-length key, which node's HMAC
    // accepts — so pre-guard this digest verified.
    const forged = `hmac-sha256=${createHmac('sha256', Buffer.from(emptySecret, 'base64')).update(body).digest('hex')}`;
    expect(forged).not.toBe(sign(body)); // fixture integrity
    const result = strategy.verify({
      secret: emptySecret,
      rawBody: body,
      headers: { 'x-airtable-content-mac': forged },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'X-Airtable-Content-MAC',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('exposes the AIRTABLE_HMAC_SHA256 strategy id', () => {
    expect(strategy.id).toBe('AIRTABLE_HMAC_SHA256');
  });
});
