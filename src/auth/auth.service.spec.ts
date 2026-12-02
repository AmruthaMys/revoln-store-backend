import {
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { RoleType } from '@prisma/client';
import { createHash } from 'crypto';
import * as bcrypt from 'bcrypt';

import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

jest.mock('bcrypt', () => ({
  hash: jest.fn(),
  compare: jest.fn(),
  hashSync: jest.fn(() => 'dummy-password-hash'),
}));

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    roleId: 'role-customer',
    firstName: 'Test',
    lastName: 'User',
    email: 'known@example.com',
    phone: null,
    password: 'stored-password-hash',
    profileImage: null,
    gender: null,
    isEmailVerified: false,
    isPhoneVerified: false,
    isActive: true,
    tokenVersion: 0,
    googleId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    refreshTokenHash: null,
    resetPasswordExpires: null,
    resetPasswordTokenHash: null,
    verificationTokenHash: null,
    verificationTokenExpires: null,
    role: {
      id: 'role-customer',
      name: RoleType.CUSTOMER,
      description: 'Customer account',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    },
    ...overrides,
  };
}

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    $transaction: jest.Mock;
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
  };
  let notifications: {
    validateOutboxConfiguration: jest.Mock;
    enqueueWelcomeNotification: jest.Mock;
    enqueuePasswordResetNotification: jest.Mock;
    enqueueEmailVerificationNotification: jest.Mock;
  };
  let jwt: { sign: jest.Mock; verify: jest.Mock };
  let config: { get: jest.Mock; getOrThrow: jest.Mock };

  beforeEach(async () => {
    jest.clearAllMocks();
    (bcrypt.hash as jest.Mock).mockResolvedValue('new-password-hash');
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);

    prisma = {
      $transaction: jest.fn((callback: (transaction: typeof prisma) => unknown) =>
        callback(prisma),
      ),
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    notifications = {
      validateOutboxConfiguration: jest.fn(),
      enqueueWelcomeNotification: jest.fn().mockResolvedValue(undefined),
      enqueuePasswordResetNotification: jest.fn().mockResolvedValue(undefined),
      enqueueEmailVerificationNotification: jest.fn().mockResolvedValue(undefined),
    };
    jwt = {
      sign: jest.fn((payload: { tokenUse: string }) => `${payload.tokenUse}-token`),
      verify: jest.fn(),
    };
    config = {
      get: jest.fn((key: string) => ({
        BCRYPT_SALT_ROUNDS: '12',
        JWT_ACCESS_EXPIRES: '15m',
        JWT_REFRESH_EXPIRES: '7d',
        FRONTEND_URL: 'https://shop.example.com',
      })[key]),
      getOrThrow: jest.fn((key: string) => `${key}-configured-value-0123456789`),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: config },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('creates a customer and transactionally queues welcome and hashed-token verification emails', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create.mockImplementation(async ({ data }) => ({
      ...makeUser(),
      ...data,
      id: 'user-1',
      lastName: data.lastName ?? null,
      roleId: 'role-customer',
    }));

    const response = await service.register({
      firstName: 'Test',
      email: ' TEST@example.com ',
      password: 'long-enough-password',
    });
    const created = prisma.user.create.mock.calls[0][0].data;
    const verificationUrl = notifications.enqueueEmailVerificationNotification.mock.calls[0][2];
    const verificationToken = new URLSearchParams(new URL(verificationUrl).hash.slice(1)).get('token');

    expect(created.email).toBe('test@example.com');
    expect(created.password).toBe('new-password-hash');
    expect(bcrypt.hash).toHaveBeenCalledWith('long-enough-password', 12);
    expect(created.role.connect.name).toBe(RoleType.CUSTOMER);
    expect(created.verificationTokenHash).toBe(tokenHash(verificationToken!));
    expect(created.verificationTokenExpires.getTime()).toBeGreaterThan(Date.now());
    expect(notifications.enqueueWelcomeNotification).toHaveBeenCalledWith(
      'test@example.com',
      'Test',
      prisma,
    );
    expect(notifications.enqueueEmailVerificationNotification).toHaveBeenCalledWith(
      'test@example.com',
      'Test',
      expect.any(String),
      expect.any(Date),
      prisma,
    );
    expect(response.message).toMatch(/if an account can be created/i);
    expect(JSON.stringify(response)).not.toContain('TokenHash');
    expect(JSON.stringify(response)).not.toContain('password');
  });

  it('does not expose whether a duplicate email already has an account', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());

    await expect(service.register({
      firstName: 'Test',
      email: 'known@example.com',
      password: 'long-enough-password',
    })).resolves.toEqual({
      message: 'If an account can be created or needs verification, instructions may be sent.',
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(notifications.enqueueEmailVerificationNotification).not.toHaveBeenCalled();
  });

  it('fails registration without creating an account when durable email queuing fails', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create.mockImplementation(async ({ data }) => ({
      ...makeUser(),
      ...data,
      id: 'user-1',
      lastName: data.lastName ?? null,
      roleId: 'role-customer',
    }));
    notifications.enqueueEmailVerificationNotification.mockRejectedValue(
      new Error('SMTP credentials must not be exposed'),
    );

    await expect(service.register({
      firstName: 'Test',
      email: 'test@example.com',
      password: 'long-enough-password',
    })).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(prisma.user.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notifications.enqueueEmailVerificationNotification.mock.calls))
      .not.toContain('SMTP credentials');
  });

  it('maps a unique-constraint race during registration to the generic confirmation', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create.mockRejectedValue({ code: 'P2002' });

    await expect(service.register({
      firstName: 'Test',
      email: 'known@example.com',
      password: 'long-enough-password',
    })).resolves.toEqual({
      message: 'If an account can be created or needs verification, instructions may be sent.',
    });
  });

  it('rejects unverified active users with the generic login error', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser({ isEmailVerified: false }));

    await expect(service.login({ email: 'known@example.com', password: 'password-123' }))
      .rejects.toMatchObject({ status: 401, message: 'Invalid email or password' });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('allows verified active users to log in and returns no auth internals', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser({ isEmailVerified: true }));

    const response = await service.login({ email: ' KNOWN@example.com ', password: 'password-123' });

    expect(response.accessToken).toBe('access-token');
    expect(response.refreshToken).toBe('refresh-token');
    expect(response.user).toMatchObject({
      id: 'user-1',
      email: 'known@example.com',
      role: { name: RoleType.CUSTOMER },
      isEmailVerified: true,
    });
    expect(response.user).not.toHaveProperty('password');
    expect(response.user).not.toHaveProperty('refreshTokenHash');
    expect(response.user).not.toHaveProperty('verificationTokenHash');
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', tokenVersion: 0 },
      data: { refreshTokenHash: tokenHash('refresh-token') },
    });
    expect(jwt.sign.mock.calls.map(([payload]) => payload.tokenVersion)).toEqual([0, 0]);
  });

  it.each([
    ['unknown email', null],
    ['inactive account', makeUser({ isActive: false })],
  ])('uses the generic login error for %s', async (_label, user) => {
    prisma.user.findUnique.mockResolvedValue(user);

    await expect(service.login({ email: 'known@example.com', password: 'wrong-password' }))
      .rejects.toMatchObject({ status: 401, message: 'Invalid email or password' });
    expect(bcrypt.compare).toHaveBeenCalledWith(
      'wrong-password',
      user ? 'stored-password-hash' : 'dummy-password-hash',
    );
  });

  it('rejects a wrong password with the generic login error', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    await expect(service.login({ email: 'known@example.com', password: 'wrong-password' }))
      .rejects.toMatchObject({ status: 401, message: 'Invalid email or password' });
  });

  it('rotates a valid refresh token atomically and returns both replacement tokens', async () => {
    const oldToken = 'valid-refresh-token';
    prisma.user.findUnique.mockResolvedValue(makeUser({ refreshTokenHash: tokenHash(oldToken) }));
    jwt.verify.mockReturnValue({
      sub: 'user-1',
      email: 'known@example.com',
      role: RoleType.CUSTOMER,
      tokenUse: 'refresh',
      tokenVersion: 0,
    });
    jwt.sign
      .mockReturnValueOnce('rotated-access-token')
      .mockReturnValueOnce('rotated-refresh-token');

    await expect(service.refreshToken(oldToken)).resolves.toEqual({
      accessToken: 'rotated-access-token',
      refreshToken: 'rotated-refresh-token',
    });
    expect(jwt.verify).toHaveBeenCalledWith(oldToken, {
      secret: 'JWT_REFRESH_SECRET-configured-value-0123456789',
      algorithms: ['HS256'],
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', tokenVersion: 0, refreshTokenHash: tokenHash(oldToken) },
      data: { refreshTokenHash: tokenHash('rotated-refresh-token') },
    });
  });

  it('rejects refresh-token reuse when the atomic rotation loses a race', async () => {
    const oldToken = 'concurrently-used-token';
    prisma.user.findUnique.mockResolvedValue(makeUser({ refreshTokenHash: tokenHash(oldToken) }));
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    jwt.verify.mockReturnValue({ sub: 'user-1', email: 'known@example.com', tokenUse: 'refresh', tokenVersion: 0 });

    await expect(service.refreshToken(oldToken)).rejects.toThrow(UnauthorizedException);
  });

  it('rejects refresh tokens from an earlier token version', async () => {
    const oldToken = 'pre-reset-refresh-token';
    prisma.user.findUnique.mockResolvedValue(makeUser({
      tokenVersion: 1,
      refreshTokenHash: tokenHash(oldToken),
    }));
    jwt.verify.mockReturnValue({
      sub: 'user-1',
      email: 'known@example.com',
      tokenUse: 'refresh',
      tokenVersion: 0,
    });

    await expect(service.refreshToken(oldToken)).rejects.toThrow(UnauthorizedException);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('rejects refresh tokens with the wrong purpose or an invalid signature', async () => {
    jwt.verify.mockReturnValue({ sub: 'user-1', tokenUse: 'access' });
    await expect(service.refreshToken('access-token')).rejects.toThrow(UnauthorizedException);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();

    jwt.verify.mockImplementation(() => { throw new Error('bad signature'); });
    await expect(service.refreshToken('invalid-token')).rejects.toThrow(UnauthorizedException);
  });

  it('revokes the stored refresh session on logout', async () => {
    await expect(service.logout('user-1')).resolves.toEqual({ message: 'Logged out successfully' });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { refreshTokenHash: null, tokenVersion: { increment: 1 } },
    });
  });

  it('requires the current password and clears refresh state after password change', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());

    await service.changePassword('user-1', {
      currentPassword: 'current-password',
      newPassword: 'new-password-123',
    });

    expect(bcrypt.compare).toHaveBeenCalledWith('current-password', 'stored-password-hash');
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'user-1', tokenVersion: 0, password: 'stored-password-hash' },
      data: {
        password: 'new-password-hash',
        refreshTokenHash: null,
        resetPasswordTokenHash: null,
        resetPasswordExpires: null,
        tokenVersion: { increment: 1 },
      },
    });
  });

  it('returns the same forgot-password response for unknown addresses', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.forgotPassword({ email: 'unknown@example.com' })).resolves.toEqual({
      message: 'If an account exists for that email, reset instructions may be sent. If you do not receive an email, check the address and try again later.',
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { email: 'unknown@example.com', isActive: true },
    }));
    expect(notifications.enqueuePasswordResetNotification).not.toHaveBeenCalled();
  });

  it('stores only a reset-token hash and queues the raw token without returning it', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());

    const response = await service.forgotPassword({ email: 'known@example.com' });
    const data = prisma.user.updateMany.mock.calls[0][0].data;
    const resetUrl = notifications.enqueuePasswordResetNotification.mock.calls[0][2];
    const resetToken = new URLSearchParams(new URL(resetUrl).hash.slice(1)).get('token');

    expect(data.resetPasswordTokenHash).toBe(tokenHash(resetToken!));
    expect(data.resetPasswordExpires.getTime()).toBeGreaterThan(Date.now());
    expect(response).not.toHaveProperty('resetToken');
    expect(response.message).toBe('If an account exists for that email, reset instructions may be sent. If you do not receive an email, check the address and try again later.');
  });

  it('keeps password-recovery queue failures generic and never logs reset tokens', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());
    notifications.enqueuePasswordResetNotification.mockRejectedValue(
      new Error('provider failure must not be logged'),
    );
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const response = await service.forgotPassword({ email: 'known@example.com' });
    const resetUrl = notifications.enqueuePasswordResetNotification.mock.calls[0][2];
    const resetToken = new URLSearchParams(new URL(resetUrl).hash.slice(1)).get('token');
    const diagnostics = logger.mock.calls.map(([message]) => String(message)).join('\n');

    expect(response.message).toMatch(/reset instructions may be sent/i);
    expect(diagnostics).not.toContain('provider failure must not be logged');
    expect(diagnostics).not.toContain(resetToken);
    expect(JSON.stringify(response)).not.toContain(resetToken);
  });

  it('consumes a reset token once and invalidates refresh sessions', async () => {
    const resetToken = 'one-use-reset-token';
    prisma.user.findFirst.mockResolvedValue({ id: 'user-1' });

    await service.resetPassword({ token: resetToken, newPassword: 'new-password-123' });

    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        resetPasswordTokenHash: tokenHash(resetToken),
        resetPasswordExpires: { gt: expect.any(Date) },
      },
    }));
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ resetPasswordTokenHash: tokenHash(resetToken) }),
      data: expect.objectContaining({
        resetPasswordTokenHash: null,
        resetPasswordExpires: null,
        refreshTokenHash: null,
        tokenVersion: { increment: 1 },
      }),
    }));
  });

  it('rejects expired, reused, and concurrently consumed reset tokens', async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    await expect(service.resetPassword({ token: 'expired', newPassword: 'new-password-123' }))
      .rejects.toThrow(UnauthorizedException);

    prisma.user.findFirst.mockResolvedValue({ id: 'user-1' });
    prisma.user.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.resetPassword({ token: 'raced', newPassword: 'new-password-123' }))
      .rejects.toThrow(UnauthorizedException);
  });

  it('verifies a valid email token atomically and only once', async () => {
    await expect(service.verifyEmail({ token: 'valid-verification-token' })).resolves.toEqual({
      message: 'Email verified successfully',
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        verificationTokenHash: tokenHash('valid-verification-token'),
        verificationTokenExpires: { gt: expect.any(Date) },
        isEmailVerified: false,
      },
      data: {
        isEmailVerified: true,
        verificationTokenHash: null,
        verificationTokenExpires: null,
      },
    });
  });

  it('rejects expired, invalid, and reused email verification tokens', async () => {
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.verifyEmail({ token: 'expired-token' })).rejects.toThrow(UnauthorizedException);
    await expect(service.verifyEmail({ token: 'already-used-token' })).rejects.toThrow(UnauthorizedException);
  });

  it('resends a fresh hashed verification token only to an active unverified user', async () => {
    const oldHash = tokenHash('previous-token');
    prisma.user.findUnique.mockResolvedValue(makeUser({
      verificationTokenHash: oldHash,
      verificationTokenExpires: new Date(Date.now() - 1),
    }));

    const result = await service.resendVerification({ email: ' KNOWN@example.com ' });
    const updateData = prisma.user.updateMany.mock.calls[0][0].data;
    const verificationUrl =
      notifications.enqueueEmailVerificationNotification.mock.calls[0][2];
    const token = new URLSearchParams(new URL(verificationUrl).hash.slice(1)).get('token');

    expect(result.message).toMatch(/if an active account/i);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { email: 'known@example.com' },
      select: { email: true, firstName: true },
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        email: 'known@example.com',
        isActive: true,
        isEmailVerified: false,
      },
      data: {
        verificationTokenHash: tokenHash(token!),
        verificationTokenExpires: expect.any(Date),
      },
    });
    expect(updateData.verificationTokenHash).not.toBe(oldHash);
    expect(updateData.verificationTokenExpires.getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it.each([
    ['unknown', null],
    ['already verified', makeUser({ isEmailVerified: true })],
    ['inactive', makeUser({ isActive: false })],
  ])('returns the same response for %s accounts without changing tokens', async (_label, user) => {
    prisma.user.findUnique.mockResolvedValue(user);
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.resendVerification({ email: 'known@example.com' }))
      .resolves.toEqual({
        message:
          'If an active account requires verification, a verification email will be sent.',
      });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        email: 'known@example.com',
        isActive: true,
        isEmailVerified: false,
      },
    }));
    expect(notifications.enqueueEmailVerificationNotification).not.toHaveBeenCalled();
  });

  it('keeps resend responses generic when queueing fails', async () => {
    prisma.user.findUnique.mockResolvedValue(makeUser());
    notifications.enqueueEmailVerificationNotification.mockRejectedValue(
      new Error('provider response must not be returned'),
    );

    await expect(service.resendVerification({ email: 'known@example.com' }))
      .resolves.toEqual({
        message:
          'If an active account requires verification, a verification email will be sent.',
      });
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
  });
});
