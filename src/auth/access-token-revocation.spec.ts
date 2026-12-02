import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { RoleType } from '@prisma/client';
import { Server } from 'node:http';
import request from 'supertest';

import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtStrategy } from './jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';

describe('access token revocation (HTTP)', () => {
  const secret = 'revocation-test-secret-that-is-not-used-outside-this-test';
  let app: INestApplication;
  let server: Server;
  let jwt: JwtService;
  let tokenVersion = 0;

  beforeAll(async () => {
    const prisma = {
      user: {
        findUnique: jest.fn(({ where: { id } }) =>
          Promise.resolve(
            id === 'user-1'
              ? {
                  id: 'user-1',
                  email: 'test@example.com',
                  isActive: true,
                  tokenVersion,
                  role: { name: RoleType.CUSTOMER },
                }
              : null,
          ),
        ),
      },
    };
    const module = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret }),
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 10 }]),
      ],
      controllers: [AuthController],
      providers: [
        JwtStrategy,
        JwtAuthGuard,
        { provide: AuthService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { getOrThrow: () => secret } },
      ],
    }).compile();

    app = module.createNestApplication();
    jwt = module.get(JwtService);
    await app.init();
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => app?.close());

  it('rejects an old JWT at a protected route after tokenVersion increments', async () => {
    const oldAccessToken = jwt.sign({ sub: 'user-1', tokenVersion: 0 });
    await request(server)
      .get('/auth/profile')
      .set('Authorization', `Bearer ${oldAccessToken}`)
      .expect(200);

    tokenVersion = 1;
    await request(server)
      .get('/auth/profile')
      .set('Authorization', `Bearer ${oldAccessToken}`)
      .expect(401);

    const newAccessToken = jwt.sign({ sub: 'user-1', tokenVersion: 1 });
    await request(server)
      .get('/auth/profile')
      .set('Authorization', `Bearer ${newAccessToken}`)
      .expect(200);
  });
});
