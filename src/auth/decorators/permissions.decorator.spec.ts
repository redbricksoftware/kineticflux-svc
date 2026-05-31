import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY, RequirePermissions } from './permissions.decorator.js';

describe('@RequirePermissions', () => {
  const reflector = new Reflector();

  it('attaches a single permission as an array of length 1', () => {
    class C {
      @RequirePermissions(PermissionENUM.FLOW_READ)
      handler() {
        /* noop */
      }
    }
    const proto = C.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.handler);
    expect(meta).toEqual([PermissionENUM.FLOW_READ]);
  });

  it('attaches an array of permissions verbatim', () => {
    class C {
      @RequirePermissions([PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT])
      handler() {
        /* noop */
      }
    }
    const proto = C.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.handler);
    expect(meta).toEqual([PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT]);
  });
});
