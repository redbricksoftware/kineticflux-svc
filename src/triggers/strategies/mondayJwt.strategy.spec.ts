import jwt from 'jsonwebtoken';
import { MondayJwtStrategy } from './mondayJwt.strategy.js';

describe('MondayJwtStrategy', () => {
  const secret = 'monday-app-signing-secret';
  const body = Buffer.from(JSON.stringify({ event: { type: 'create_pulse' } }), 'utf8');
  const strategy = new MondayJwtStrategy();

  function sign(payload: Record<string, unknown>, opts?: jwt.SignOptions): string {
    return jwt.sign(payload, secret, { algorithm: 'HS256', ...opts });
  }

  it('accepts a well-formed HS256 JWT signed with the correct secret', () => {
    const token = sign({ accountId: 1, userId: 2, aud: 'https://kf.example/webhooks/f/t' });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: token },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: true });
  });

  it('accepts a JWT presented with a "Bearer " prefix', () => {
    const token = sign({ accountId: 1 });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: `Bearer ${token}` },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: true });
  });

  it('rejects a JWT signed with the wrong secret', () => {
    const wrongToken = jwt.sign({ accountId: 1 }, 'not-the-real-secret', { algorithm: 'HS256' });
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: wrongToken },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects a token signed with a different algorithm (alg-confusion negative control)', () => {
    // "none" alg is rejected by jsonwebtoken.verify by default (no algorithms
    // list includes it), proving alg pinning holds even against a
    // maliciously-crafted unsigned token.
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ accountId: 1 })).toString('base64url');
    const noneToken = `${unsignedHeader}.${payload}.`;
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: noneToken },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an expired token as REPLAY_WINDOW_EXPIRED', () => {
    const expiredToken = sign({ accountId: 1 }, { expiresIn: -60 }); // expired 60s ago
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: expiredToken },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'REPLAY_WINDOW_EXPIRED' });
  });

  it('rejects a malformed token (not a JWT at all)', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: 'not-a-jwt-at-all' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects when the header is absent', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: {},
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('rejects an empty "Bearer " token', () => {
    const result = strategy.verify({
      secret,
      rawBody: body,
      headers: { authorization: 'Bearer ' },
      timestampHeader: null,
      replayWindowSeconds: 300,
      signatureHeader: 'Authorization',
    });
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' });
  });

  it('exposes the MONDAY_JWT strategy id', () => {
    expect(strategy.id).toBe('MONDAY_JWT');
  });
});
