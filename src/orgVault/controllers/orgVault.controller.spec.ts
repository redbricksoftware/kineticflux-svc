import { OrgVaultController } from './orgVault.controller.js';
import type { VaultOperationService } from '../services/vaultOperation.service.js';
import { OrgVaultService } from '../services/orgVault.service.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

// @nestjs/swagger stores decorator metadata under these string keys directly
// on the handler function (see node_modules/@nestjs/swagger/dist/constants.js
// — not re-exported from the package's public surface, so pinned here as the
// same literal every other roulette-fixed swagger-metadata spec in this repo
// uses).
const SWAGGER_API_OPERATION = 'swagger/apiOperation';
const SWAGGER_API_RESPONSE = 'swagger/apiResponse';

interface SwaggerApiResponseEntry {
  description?: string;
}

const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

type MockedOrgVaultService = {
  initialize: jest.Mock;
  rotate: jest.Mock;
  rotatePreview: jest.Mock;
  rotateCommit: jest.Mock;
  resumeRotation: jest.Mock;
  verifyToken: jest.Mock;
  getStatus: jest.Mock;
  lock: jest.Mock;
  addRecoveryShares: jest.Mock;
  recover: jest.Mock;
  migrate: jest.Mock;
};

function build() {
  const service: MockedOrgVaultService = {
    initialize: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    rotate: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    rotatePreview: jest.fn().mockResolvedValue({ newToken: 'tok' }),
    rotateCommit: jest.fn().mockResolvedValue({ operationId: 'op-1' }),
    resumeRotation: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    verifyToken: jest.fn().mockResolvedValue({ valid: true }),
    getStatus: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    lock: jest.fn().mockResolvedValue({ status: 'LOCKED' }),
    addRecoveryShares: jest.fn().mockResolvedValue({ shares: [] }),
    recover: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
    migrate: jest.fn().mockResolvedValue({ operationId: 'op-2' }),
  };
  const ctrl = new OrgVaultController(service as unknown as OrgVaultService, {} as VaultOperationService);
  const mockUser: RequestUser = {
    sub: USER_ID,
    username: 'tester',
    tokenVersion: 0,
    userPermissions: [{ organizationId: ORG_ID, permissions: [PermissionENUM.MANAGE_ORG_VAULT] }],
    mustChangePassword: false,
  };
  return { ctrl, service, mockUser };
}

