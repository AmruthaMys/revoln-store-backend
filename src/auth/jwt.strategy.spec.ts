import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RoleType } from '@prisma/client';

import { JwtStrategy } from './jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';

describe('JwtStrategy', () => {
  const config = {
    getOrThrow: jest.fn().mockReturnValue('access-secret-for-tests'),
  };
  const prisma = {
    user: {
      findUnique: jest.fn(),
    },
  };
  let strategy: JwtStrategy;

  beforeEach(() => {
    jest.clearAllMocks();
    strategy = new JwtStrategy(config as unknown as ConfigService, prisma as unknown as PrismaService);
  });

  it('returns a consistent user identity using the current database role', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      isActive: true,
      tokenVersion: 2,
      role: { name: RoleType.ADMIN },
    });

    await expect(strategy.validate({ sub: 'user-1', tokenUse: 'access', tokenVersion: 2 })).resolves.toEqual({
      userId: 'user-1',
      email: 'user@example.com',
      role: RoleType.ADMIN,
    });
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      select: {
        id: true,
        email: true,
        isActive: true,
        tokenVersion: true,
        role: { select: { name: true } },
      },
    });
  });

  it.each([
    ['deleted account', null],
    ['inactive account', { id: 'user-1', email: 'user@example.com', isActive: false, tokenVersion: 0, role: { name: RoleType.CUSTOMER } }],
  ])('rejects a %s', async (_label, user) => {
    prisma.user.findUnique.mockResolvedValue(user);

    await expect(strategy.validate({ sub: 'user-1', tokenUse: 'access', tokenVersion: 0 }))
      .rejects.toThrow(UnauthorizedException);
  });

  it('rejects malformed or refresh-purpose payloads', async () => {
    await expect(strategy.validate({ sub: 10, tokenUse: 'access' }))
      .rejects.toThrow(UnauthorizedException);
    await expect(strategy.validate({ sub: 'user-1', tokenUse: 'refresh' }))
      .rejects.toThrow(UnauthorizedException);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it.each([undefined, null, -1, 1.2, Number.MAX_SAFE_INTEGER + 1])(
    'rejects missing or malformed token versions (%s)', async (tokenVersion) => {
      await expect(strategy.validate({ sub: 'user-1', tokenVersion }))
        .rejects.toThrow(UnauthorizedException);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    },
  );

  it('rejects a correctly formed but revoked access token version', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-1', email: 'user@example.com', isActive: true,
      tokenVersion: 4, role: { name: RoleType.CUSTOMER },
    });
    await expect(strategy.validate({ sub: 'user-1', tokenVersion: 3 }))
      .rejects.toThrow(UnauthorizedException);
  });
});
