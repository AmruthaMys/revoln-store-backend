import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { Prisma, RoleType } from '@prisma/client';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as bcrypt from 'bcrypt';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { getBcryptRounds } from './password-policy';

type UserWithRole = Prisma.UserGetPayload<{ include: { role: true } }>;

interface JwtPayload {
  sub: string;
  email: string;
  role: RoleType;
  tokenUse: 'access' | 'refresh';
  tokenVersion: number;
  jti?: string;
}

const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const INVALID_CREDENTIALS = 'Invalid email or password';
const INVALID_RESET_TOKEN = 'Invalid or expired reset token';
const INVALID_VERIFICATION_TOKEN = 'Invalid or expired email verification token';
const REGISTRATION_RESPONSE =
  'If an account can be created or needs verification, instructions may be sent.';
const RESEND_VERIFICATION_MESSAGE =
  'If an active account requires verification, a verification email will be sent.';
const ENUMERATION_RESPONSE_FLOOR_MS = 1_000;

async function waitForMinimumResponseTime(startedAt: number): Promise<void> {
  const remaining = ENUMERATION_RESPONSE_FLOOR_MS - (Date.now() - startedAt);
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function isTokenVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function matchesTokenHash(token: string, storedHash: string | null): boolean {
  if (!storedHash) return false;

  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
  ) || (
    typeof error === 'object' && error !== null && 'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly dummyPasswordHash: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly notificationsService: NotificationsService,
  ) {
    this.dummyPasswordHash = bcrypt.hashSync(
      randomBytes(32).toString('base64url'),
      this.bcryptRounds,
    );
  }

  async register(registerDto: RegisterDto) {
    const startedAt = Date.now();
    const email = registerDto.email.trim().toLowerCase();
    const password = await bcrypt.hash(registerDto.password, this.bcryptRounds);
    const verificationToken = randomBytes(32).toString('base64url');
    const verificationTokenExpires = new Date(
      Date.now() + VERIFICATION_TOKEN_TTL_MS,
    );
    const verificationUrl = this.createFrontendTokenUrl(
      '/verify-email',
      verificationToken,
    );

    try {
      this.notificationsService.validateOutboxConfiguration();
      await this.prisma.$transaction(async (transaction) => {
        const existingUser = await transaction.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (existingUser) return;

        const user = await transaction.user.create({
          data: {
            firstName: registerDto.firstName,
            lastName: registerDto.lastName,
            email,
            phone: registerDto.phone,
            gender: registerDto.gender,
            password,
            verificationTokenHash: hashToken(verificationToken),
            verificationTokenExpires,
            isEmailVerified: false,
            role: { connect: { name: RoleType.CUSTOMER } },
          },
        });

        await this.notificationsService.enqueueWelcomeNotification(
          user.email,
          user.firstName,
          transaction,
        );
        await this.notificationsService.enqueueEmailVerificationNotification(
          user.email,
          user.firstName,
          verificationUrl,
          verificationTokenExpires,
          transaction,
        );
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) {
        this.logger.error('Registration processing failed.');
        throw new ServiceUnavailableException(
          'Registration is temporarily unavailable.',
          { cause: error },
        );
      }
    }

    await waitForMinimumResponseTime(startedAt);
    return { message: REGISTRATION_RESPONSE };
  }

  async resendVerification(resendVerificationDto: ResendVerificationDto) {
    const startedAt = Date.now();
    const email = resendVerificationDto.email.trim().toLowerCase();
    const verificationToken = randomBytes(32).toString('base64url');
    const verificationTokenExpires = new Date(
      Date.now() + VERIFICATION_TOKEN_TTL_MS,
    );
    const verificationUrl = this.createFrontendTokenUrl(
      '/verify-email',
      verificationToken,
    );
    try {
      this.notificationsService.validateOutboxConfiguration();
      await this.prisma.$transaction(async (transaction) => {
        const user = await transaction.user.findUnique({
          where: { email },
          select: {
            email: true,
            firstName: true,
          },
        });
        const rotated = await transaction.user.updateMany({
          where: { email, isActive: true, isEmailVerified: false },
          data: {
            verificationTokenHash: hashToken(verificationToken),
            verificationTokenExpires,
          },
        });

        if (!user || rotated.count !== 1) return;
        await this.notificationsService.enqueueEmailVerificationNotification(
          user.email,
          user.firstName,
          verificationUrl,
          verificationTokenExpires,
          transaction,
        );
      });
    } catch {
      this.logger.error('Resend verification processing failed.');
    }

    await waitForMinimumResponseTime(startedAt);
    return { message: RESEND_VERIFICATION_MESSAGE };
  }

  async login(loginDto: LoginDto) {
    const startedAt = Date.now();
    const email = loginDto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: { role: true },
    });

    if (!user?.password || !isTokenVersion(user.tokenVersion)) {
      await bcrypt.compare(loginDto.password, this.dummyPasswordHash);
      await waitForMinimumResponseTime(startedAt);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    const passwordMatches = await bcrypt.compare(loginDto.password, user.password);
    if (!passwordMatches || !user.isActive || !user.isEmailVerified) {
      await waitForMinimumResponseTime(startedAt);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    const tokens = this.createTokenPair(user);
    const session = await this.prisma.user.updateMany({
      where: { id: user.id, tokenVersion: user.tokenVersion },
      data: { refreshTokenHash: hashToken(tokens.refreshToken) },
    });
    if (session.count !== 1) {
      await waitForMinimumResponseTime(startedAt);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    return { ...tokens, user: this.toSafeUser(user) };
  }

  async refreshToken(refreshToken: string) {
    let payload: JwtPayload;
    try {
      payload = this.jwtService.verify<JwtPayload>(refreshToken, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (
      !payload ||
      typeof payload !== 'object' ||
      payload.tokenUse !== 'refresh' ||
      typeof payload.sub !== 'string' ||
      typeof payload.email !== 'string' ||
      !isTokenVersion(payload.tokenVersion)
    ) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: { role: true },
    });
    if (
      !user?.isActive ||
      user.tokenVersion !== payload.tokenVersion ||
      !matchesTokenHash(refreshToken, user.refreshTokenHash)
    ) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const tokens = this.createTokenPair(user);
    const rotation = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        tokenVersion: user.tokenVersion,
        refreshTokenHash: hashToken(refreshToken),
      },
      data: { refreshTokenHash: hashToken(tokens.refreshToken) },
    });

    if (rotation.count !== 1) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    return tokens;
  }

  async logout(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { refreshTokenHash: null, tokenVersion: { increment: 1 } },
    });
    return { message: 'Logged out successfully' };
  }

  async changePassword(userId: string, changePasswordDto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.password || !isTokenVersion(user.tokenVersion)) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const passwordMatches = await bcrypt.compare(
      changePasswordDto.currentPassword,
      user.password,
    );
    if (!passwordMatches) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const password = await bcrypt.hash(changePasswordDto.newPassword, this.bcryptRounds);
    const update = await this.prisma.user.updateMany({
      where: { id: userId, tokenVersion: user.tokenVersion, password: user.password },
      data: {
        password,
        refreshTokenHash: null,
        resetPasswordTokenHash: null,
        resetPasswordExpires: null,
        tokenVersion: { increment: 1 },
      },
    });
    if (update.count !== 1) {
      throw new UnauthorizedException('Current password is incorrect');
    }
    return { message: 'Password changed successfully' };
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    const startedAt = Date.now();
    const email = forgotPasswordDto.email.trim().toLowerCase();
    const message =
      'If an account exists for that email, reset instructions may be sent. If you do not receive an email, check the address and try again later.';
    const resetToken = randomBytes(32).toString('base64url');
    const resetPasswordExpires = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    const resetUrl = this.createFrontendTokenUrl('/reset-password', resetToken);
    try {
      this.notificationsService.validateOutboxConfiguration();
      await this.prisma.$transaction(async (transaction) => {
        const user = await transaction.user.findUnique({
          where: { email },
          select: {
            email: true,
            firstName: true,
          },
        });
        const updated = await transaction.user.updateMany({
          where: { email, isActive: true },
          data: {
            resetPasswordTokenHash: hashToken(resetToken),
            resetPasswordExpires,
          },
        });

        if (!user || updated.count !== 1) return;
        await this.notificationsService.enqueuePasswordResetNotification(
          user.email,
          user.firstName,
          resetUrl,
          resetPasswordExpires,
          transaction,
        );
      });
    } catch {
      this.logger.error('Password reset processing failed.');
    }

    await waitForMinimumResponseTime(startedAt);
    return { message };
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    const tokenHash = hashToken(resetPasswordDto.token);
    const now = new Date();
    const user = await this.prisma.user.findFirst({
      where: {
        resetPasswordTokenHash: tokenHash,
        resetPasswordExpires: { gt: now },
      },
      select: { id: true },
    });

    if (!user) {
      throw new UnauthorizedException(INVALID_RESET_TOKEN);
    }

    const password = await bcrypt.hash(resetPasswordDto.newPassword, this.bcryptRounds);
    const result = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        resetPasswordTokenHash: tokenHash,
        resetPasswordExpires: { gt: now },
      },
      data: {
        password,
        resetPasswordTokenHash: null,
        resetPasswordExpires: null,
        refreshTokenHash: null,
        tokenVersion: { increment: 1 },
      },
    });

    if (result.count !== 1) {
      throw new UnauthorizedException(INVALID_RESET_TOKEN);
    }
    return { message: 'Password has been reset successfully' };
  }

  async verifyEmail(verifyEmailDto: VerifyEmailDto) {
    const result = await this.prisma.user.updateMany({
      where: {
        verificationTokenHash: hashToken(verifyEmailDto.token),
        verificationTokenExpires: { gt: new Date() },
        isEmailVerified: false,
      },
      data: {
        isEmailVerified: true,
        verificationTokenHash: null,
        verificationTokenExpires: null,
      },
    });

    if (result.count !== 1) {
      throw new UnauthorizedException(INVALID_VERIFICATION_TOKEN);
    }
    return { message: 'Email verified successfully' };
  }

  private get bcryptRounds(): number {
    return getBcryptRounds(
      this.configService.get<string>('BCRYPT_SALT_ROUNDS'),
    );
  }

  private createTokenPair(user: UserWithRole) {
    const accessPayload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role.name,
      tokenUse: 'access',
      tokenVersion: user.tokenVersion,
    };
    const refreshPayload: JwtPayload = {
      ...accessPayload,
      tokenUse: 'refresh',
      jti: randomBytes(16).toString('hex'),
    };
    const accessOptions: JwtSignOptions = {
      secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
      expiresIn: (this.configService.get<string>('JWT_ACCESS_EXPIRES') ?? '15m') as JwtSignOptions['expiresIn'],
    };
    const refreshOptions: JwtSignOptions = {
      secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
      expiresIn: (this.configService.get<string>('JWT_REFRESH_EXPIRES') ?? '7d') as JwtSignOptions['expiresIn'],
    };

    return {
      accessToken: this.jwtService.sign(accessPayload, accessOptions),
      refreshToken: this.jwtService.sign(refreshPayload, refreshOptions),
    };
  }

  private toSafeUser(user: UserWithRole) {
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      profileImage: user.profileImage,
      gender: user.gender,
      isEmailVerified: user.isEmailVerified,
      isActive: user.isActive,
      role: {
        id: user.role.id,
        name: user.role.name,
        description: user.role.description,
      },
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  private createFrontendTokenUrl(path: string, token: string): string {
    const configuredUrl = this.configService.get<string>('FRONTEND_URL') ?? 'http://localhost:3000';
    const baseUrl = new URL(configuredUrl);
    if (
      !['http:', 'https:'].includes(baseUrl.protocol) ||
      (process.env.NODE_ENV === 'production' && baseUrl.protocol !== 'https:') ||
      baseUrl.username ||
      baseUrl.password
    ) {
      throw new Error('FRONTEND_URL must be an HTTP(S) URL without credentials.');
    }

    const url = new URL(path, baseUrl.origin);
    url.hash = new URLSearchParams({ token }).toString();
    return url.toString();
  }
}
