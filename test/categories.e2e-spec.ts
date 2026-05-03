import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import request from 'supertest';
import {
  Category,
  PermissionENUM,
  RoleENUM,
  Template,
  TemplateScopeENUM,
} from '@integrationbuilder/shared-dto';
import { AppModule } from '../src/app.module';
import {
  CATEGORY_CREATED,
  CATEGORY_DELETED,
  CATEGORY_UPDATED,
} from '../src/categories/events/category.events';
import {
  bootstrapTestUser,
  deleteBootstrappedUser,
  type BootstrappedUser,
} from './helpers/authBootstrap';
import {
  seedOrgAndFlow,
  deleteSeededOrg,
  type SeededFixture,
} from './helpers/seedFixtures';
import {
  Permission,
  Role,
  RoleMembership,
  User,
} from '@integrationbuilder/shared-dto';
import {
  RolePermission,
} from '@integrationbuilder/shared-dto';

// ─── Platform-admin bootstrapper (category mutations are platform-only) ────────

interface PlatformAdminUser {
  user: User;
  roleMembershipId: string;
  accessToken: string;
}

async function bootstrapPlatformAdmin(
  ds: DataSource,
  jwt: JwtService,
): Promise<PlatformAdminUser> {
  const userRepo = ds.getRepository(User);
  const roleRepo = ds.getRepository(Role);
  const permRepo = ds.getRepository(Permission);
  const rolePermRepo = ds.getRepository(RolePermission);
  const memRepo = ds.getRepository(RoleMembership);

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await userRepo.save(
    userRepo.create({
      emailOrUserName: `e2e-cat-platform-${stamp}@e2e.test`,
      name: `e2e-cat-platform-${stamp}`,
      isAccountActive: true,
      tokenVersion: 1,
    }),
  );

  const platformAdminRole = await roleRepo.findOneOrFail({
    where: { roleENUM: RoleENUM.PLATFORM_ADMIN },
  });

  const membership = await memRepo.save(
    memRepo.create({
      userId: user.userId,
      organizationId: undefined,
      roleId: platformAdminRole.roleId,
      isActive: true,
    }),
  );

  const allPerms = await permRepo.find();
  const permByEnum = new Map(allPerms.map((p) => [p.permissionENUM, p]));
  const grantedRolePerms = await rolePermRepo.find({
    where: { role: { roleId: platformAdminRole.roleId } },
    relations: ['permission'],
  });
  const grantedPermIds = new Set(
    grantedRolePerms
      .map((rp) => rp.permission?.permissionId)
      .filter((id): id is string => !!id),
  );

  const platformPerms = [
    PermissionENUM.PLATFORM_ADMIN,
    PermissionENUM.CATEGORY_MANAGE,
  ].filter((p) => {
    const row = permByEnum.get(p);
    return row !== undefined && grantedPermIds.has(row.permissionId);
  });

  const accessToken = jwt.sign(
    {
      sub: user.userId,
      username: user.emailOrUserName,
      tokenVersion: user.tokenVersion,
      userPermissions: [{ organizationId: null, permissions: platformPerms }],
    },
    {
      secret: process.env.ACCESS_TOKEN_SECRET ?? 'e2e-access-secret',
      expiresIn: '15m',
    },
  );

  return { user, roleMembershipId: membership.roleMembershipId, accessToken };
}

async function deletePlatformAdmin(
  ds: DataSource,
  u: PlatformAdminUser,
): Promise<void> {
  await ds.getRepository(RoleMembership).delete({ roleMembershipId: u.roleMembershipId });
  await ds.getRepository(User).delete({ userId: u.user.userId });
}

// ─── Test suite ──────────────────────────────────────────────────────────────

