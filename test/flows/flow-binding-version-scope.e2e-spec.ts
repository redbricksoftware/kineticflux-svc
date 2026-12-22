import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { DataSource } from 'typeorm';
import { Flow, FlowSecretBinding, InputTypeENUM, PermissionENUM, SecretKindENUM, SecretRef, type FlowGraph } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { AppModule } from '../../src/app.module.js';
import { VaultClient } from '../../src/secretRefs/services/vault.client.js';
import { FlowService } from '../../src/flows/services/flow.service.js';
import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, EMPTY_FLOW_GRAPH, type SeededFixture } from '../helpers/seedFixtures.js';

/**
 * DTO-ARCH-002 / SVC-BUG-289 (schema root) — version-scoped FlowSecretBindings.
 *
 * The scenario the old schema could not survive, driven through the REAL
 * FlowService.update path (so rebuildBindings runs against runner's real
 * manifests, not a stub):
 *
 *   1. A flow's PUBLISHED version binds secret S.
 *   2. A FLOW_EDIT user removes S from the DRAFT and saves — WITHOUT publishing.
 *   3. The published version's binding row must SURVIVE, so
 *      SecretRefService.softDelete still sees bindingCount > 0 and refuses to
 *      hard-delete S (whose Vault path a running published flow still needs).
 *
 * Before version-scoping, step 2 deleted every binding row of the flow and step
 * 3 hard-deleted the secret + its Vault path with no recovery.
 *
 * Publishing is simulated by repointing publishedVersionId directly (the same
 * shortcut dependency-graph.test-helpers.ts takes): POST /publish runs full
 * completeness validation, which a synthetic single-node graph cannot satisfy,
 * and this suite is about the binding table, not the publish gate.
 */
describe('Flow secret bindings are version-scoped (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let org: SeededFixture;
  let user: BootstrappedUser;
  let flowService: FlowService;
  let secretRefService: SecretRefService;

  // runner's manifest enum and shared-dto's InputTypeENUM are structurally
  // identical but nominally distinct, so compare the string values.
  const isSecretInput = (i: { type: unknown }) => String(i.type) === String(InputTypeENUM.SECRET);
  /** A real component that has a SECRET input — rebuildBindings keys off the manifest. */
  const componentWithSecret = ALL_MANIFESTS.find((m) => m.inputs.some(isSecretInput));

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({
        write: jest.fn().mockResolvedValue(undefined),
        read: jest.fn().mockResolvedValue('value'),
        delete: jest.fn().mockResolvedValue(undefined),
        kvCurrentVersion: jest.fn().mockResolvedValue(1),
        kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
        writePolicy: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    flowService = module.get(FlowService);
    secretRefService = module.get(SecretRefService);

    org = await seedOrgAndFlow(ds);
    user = await bootstrapTestUser(ds, org.org.organizationId, jwt, [PermissionENUM.FLOW_EDIT, PermissionENUM.SECRET_MANAGE]);
  }, 60_000);

  afterAll(async () => {
    // Order matters: this spec (unlike most seedOrgAndFlow callers) passes the
    // bootstrapped test user's id as flowService.update's actor, so the version
    // it creates has FlowVersion.createdByUserId -> user. That FK has no ON
    // DELETE behavior (InitialSchema), so the user row must survive until
    // deleteSeededOrg has removed the flow_versions rows that reference it —
    // same ordering seedFixtures.seedOrgAndFlow's own doc comment warns about,
    // and the convention every other dual-cleanup spec (e.g. mcp.e2e-spec.ts)
    // already follows.
    if (org) await deleteSeededOrg(ds, org.org.organizationId);
    if (user) await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  it('keeps the PUBLISHED version binding when a draft edit drops the secret, so the secret cannot be hard-deleted', async () => {
    if (!componentWithSecret) return; // no SECRET-input manifest installed — nothing to bind

    const secretInput = componentWithSecret.inputs.find(isSecretInput)!;
    const ref = await ds.getRepository(SecretRef).save({
      organizationId: org.org.organizationId,
      name: `version-scope-${Date.now()}`,
      kind: SecretKindENUM.GENERIC,
      vaultPath: `secret/data/orgs/${org.org.organizationId}/version-scope`,
      isActive: true,
    });

    const graphWithSecret: FlowGraph = {
      nodes: [{ id: 'secret-node', type: 'component', position: { x: 0, y: 0 }, data: { componentId: componentWithSecret.componentId, [secretInput.name]: ref.secretRefId } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    // 1. Save the secret-bearing graph, then make that version the published one.
    await flowService.update(org.org.organizationId, org.flow.flowId, { data: graphWithSecret }, user.user.userId);
    const afterSave = await ds.getRepository(Flow).findOneOrFail({ where: { flowId: org.flow.flowId } });
    const publishedVersionId = afterSave.draftVersionId!;
    await ds.getRepository(Flow).update({ flowId: org.flow.flowId }, { publishedVersionId });

    const boundToPublished = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: org.org.organizationId, flowId: org.flow.flowId } });
    expect(boundToPublished).toHaveLength(1);
    expect(boundToPublished[0].flowVersionId).toBe(publishedVersionId);
    expect(boundToPublished[0].secretRefId).toBe(ref.secretRefId);

    // 2. Draft-only edit that removes the secret entirely.
    await flowService.update(org.org.organizationId, org.flow.flowId, { data: EMPTY_FLOW_GRAPH }, user.user.userId);

    // 3. The published version's row survived; the flow now has exactly that row.
    const afterDraftEdit = await ds.getRepository(FlowSecretBinding).find({ where: { organizationId: org.org.organizationId, flowId: org.flow.flowId } });
    expect(afterDraftEdit).toHaveLength(1);
    expect(afterDraftEdit[0].flowVersionId).toBe(publishedVersionId);
    expect(afterDraftEdit[0].secretRefId).toBe(ref.secretRefId);

    // 4. …so the delete gate still refuses to hard-delete the secret.
    const result = await secretRefService.softDelete(org.org.organizationId, ref.secretRefId, user.user.userId);
    expect(result.hardDeleted).toBe(false);
    const stillThere = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: ref.secretRefId } });
    expect(stillThere.isActive).toBe(false);

    // Cleanup: RESTRICT FK — the binding must go before the ref.
    await ds.getRepository(FlowSecretBinding).delete({ organizationId: org.org.organizationId, flowId: org.flow.flowId });
    await ds.getRepository(SecretRef).delete({ secretRefId: ref.secretRefId });
  }, 60_000);
});
