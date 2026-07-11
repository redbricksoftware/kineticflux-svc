import { ExecutionContext } from '@nestjs/common';
import { CurrentUser, RequestUser } from './user.decorator.js';

// NestJS stores param-decorator factories under this metadata key.
// The constant lives in @nestjs/common/constants but that file is not in
// the package's exports map (nodenext). Use the well-known literal directly.
const ROUTE_ARGS_METADATA = '__routeArguments__';

function buildCtx(user: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

// Param decorators stash a factory under metadata; we extract & invoke it.
function getDecoratorFactory(decorator: ReturnType<typeof CurrentUser>) {
  class TestClass {
    handler(@decorator value: unknown) {
      /* noop */ void value;
    }
  }
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, TestClass, 'handler') as Record<string, { factory: (data: unknown, ctx: ExecutionContext) => unknown }>;
  const key = Object.keys(args)[0];
  return args[key].factory;
}

describe('@CurrentUser', () => {
  const user: RequestUser = {
    sub: 'u1',
    username: 'a@b',
    tokenVersion: 0,
    userPermissions: [],
    mustChangePassword: false,
  };

  it('returns the entire request.user when called without a key', () => {
    const factory = getDecoratorFactory(CurrentUser());
    expect(factory(undefined, buildCtx(user))).toEqual(user);
  });

  it('returns request.user[key] when called with a key', () => {
    const factory = getDecoratorFactory(CurrentUser('sub'));
    expect(factory('sub', buildCtx(user))).toBe('u1');
  });
});