describe('Categories (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let emitter: EventEmitter2;

  let org: SeededFixture;
  let platformAdmin: PlatformAdminUser;
  let regularUser: BootstrappedUser; // ADMIN in the org — has NO CATEGORY_MANAGE

  // Track category IDs created during tests so we can clean up
  const createdCategoryIds: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    emitter = module.get(EventEmitter2);

    org = await seedOrgAndFlow(ds);
    platformAdmin = await bootstrapPlatformAdmin(ds, jwt);
    regularUser = await bootstrapTestUser(
      ds,
      org.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT],
      RoleENUM.ADMIN,
    );
  }, 60_000);

  afterAll(async () => {
    // Clean up all categories created during tests
    if (createdCategoryIds.length > 0) {
      await ds
        .getRepository(Category)
        .delete(createdCategoryIds.map((id) => ({ categoryId: id })));
    }
    await deletePlatformAdmin(ds, platformAdmin);
    await deleteBootstrappedUser(ds, regularUser);
    await deleteSeededOrg(ds, org.org.organizationId);
    await app.close();
  });

  afterEach(() => {
    emitter.removeAllListeners();
  });

  // ─── 1. GET /categories — alpha-sorted, any authed user ──────────────────────

  describe('GET /categories', () => {
    it('returns alpha-sorted list for any authenticated user', async () => {
      // Seed two categories in non-alpha order
      const catZ = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `z-cat-${Date.now()}`,
          icon: 'folder',
          color: 'BLUE',
        }),
      );
      const catA = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `a-cat-${Date.now()}`,
          icon: 'folder',
          color: 'SLATE',
        }),
      );
      createdCategoryIds.push(catZ.categoryId, catA.categoryId);

      const res = await request(app.getHttpServer())
        .get('/categories')
        .set('Authorization', `Bearer ${regularUser.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      // Verify the list is alpha-sorted (compare adjacent items)
      const names: string[] = res.body.map((r: { name: string }) => r.name);
      for (let i = 0; i < names.length - 1; i++) {
        expect(names[i]!.toLowerCase() <= names[i + 1]!.toLowerCase()).toBe(true);
      }
    });

    it('GET 401 without auth', async () => {
      await request(app.getHttpServer()).get('/categories').expect(401);
    });
  });

  // ─── 2. POST /categories — requires CATEGORY_MANAGE ─────────────────────────

  describe('POST /categories', () => {
    it('creates a category when caller has CATEGORY_MANAGE', async () => {
      const name = `create-test-${Date.now()}`;
      const res = await request(app.getHttpServer())
        .post('/categories')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name, icon: 'star', color: 'INDIGO' })
        .expect(201);

      expect(res.body.categoryId).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.name).toBe(name);
      createdCategoryIds.push(res.body.categoryId);
    });

    it('returns 403 for a non-platform-admin (ADMIN) user', async () => {
      await request(app.getHttpServer())
        .post('/categories')
        .set('Authorization', `Bearer ${regularUser.accessToken}`)
        .send({ name: `should-fail-${Date.now()}`, icon: 'star', color: 'BLUE' })
        .expect(403);
    });

    it('returns 401 without auth', async () => {
      await request(app.getHttpServer())
        .post('/categories')
        .send({ name: `no-auth-${Date.now()}`, icon: 'star', color: 'BLUE' })
        .expect(401);
    });
  });

  // ─── 3. Case-insensitive collision ───────────────────────────────────────────

  describe('POST /categories — case-insensitive collision', () => {
    it('returns 409 when posting the same name with different casing', async () => {
      const base = `networking-${Date.now()}`;

      const first = await request(app.getHttpServer())
        .post('/categories')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: base, icon: 'wifi', color: 'VIOLET' })
        .expect(201);
      createdCategoryIds.push(first.body.categoryId);

      await request(app.getHttpServer())
        .post('/categories')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: base.toUpperCase(), icon: 'wifi', color: 'VIOLET' })
        .expect(409);
    });
  });

  // ─── 4. PATCH /categories/:id ────────────────────────────────────────────────

  describe('PATCH /categories/:categoryId', () => {
    it('updates only supplied fields; absent fields are untouched', async () => {
      const original = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `patch-me-${Date.now()}`,
          icon: 'folder',
          color: 'AMBER',
          description: 'original-desc',
        }),
      );
      createdCategoryIds.push(original.categoryId);

      const res = await request(app.getHttpServer())
        .patch(`/categories/${original.categoryId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: `patch-me-renamed-${Date.now()}` })
        .expect(200);

      // name changed
      expect(res.body.name).not.toBe(original.name);
      // icon untouched
      expect(res.body.icon).toBe('folder');
      // color untouched
      expect(res.body.color).toBe('AMBER');
      // description untouched
      expect(res.body.description).toBe('original-desc');
    });

    it('returns 403 for non-platform-admin', async () => {
      const cat = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `no-edit-${Date.now()}`,
          icon: 'x',
          color: 'ROSE',
        }),
      );
      createdCategoryIds.push(cat.categoryId);

      await request(app.getHttpServer())
        .patch(`/categories/${cat.categoryId}`)
        .set('Authorization', `Bearer ${regularUser.accessToken}`)
        .send({ name: 'hacked' })
        .expect(403);
    });

    it('returns 404 for unknown categoryId', async () => {
      await request(app.getHttpServer())
        .patch('/categories/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: 'irrelevant' })
        .expect(404);
    });
  });

  // ─── 5. DELETE /categories/:id — cascade through TemplateCategories ──────────

  describe('DELETE /categories/:categoryId', () => {
    it('deletes the category and cascades through TemplateCategories; the Template survives', async () => {
      // Create a category
      const cat = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `delete-cascade-${Date.now()}`,
          icon: 'trash',
          color: 'STONE',
        }),
      );
      // DO NOT push to createdCategoryIds — we're deleting it in this test

      // Create a template tagged with this category directly via the EntityManager
      // (avoids needing a source flow for the service path)
      const template = await ds.getRepository(Template).save(
        ds.getRepository(Template).create({
          scope: TemplateScopeENUM.PLATFORM,
          name: `tmpl-for-cat-cascade-${Date.now()}`,
          nodes: [],
          edges: [],
          categories: [cat],
        }),
      );

      // Confirm the template is tagged with the category
      const beforeDelete = await ds.getRepository(Template).findOne({
        where: { templateId: template.templateId },
        relations: ['categories'],
      });
      expect(beforeDelete?.categories.length).toBe(1);

      // Delete the category via the API
      await request(app.getHttpServer())
        .delete(`/categories/${cat.categoryId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(204);

      // Template still exists
      const afterDelete = await ds.getRepository(Template).findOne({
        where: { templateId: template.templateId },
        relations: ['categories'],
      });
      expect(afterDelete).not.toBeNull();
      // Template now has 0 categories (join row was cascaded away)
      expect(afterDelete?.categories.length).toBe(0);

      // Cleanup template
      await ds.getRepository(Template).delete({ templateId: template.templateId });
    });

    it('returns 404 for unknown categoryId', async () => {
      await request(app.getHttpServer())
        .delete('/categories/00000000-0000-0000-0000-000000000000')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(404);
    });

    it('returns 403 for non-platform-admin', async () => {
      const cat = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `no-del-${Date.now()}`,
          icon: 'lock',
          color: 'EMERALD',
        }),
      );
      createdCategoryIds.push(cat.categoryId);

      await request(app.getHttpServer())
        .delete(`/categories/${cat.categoryId}`)
        .set('Authorization', `Bearer ${regularUser.accessToken}`)
        .expect(403);
    });
  });

  // ─── 6. Event emission ────────────────────────────────────────────────────────

  describe('Event emission', () => {
    it('emits category.created after POST', async () => {
      const emitted: unknown[] = [];
      emitter.on(CATEGORY_CREATED, (payload) => emitted.push(payload));

      const res = await request(app.getHttpServer())
        .post('/categories')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: `evt-created-${Date.now()}`, icon: 'bell', color: 'SLATE' })
        .expect(201);

      createdCategoryIds.push(res.body.categoryId);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        categoryId: res.body.categoryId,
        name: res.body.name,
        actorUserId: platformAdmin.user.userId,
      });
    });

    it('emits category.updated after PATCH', async () => {
      const cat = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `evt-update-src-${Date.now()}`,
          icon: 'arrow',
          color: 'INDIGO',
        }),
      );
      createdCategoryIds.push(cat.categoryId);

      const emitted: unknown[] = [];
      emitter.on(CATEGORY_UPDATED, (payload) => emitted.push(payload));

      await request(app.getHttpServer())
        .patch(`/categories/${cat.categoryId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: `evt-update-renamed-${Date.now()}` })
        .expect(200);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        categoryId: cat.categoryId,
        actorUserId: platformAdmin.user.userId,
      });
    });

    it('emits category.deleted after DELETE', async () => {
      const cat = await ds.getRepository(Category).save(
        ds.getRepository(Category).create({
          name: `evt-delete-${Date.now()}`,
          icon: 'trash2',
          color: 'ROSE',
        }),
      );
      // Do NOT push — we are deleting this one

      const emitted: unknown[] = [];
      emitter.on(CATEGORY_DELETED, (payload) => emitted.push(payload));

      await request(app.getHttpServer())
        .delete(`/categories/${cat.categoryId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(204);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        categoryId: cat.categoryId,
        actorUserId: platformAdmin.user.userId,
      });
    });
  });
});
