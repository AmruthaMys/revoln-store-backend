import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RoleType } from '@prisma/client';

import { RolesGuard } from './roles.guard';
import { ROLES_KEY } from './roles.decorator';
import { JwtAuthGuard } from './jwt-auth.guard';
import { UsersController } from '../users/users.controller';
import { RolesController } from '../roles/roles.controller';

describe('RolesGuard', () => {
  const reflector = { getAllAndOverride: jest.fn() };
  let guard: RolesGuard;

  beforeEach(() => {
    jest.clearAllMocks();
    guard = new RolesGuard(reflector as unknown as Reflector);
  });

  function makeContext(user?: { role: RoleType }): ExecutionContext {
    return {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext;
  }

  it('allows routes without role metadata', () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);
    expect(guard.canActivate(makeContext())).toBe(true);
  });

  it('allows only a matching role', () => {
    reflector.getAllAndOverride.mockReturnValue([RoleType.ADMIN]);
    expect(guard.canActivate(makeContext({ role: RoleType.ADMIN }))).toBe(true);
    expect(() => guard.canActivate(makeContext({ role: RoleType.CUSTOMER })))
      .toThrow(ForbiddenException);
  });

  it('rejects missing user identity on a role-protected route', () => {
    reflector.getAllAndOverride.mockReturnValue([RoleType.ADMIN]);
    expect(() => guard.canActivate(makeContext())).toThrow(ForbiddenException);
  });
});

describe('privileged route metadata', () => {
  it.each(['create', 'findAll', 'findOne', 'update', 'remove'] as const)(
    'protects UsersController.%s as admin-only',
    (method) => {
      const handler = UsersController.prototype[method];
      expect(Reflect.getMetadata('__guards__', handler)).toEqual(
        expect.arrayContaining([JwtAuthGuard, RolesGuard]),
      );
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([RoleType.ADMIN]);
    },
  );

  it('protects role mutations as admin-only', () => {
    for (const method of ['create', 'update', 'remove'] as const) {
      const handler = RolesController.prototype[method];
      expect(Reflect.getMetadata('__guards__', handler)).toEqual(
        expect.arrayContaining([JwtAuthGuard, RolesGuard]),
      );
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([RoleType.ADMIN]);
    }
  });
});