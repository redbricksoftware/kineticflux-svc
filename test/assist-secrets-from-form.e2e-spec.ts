import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { PermissionENUM, RoleENUM, SecretRef } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { VaultClient } from '../src/secretRefs/services/vault.client';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from './helpers/seedFixtures';

/**
 * Targeted coverage for `POST /assist/secrets/from-form`. Validates the
 * security envelope:
 *  1. Happy path — `variableName` is returned, a SecretRef row exists, and
 *     the response body never echoes the plaintext.
 *  2. Replay-protection-shaped — a malformed (non-UUID) `messageId` is
 *     rejected by the DTO validator with 400. (Full per-message replay
 *     detection — verifying the supplied messageId matches an outstanding
 *     form-prompt — is a future hardening; the DTO-level UUID guard is the
 *     existing surface.)
 *
 * The plan called for asserting no plaintext leak via the pino transport.
 * svc uses NestJS's default Logger (no pino in production code per T22's
 * findings), so request bodies are not auto-logged. The leak assertion here
 * is reduced to: the response body must contain `variableName` only — the
 * plaintext must not appear in the response surface.
 */
describe('Assist secrets-from-form (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let fixture: SeededFixture;
  let user: BootstrappedUser;
  let vaultWriteMock: jest.Mock;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    const vault = module.get(VaultClient);
    vaultWriteMock = vault.write as jest.Mock;

    fixture = await seedOrgAndFlow(ds, { flowGraph: EMPTY_FLOW_GRAPH });
    user = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_READ],
      RoleENUM.ADMIN,
    );
  }, 60_000);

  afterAll(async () => {
    if (user) await deleteBootstrappedUser(ds, user);
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    await app.close();
  });

  beforeEach(() => {
    vaultWriteMock?.mockClear();
  });

  it('happy path: returns { variableName } only and persists an encrypted SecretRef', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;
    const secret = 'sk_live_THIS_MUST_NOT_BE_ECHOED_IN_RESPONSE_xyz';

    const res = await request(app.getHttpServer())
      .post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        messageId: randomUUID(),
        callId: randomUUID(),
        fieldName: 'apiKey',
        secretValue: secret,
        displayName: 'stripe',
      });

    expect(res.status).toBe(201);
    // Response body must contain ONLY the variableName — no plaintext echo.
    expect(Object.keys(res.body).sort()).toEqual(['variableName']);
    const variableName: string = res.body.variableName;
    expect(variableName).toMatch(/^KF_VAR_/);
    // Plaintext must not appear in any serialized form of the response.
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(res.text).not.toContain(secret);

    // Vault was called with the plaintext (proving the encryption path was
    // exercised) and the SecretRef row exists in this org.
    expect(vaultWriteMock).toHaveBeenCalledTimes(1);
    expect(vaultWriteMock.mock.calls[0][1]).toBe(secret);

    const refs = await ds
      .getRepository(SecretRef)
      .find({ where: { organizationId: orgId, name: variableName } });
    expect(refs.length).toBe(1);
    expect(refs[0].isActive).toBe(true);
    // The DB row must NEVER store the plaintext.
    expect(JSON.stringify(refs[0])).not.toContain(secret);
  });

  it('rejects malformed messageId with 400 (UUID validation guard)', async () => {
    const orgId = fixture.org.organizationId;
    const flowId = fixture.flow.flowId;

    const res = await request(app.getHttpServer())
      .post(`/organizations/${orgId}/flows/${flowId}/assist/secrets/from-form`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .send({
        messageId: 'not-a-uuid',
        callId: randomUUID(),
        fieldName: 'apiKey',
        secretValue: 'plaintext',
      });

    expect(res.status).toBe(400);
  });
});
