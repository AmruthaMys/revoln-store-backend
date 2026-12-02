import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createCipheriv, randomBytes } from 'node:crypto';

import { EmailOutboxService } from './email-outbox.service';
import { MailerService } from './mailer.service';
import { PrismaService } from '../prisma/prisma.service';

const encryptionKey = Buffer.alloc(32, 7).toString('base64');

interface CapturedQuery {
  sql: string;
  values: unknown[];
}

function createRawExecutor(calls: CapturedQuery[]) {
  return jest.fn(
    (strings: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
      calls.push({ sql: strings.join('?'), values });
      return Promise.resolve(1);
    },
  );
}

function encryptFixture(payload: Record<string, unknown>) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    'aes-256-gcm',
    Buffer.from(encryptionKey, 'base64'),
    iv,
  );
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return {
    payloadCiphertext: ciphertext.toString('base64'),
    payloadIv: iv.toString('base64'),
    payloadAuthTag: cipher.getAuthTag().toString('base64'),
  };
}

describe('EmailOutboxService', () => {
  let service: EmailOutboxService;
  let prisma: {
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let queries: CapturedQuery[];
  let mailer: { sendMail: jest.Mock };

  beforeEach(() => {
    queries = [];
    prisma = {
      $executeRaw: createRawExecutor(queries),
      $transaction: jest.fn(),
    };
    mailer = {
      sendMail: jest.fn().mockResolvedValue({ messageId: 'message-1' }),
    };
    const config = {
      get: jest.fn((key: string) =>
        key === 'EMAIL_OUTBOX_ENCRYPTION_KEY' ? encryptionKey : undefined,
      ),
    };
    service = new EmailOutboxService(
      prisma as unknown as PrismaService,
      mailer as unknown as MailerService,
      config as unknown as ConfigService,
    );
  });

  it('stores encrypted payloads through the supplied transaction', async () => {
    const insertQueries: CapturedQuery[] = [];
    const transaction = { $executeRaw: createRawExecutor(insertQueries) };
    const payload = {
      to: 'customer@example.com',
      subject: 'Reset your password',
      template: 'password-reset' as const,
      context: {
        resetUrl: 'https://shop.example.com/reset#token=secret-token',
      },
    };

    await service.enqueueMail(
      payload,
      transaction as unknown as Prisma.TransactionClient,
      new Date(Date.now() + 60_000),
    );

    const inserted = insertQueries[0];
    expect(inserted).toBeDefined();
    const insertedValues = inserted?.values ?? [];
    expect(insertedValues).not.toContain('customer@example.com');
    expect(insertedValues).not.toContain(payload.context.resetUrl);
    expect(insertedValues).not.toContain('secret-token');
    expect(inserted?.sql).toContain('INSERT INTO "EmailOutbox"');
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('sends a claimed encrypted email and removes its payload after success', async () => {
    const payload = {
      to: 'customer@example.com',
      subject: 'Verify your email',
      template: 'email-verification',
      context: {
        verificationUrl: 'https://shop.example.com/verify#token=secret-token',
      },
    };
    const encrypted = encryptFixture(payload);
    const queryRaw = jest.fn().mockResolvedValue([
      {
        id: 'outbox-1',
        operation: 'email-verification',
        attempts: 1,
        ...encrypted,
      },
    ]);
    prisma.$transaction.mockImplementation(
      (callback: (transaction: { $queryRaw: jest.Mock }) => unknown) =>
        Promise.resolve(callback({ $queryRaw: queryRaw })),
    );

    await service.processPendingBatch();

    expect(mailer.sendMail).toHaveBeenCalledWith(payload);
    const successfulUpdate = queries.find(({ sql }) =>
      sql.includes('"status" = \'SENT\''),
    );
    expect(successfulUpdate).toBeDefined();
    expect(successfulUpdate?.sql).toContain('"payloadCiphertext" = NULL');
  });

  it('retries failed delivery without logging provider details or email content', async () => {
    const payload = {
      to: 'customer@example.com',
      subject: 'Verify your email',
      template: 'email-verification',
      context: {
        verificationUrl: 'https://shop.example.com/verify#token=secret-token',
      },
    };
    const encrypted = encryptFixture(payload);
    const queryRaw = jest.fn().mockResolvedValue([
      {
        id: 'outbox-1',
        operation: 'email-verification',
        attempts: 1,
        ...encrypted,
      },
    ]);
    prisma.$transaction.mockImplementation(
      (callback: (transaction: { $queryRaw: jest.Mock }) => unknown) =>
        Promise.resolve(callback({ $queryRaw: queryRaw })),
    );
    mailer.sendMail.mockRejectedValue(new Error('smtp-password secret-token'));
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await service.processPendingBatch();

    const retryUpdate = queries.find(({ sql }) =>
      sql.includes('"status" = \'PENDING\''),
    );
    const diagnostics = logger.mock.calls
      .map(([message]) => String(message))
      .join('\n');
    expect(retryUpdate).toBeDefined();
    expect(diagnostics).toContain('category=delivery');
    expect(diagnostics).not.toContain('smtp-password');
    expect(diagnostics).not.toContain('secret-token');
  });

  it('rejects malformed encryption keys before storing work', () => {
    const malformedConfig = {
      get: jest.fn(() => Buffer.alloc(16, 1).toString('base64')),
    };
    const invalidService = new EmailOutboxService(
      prisma as unknown as PrismaService,
      mailer as unknown as MailerService,
      malformedConfig as unknown as ConfigService,
    );

    expect(() => invalidService.validateConfiguration()).toThrow(
      'Email outbox encryption key is invalid.',
    );
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });
});
