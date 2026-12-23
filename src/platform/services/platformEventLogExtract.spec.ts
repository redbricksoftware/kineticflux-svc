import { extractOrgId, extractActorUserId } from './platformEventLogExtract.js';

describe('extractOrgId', () => {
  const uuid = '00000000-0000-0000-0000-000000000abc';

  it.each([
    ['organizationId', { organizationId: uuid }],
    ['orgId', { orgId: uuid }],
    ['organization.id', { organization: { id: uuid } }],
    ['flow.organizationId', { flow: { organizationId: uuid } }],
    ['run.organizationId', { run: { organizationId: uuid } }],
    ['flowRun.organizationId', { flowRun: { organizationId: uuid } }],
  ])('finds via %s', (_label, payload) => {
    expect(extractOrgId(payload)).toBe(uuid);
  });

  it('returns null when none present', () => {
    expect(extractOrgId({ a: 1 })).toBeNull();
    expect(extractOrgId(null)).toBeNull();
    expect(extractOrgId(undefined)).toBeNull();
  });

  it('rejects non-UUID-shaped strings', () => {
    expect(extractOrgId({ organizationId: 'not-a-uuid' })).toBeNull();
  });
});

describe('extractActorUserId', () => {
  const uuid = '11111111-1111-1111-1111-111111111111';

  it.each([
    ['userId', { userId: uuid }],
    ['actorUserId', { actorUserId: uuid }],
    ['user.id', { user: { id: uuid } }],
    ['actor.id', { actor: { id: uuid } }],
  ])('finds via %s', (_label, payload) => {
    expect(extractActorUserId(payload, 'flow.updated')).toBe(uuid);
  });

  it('returns null when none present', () => {
    expect(extractActorUserId({ x: 1 }, 'flow.updated')).toBeNull();
  });
});

// These events carry the person they are about as userId.
describe('who did it, and not to whom (svc-087-01)', () => {
  const [admin, member] = ['00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-00000000000b'];
  it.each(['user.created', 'user.platform_role.granted', 'membership.created', 'flow.updated'])('%s: the actor comes first', (event) => {
    expect(extractActorUserId({ userId: member, actorUserId: admin }, event)).toBe(admin);
    expect(extractActorUserId({ userId: member, actor: { userId: admin, role: 'SUPER_ADMIN' } }, event)).toBe(admin);
  });

  it.each(['user.updated', 'membership.deleted'])('%s without an actor has none', (event) => {
    expect(extractActorUserId({ userId: member }, event)).toBeNull();
    expect(extractActorUserId({ user: { id: member } }, event)).toBeNull();
  });
});
