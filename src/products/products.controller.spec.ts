import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RoleType } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ROLES_KEY } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ProductsController } from './products.controller';

type VariantHandlerName = 'createVariant' | 'updateVariant';
type VariantHandler = (...args: never[]) => unknown;

describe('ProductsController variant authorization', () => {
  const guard = new RolesGuard(new Reflector());
  const variantHandlers: VariantHandlerName[] = [
    'createVariant',
    'updateVariant',
  ];

  function getHandler(name: VariantHandlerName): VariantHandler {
    const handler: unknown = Object.getOwnPropertyDescriptor(
      ProductsController.prototype,
      name,
    )?.value;
    if (typeof handler !== 'function') {
      throw new Error(`Missing controller handler: ${name}`);
    }
    return handler as VariantHandler;
  }

  function contextFor(
    handler: VariantHandler,
    role: RoleType,
  ): ExecutionContext {
    return {
      getHandler: () => handler,
      getClass: () => ProductsController,
      switchToHttp: () => ({
        getRequest: () => ({ user: { role } }),
      }),
    } as unknown as ExecutionContext;
  }

  it.each(variantHandlers)('requires JWT and ADMIN guards for %s', (name) => {
    const handler = getHandler(name);
    const guards: unknown = Reflect.getMetadata('__guards__', handler);
    expect(guards).toEqual(expect.arrayContaining([JwtAuthGuard, RolesGuard]));
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([RoleType.ADMIN]);
  });

  it.each(variantHandlers)('allows ADMIN access to %s', (name) => {
    const handler = getHandler(name);
    expect(guard.canActivate(contextFor(handler, RoleType.ADMIN))).toBe(true);
  });

  it.each(variantHandlers)('rejects CUSTOMER access to %s', (name) => {
    const handler = getHandler(name);
    expect(() =>
      guard.canActivate(contextFor(handler, RoleType.CUSTOMER)),
    ).toThrow(ForbiddenException);
  });
});
