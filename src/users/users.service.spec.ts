import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { UsersService } from './users.service';
import { PrismaService } from '../prisma/prisma.service';

describe('UsersService', () => {
  let service: UsersService;

  const mockPrismaService = {
    role: { findUnique: jest.fn() },
    user: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };

  const user = {
    id: 'user-1',
    firstName: 'Test',
    lastName: null,
    email: 'test@example.com',
    password: 'password-hash',
    refreshTokenHash: 'refresh-hash',
    resetPasswordTokenHash: 'reset-hash',
    resetPasswordExpires: new Date(),
    verificationTokenHash: 'verification-hash',
    verificationTokenExpires: new Date(),
    role: { id: 'role-1', name: 'CUSTOMER' },
    addresses: [],
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: PrismaService, useValue: mockPrismaService },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('is defined', () => {
    expect(service).toBeDefined();
  });

  it('returns a profile without password or token state', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue(user);

    const response = await service.findProfile('user-1');

    expect(response).toMatchObject({
      id: 'user-1',
      email: 'test@example.com',
      role: { name: 'CUSTOMER' },
      addresses: [],
    });
    expect(response).not.toHaveProperty('password');
    expect(response).not.toHaveProperty('refreshTokenHash');
    expect(response).not.toHaveProperty('resetPasswordTokenHash');
    expect(response).not.toHaveProperty('resetPasswordExpires');
    expect(response).not.toHaveProperty('verificationTokenHash');
    expect(response).not.toHaveProperty('verificationTokenExpires');
  });

  it('returns safe projections for admin user listings as well', async () => {
    mockPrismaService.user.findMany.mockResolvedValue([user]);

    const [response] = await service.findAll();

    expect(response).toMatchObject({ id: 'user-1', email: 'test@example.com' });
    expect(response).not.toHaveProperty('password');
    expect(response).not.toHaveProperty('refreshTokenHash');
    expect(response).not.toHaveProperty('resetPasswordTokenHash');
    expect(response).not.toHaveProperty('verificationTokenHash');
  });

  it('returns not found when a self-service profile does not exist', async () => {
    mockPrismaService.user.findUnique.mockResolvedValue(null);

    await expect(service.findProfile('missing-user')).rejects.toThrow(NotFoundException);
  });
});