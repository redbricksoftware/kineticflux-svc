import { Test } from '@nestjs/testing';
import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ImpersonationElevation } from '@kineticflux/shared-dto';
import { ComponentController } from '../../components/controllers/component.controller.js';
import { PlatformImpersonationReadOnlyGuard } from './platformImpersonationReadOnly.guard.js';

function ctxFor(req: Record<string, unknown>, handler: unknown = () => {}): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    getHandler: () => handler,
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

async function build() {
  const elevations = { insert: jest.fn().mockResolvedValue({}) };
  const mod = await Test.createTestingModule({
    providers: [Reflector, PlatformImpersonationReadOnlyGuard, { provide: getRepositoryToken(ImpersonationElevation), useValue: elevations }],
  }).compile();
  return { guard: mod.get(PlatformImpersonationReadOnlyGuard), elevations };
}

// WEB-BUG-002: the header carries base64 of the reason's UTF-8 bytes. Mirrors
// web/src/auth/impersonation/reasonTransport.ts's encoder — reimplemented
// (not imported; svc cannot depend on web) purely to build fixtures.
function encodeReason(reason: string): string {
  return Buffer.from(reason, 'utf-8').toString('base64');
}

describe('PlatformImpersonationReadOnlyGuard', () => {
  it('passes through when no impersonation is active', async () => {
    const { guard, elevations } = await build();
    await expect(guard.canActivate(ctxFor({ impersonation: null, method: 'POST', header: () => undefined }))).resolves.toBe(true);
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  it('passes through GET/HEAD/OPTIONS during impersonation', async () => {
    const { guard, elevations } = await build();
    const req = { impersonation: { sessionId: 's' }, method: 'GET', header: () => undefined };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  it('takes the options of a dropdown as a read, though they are asked for with a POST (svc half of web-001-02)', async () => {
    const { guard, elevations } = await build();
    const req = { impersonation: { sessionId: 's' }, method: 'POST', header: () => undefined };
    await expect(guard.canActivate(ctxFor(req, ComponentController.prototype.invokeLoadOptions))).resolves.toBe(true);
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  it('403s a write without elevation headers (IMPERSONATION_READ_ONLY)', async () => {
    const { guard } = await build();
    const req = { impersonation: { sessionId: 's' }, method: 'POST', header: () => undefined };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('400s a write with too-short reason (ELEVATION_REASON_INVALID)', async () => {
    const { guard } = await build();
    const req = {
      impersonation: { sessionId: 's' },
      method: 'POST',
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? encodeReason('short') : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('writes the elevation row BEFORE the handler runs and allows the request', async () => {
    const { guard, elevations } = await build();
    const req = {
      impersonation: { sessionId: 'sess-w' },
      method: 'POST',
      path: '/organizations/org-1/flows',
      route: { path: '/organizations/:orgId/flows' },
      params: { orgId: 'org-1' },
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? encodeReason('creating connector for ticket SUP-1234') : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(elevations.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-w',
        method: 'POST',
        route: '/organizations/:orgId/flows',
        routeParams: { orgId: 'org-1' },
        reason: 'creating connector for ticket SUP-1234',
        outcome: 'allowed',
      }),
    );
  });

  // WEB-BUG-002: the reason must survive non-Latin1 content (the exact class
  // that broke pre-fix: setRequestHeader threw before the request even left
  // the browser). Asserts the DECODED text — not the wire-format base64 — is
  // what lands in the audit row.
  it('decodes a non-Latin1 reason (accents, CJK, emoji) into the elevation row', async () => {
    const { guard, elevations } = await build();
    const reason = 'Résolution urgente 🔥 pour le client 中文 — ticket #4821';
    const req = {
      impersonation: { sessionId: 'sess-i18n' },
      method: 'PATCH',
      path: '/organizations/org-2/connectors/c-1',
      route: { path: '/organizations/:orgId/connectors/:id' },
      params: { orgId: 'org-2', id: 'c-1' },
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? encodeReason(reason) : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(elevations.insert).toHaveBeenCalledWith(expect.objectContaining({ reason }));
  });

  // WEB-BUG-002 fail-closed: a header that is NOT valid base64 (e.g. the
  // pre-fix raw-text wire shape, or genuine corruption) must reject the
  // write — never proceed with an empty, partial, or silently-mangled
  // reason. A privileged action with no recorded justification is exactly
  // what this guard exists to prevent.
  it('400s (fail-closed) a write with a malformed/undecodable reason header', async () => {
    const { guard, elevations } = await build();
    const req = {
      impersonation: { sessionId: 's' },
      method: 'POST',
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? 'not valid base64 !!! raw text' : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(BadRequestException);
    // Fail-closed means the request never reaches the audit-insert step with
    // a partial/garbage reason — it is rejected outright, not logged as an
    // "allowed" elevation with bad data.
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  // Same fail-closed contract for a header that IS syntactically plausible
  // base64 but whose bytes are not valid UTF-8 (silent-mangling class, not
  // silent-drop-of-invalid-chars class — see impersonationReasonTransport.spec.ts).
  it('400s (fail-closed) a write whose reason header decodes to invalid UTF-8 bytes', async () => {
    const { guard, elevations } = await build();
    // 20 lone continuation bytes (0x80-0xBF): never valid as a UTF-8 lead
    // byte, so this can never decode to real text. base64-encoded it's ~28
    // chars — comfortably inside the pre-fix code's 10-500 raw-length check,
    // so a pre-fix failure here is a genuine "it never validated the
    // encoding at all" finding, not a coincidence of being too short.
    const invalidUtf8Base64 = Buffer.from(Array.from({ length: 20 }, (_, i) => 0x80 + i)).toString('base64');
    const req = {
      impersonation: { sessionId: 's' },
      method: 'POST',
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? invalidUtf8Base64 : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(BadRequestException);
    expect(elevations.insert).not.toHaveBeenCalled();
  });
});
