import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Server } from 'node:http';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController', () => {
  let controller: AuthController;

  const mockAuthService = {
    register: jest.fn(),
    login: jest.fn(),
    refreshToken: jest.fn(),
    logout: jest.fn(),
    changePassword: jest.fn(),
    forgotPassword: jest.fn(),
    resendVerification: jest.fn(),
    resetPassword: jest.fn(),
    verifyEmail: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 10 }])],
      providers: [
        {
          provide: AuthService,
          useValue: mockAuthService,
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('rate limits resend-verification requests without reaching the service after the limit', async () => {
    mockAuthService.resendVerification.mockResolvedValue({
      message:
        'If an active account requires verification, a verification email will be sent.',
    });
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 10 }])],
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: mockAuthService }],
    }).compile();
    const app: INestApplication = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    const server = app.getHttpServer() as Server;

    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await request(server)
          .post('/auth/resend-verification')
          .send({ email: 'known@example.com' })
          .expect(201);
      }
      await request(server)
        .post('/auth/resend-verification')
        .send({ email: 'known@example.com' })
        .expect(429);
    } finally {
      await app.close();
    }

    expect(mockAuthService.resendVerification).toHaveBeenCalledTimes(3);
  });
});