// ────────────────────────────────────────────────────────────────────────────
// orgvaultcont-1-2 (MED): @Throttle metadata pinned per K_derived-deriving
// route. The global ThrottlerModule skips enforcement under NODE_ENV==='test'
// (app.module.ts), so runtime throttling can't be exercised in a unit spec —
// this reflection-based assertion is the only regression guard against a
// dropped or loosened @Throttle decorator on the anti-brute-force bound.
//
// The 7 routes below are exactly the K_derived-deriving handlers that
// currently carry @Throttle(VERIFY_TOKEN_THROTTLE) in the source (matches the
// controller's own header comment, orgVault.controller.ts:20-25 + the recover
// handler's svc-21-F1 comment). NOTE: the finding's prose named "lock" as one
// of the 7, but `lock` takes no body/token at all (just evicts the K_derived
// cache) — it is not a K_derived-verification oracle, so it correctly has no
// @Throttle; `rotate` (the legacy single-call route, which DOES derive/verify
// K_derived) is the 7th route instead. Verified against the actual decorators
// in orgVault.controller.ts before writing this list.
// ────────────────────────────────────────────────────────────────────────────
describe('OrgVaultController — @Throttle metadata on every K_derived-deriving route (orgvaultcont-1-2)', () => {
  const K_DERIVED_ROUTES = ['rotate', 'rotatePreview', 'rotateCommit', 'resumeRotation', 'verifyToken', 'addRecoveryShares', 'recover'] as const;

  it.each(K_DERIVED_ROUTES)('%s carries @Throttle({ default: { limit: 3, ttl: 60_000 } })', (methodName) => {
    const handler = (OrgVaultController.prototype as unknown as Record<string, object>)[methodName];
    expect(handler).toBeDefined();
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number | undefined;
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', handler) as number | undefined;
    expect(limit).toBe(3);
    expect(ttl).toBe(60_000);
  });

  // Negative control: routes that are NOT K_derived-verification oracles must
  // NOT carry this throttle — proves the reflection above actually
  // distinguishes decorated from undecorated handlers rather than reading
  // some class-wide default.
  it.each(['initialize', 'getStatus', 'lock', 'migrate'] as const)('%s does NOT carry the verify-token throttle (negative control)', (methodName) => {
    const handler = (OrgVaultController.prototype as unknown as Record<string, object>)[methodName];
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number | undefined;
    expect(limit).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// orgvaultcont-1-1 (MED) + orgvaultcont-1-3 (LOW): swagger doc text pinned
// against the real response shapes / real throttle limit, so a future edit
// can't silently re-drift the contract.
// ────────────────────────────────────────────────────────────────────────────
describe('OrgVaultController — swagger contract text matches reality', () => {
  it('lock @ApiOkResponse describes the REAL { status: "LOCKED" } shape, not { locked: true } (orgvaultcont-1-1)', () => {
    const handler = OrgVaultController.prototype.lock as unknown as object;
    const responses = Reflect.getMetadata(SWAGGER_API_RESPONSE, handler) as Record<string, SwaggerApiResponseEntry> | undefined;
    const description = responses?.['200']?.description ?? '';
    expect(description).toMatch(/status.*LOCKED/);
    expect(description).not.toMatch(/locked:\s*true/);
  });

  it('verify-token @ApiOperation describes the REAL 3/min/IP throttle, not the stale 5/min/IP (orgvaultcont-1-3)', () => {
    const handler = OrgVaultController.prototype.verifyToken as unknown as object;
    const operation = Reflect.getMetadata(SWAGGER_API_OPERATION, handler) as { description?: string } | undefined;
    const description = operation?.description ?? '';
    expect(description).toMatch(/3\/min\/IP/);
    expect(description).not.toMatch(/5\/min\/IP/);
  });

  // orgvaultcont-1-4 (LOW): rotateCommit + migrate are @HttpCode(202) but were
  // annotated with @ApiOkResponse (200) instead of @ApiAcceptedResponse (202).
  it.each(['rotateCommit', 'migrate'] as const)('%s documents its response under 202 (ApiAcceptedResponse), not 200 (orgvaultcont-1-4)', (methodName) => {
    const handler = (OrgVaultController.prototype as unknown as Record<string, object>)[methodName];
    const responses = Reflect.getMetadata(SWAGGER_API_RESPONSE, handler) as Record<string, SwaggerApiResponseEntry> | undefined;
    expect(responses?.['202']).toBeDefined();
    expect(responses?.['200']).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// orgvaultcont-1-5 (LOW): actor threaded via @CurrentUser() instead of the
// repeated `(req.user as {sub:string})?.sub ?? 'unknown'` cast. AccessTokenGuard
// (accessToken.strategy.ts validate()) always populates a `sub` before a
// handler can run — it 401s otherwise — so the silent 'unknown' fallback was
// dead defensive code masking a guard failure as an audit-trail lie instead of
// a loud 401. These tests call the controller methods directly (same pattern
// as ConnectorInstanceController's spec) and assert the service receives the
// REAL authenticated user id, not a stringly-typed fallback.
// ────────────────────────────────────────────────────────────────────────────
describe('OrgVaultController — actor threaded via @CurrentUser (orgvaultcont-1-5)', () => {
  it('initialize passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['initialize']>[1];
    const key = 'k'.repeat(43);
    await ctrl.initialize(ORG_ID, dto, mockUser, key);
    expect(service.initialize).toHaveBeenCalledWith(ORG_ID, dto, USER_ID, key);
    // web-910-02: a key that can be guessed would give the token away.
    for (const bad of ['short', '', `${key} `]) await expect(ctrl.initialize(ORG_ID, dto, mockUser, bad)).rejects.toMatchObject({ status: 400 });
    expect(service.initialize).toHaveBeenCalledTimes(1);
  });

  it('rotate passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['rotate']>[1];
    await ctrl.rotate(ORG_ID, dto, mockUser);
    expect(service.rotate).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('rotatePreview passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['rotatePreview']>[1];
    await ctrl.rotatePreview(ORG_ID, dto, mockUser);
    expect(service.rotatePreview).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('rotateCommit passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['rotateCommit']>[1];
    await ctrl.rotateCommit(ORG_ID, dto, mockUser);
    expect(service.rotateCommit).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('resumeRotation passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['resumeRotation']>[1];
    await ctrl.resumeRotation(ORG_ID, dto, mockUser);
    expect(service.resumeRotation).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('verifyToken passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['verifyToken']>[1];
    await ctrl.verifyToken(ORG_ID, dto, mockUser);
    expect(service.verifyToken).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('lock passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const result = await ctrl.lock(ORG_ID, mockUser);
    expect(service.lock).toHaveBeenCalledWith(ORG_ID, USER_ID);
    expect(result).toEqual({ status: 'LOCKED' });
  });

  it('addRecoveryShares passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['addRecoveryShares']>[1];
    await ctrl.addRecoveryShares(ORG_ID, dto, mockUser);
    expect(service.addRecoveryShares).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('recover passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['recover']>[1];
    await ctrl.recover(ORG_ID, dto, mockUser);
    expect(service.recover).toHaveBeenCalledWith(ORG_ID, dto, USER_ID);
  });

  it('migrate passes user.sub to the service', async () => {
    const { ctrl, service, mockUser } = build();
    const dto = {} as Parameters<OrgVaultController['migrate']>[1];
    await ctrl.migrate(ORG_ID, dto, mockUser);
    expect(service.migrate).toHaveBeenCalledWith(ORG_ID, USER_ID);
  });

  it('getStatus takes no actor at all (read-only, VIEW_ORG_VAULT_STATUS)', async () => {
    const { ctrl, service } = build();
    await ctrl.getStatus(ORG_ID);
    expect(service.getStatus).toHaveBeenCalledWith(ORG_ID);
  });
});
