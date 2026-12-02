import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';

import { PrismaService } from '../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateUserDto } from './dto/update-user.dto';

const DEFAULT_BCRYPT_ROUNDS = 12;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
  ) || (
    typeof error === 'object' && error !== null && 'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async create(createUserDto: CreateUserDto) {
    const role = await this.prisma.role.findUnique({
      where: { id: createUserDto.roleId },
    });
    if (!role) {
      throw new NotFoundException('Role not found');
    }

    const email = createUserDto.email.trim().toLowerCase();
    const existingUser = await this.prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      throw new ConflictException('Email already exists');
    }

    const password = createUserDto.password
      ? await bcrypt.hash(createUserDto.password, DEFAULT_BCRYPT_ROUNDS)
      : null;

    try {
      const user = await this.prisma.user.create({
        data: { ...createUserDto, email, password },
      });
      return this.safeUser(user);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException('Email or phone already exists');
      }
      throw error;
    }
  }

  async findAll() {
    const users = await this.prisma.user.findMany({
      include: { role: true, addresses: true },
    });
    return users.map((user) => this.safeUser(user));
  }

  async findProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { role: true, addresses: true },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return this.safeUser(user);
  }

  async updateProfile(userId: string, updateProfileDto: UpdateProfileDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (updateProfileDto.phone && updateProfileDto.phone !== user.phone) {
      const phoneExists = await this.prisma.user.findUnique({
        where: { phone: updateProfileDto.phone },
      });
      if (phoneExists) {
        throw new ConflictException('Phone number already exists');
      }
    }

    try {
      const updatedUser = await this.prisma.user.update({
        where: { id: userId },
        data: updateProfileDto,
        include: { role: true, addresses: true },
      });
      return {
        message: 'Profile updated successfully',
        user: this.safeUser(updatedUser),
      };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException('Phone number already exists');
      }
      throw error;
    }
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: { role: true, addresses: true },
    });
    return user ? this.safeUser(user) : null;
  }

  async update(id: string, data: UpdateUserDto) {
    try {
      const user = await this.prisma.user.update({
        where: { id },
        data,
        include: { role: true, addresses: true },
      });
      return this.safeUser(user);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException('Email or phone already exists');
      }
      throw error;
    }
  }

  async remove(id: string) {
    const user = await this.prisma.user.delete({ where: { id } });
    return this.safeUser(user);
  }

  private safeUser<T extends User>(user: T): Omit<
    T,
    | 'password'
    | 'refreshTokenHash'
    | 'resetPasswordTokenHash'
    | 'resetPasswordExpires'
    | 'verificationTokenHash'
    | 'verificationTokenExpires'
    | 'tokenVersion'
  > {
    const {
      password,
      refreshTokenHash,
      resetPasswordTokenHash,
      resetPasswordExpires,
      verificationTokenHash,
      verificationTokenExpires,
      tokenVersion,
      ...safeUser
    } = user;
    return safeUser;
  }
}
